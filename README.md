# dsh-zero-memcp

[zero-memcp](https://github.com/open-mcp-ai/zero-memcp) 的记忆，接进
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

pi 侧那个扩展有 5,600 行，因为它要**替宿主做宿主没做的事**：改写一条 system 消息、
往 context 数组里追加、从事件流里重建这一轮、拿 socket 换唤醒。dsh 有接缝，
所以这边是五件事、五次注册、一个文件。

## 五件事

| 接缝 | 时机 | 做什么 | 失败怎么办 |
| :-- | :-- | :-- | :-- |
| `ctx.systemPrompt.section` | 每次组装系统提示 | 身份块进提示词（order −900，在 harness 身份之后、部署人格之前） | 不涉及网络，不会失败 |
| `ctx.tools.register` | 插件挂载时 | 注册唯一的工具 `mem`（DSL 一行 = `cmd`，正文走 `vars`/`args`） | 调用时报错，原样穿给模型 |
| `ctx.commands.register` | 插件挂载时 | 注册斜杠命令 `/mem`（状态 / `load <name>` / `unload` / `sync`） | 不涉及网络，不会失败 |
| `agent/pre-step` | 装载身份后的第一步 | 追加一条 `form: 'identity'` 的用户消息：**你现在是哪个身份**、落点在哪。换身份会重新注入 | 静默 |
| `agent/pre-step` | 每一步模型请求前 | 拿这一步的问题做一次联想，命中就把地址追加成一条 `form: 'recall'` 的用户消息 | 静默——少一次联想不阻断会话 |
| `agent/turn-stopping` | 一轮自然停下时 | 这一轮的问与答用一次 `round` 写进记录层（`recordThinking: true` 时连同推理链一起，各占一片） | 写失败只进调试日志 + 水位 pending，不打扰这一轮 |

用户取消的轮次不会经过 `turn-stopping`——这正是 pi 侧那段 `abortedTurn` 想
表达的东西，在 dsh 里由 harness 给出。

## `/mem`：装载是会话级的

```
/mem                 状态：已接入 / 未接入、当前身份、可用身份、三组范围
/mem load [<name>]   装载身份（不带参数就用配置里那个），接入 + 自动记录
/mem unload          卸下：不联想、不记录
/mem sync            把本会话已有的问答补写进去（已写过的按全文哈希跳过）
```

名字是 `mem` 加子命令，不是 pi 侧的 `/mem:load`：dsh 的命令名只允许
`[a-z0-9_-]`，冒号不在里面，带冒号的名字连解析都过不了，会被当成一句
普通消息发给模型。形状对齐已有的 `/goal clear`。

开关按**会话**存，不放在全局字段：一个进程里同时开着几个会话，全局字段会
让后装载的那个途改前一个的身份。没有登记过的会话回落 config，所以 config 的
`enabled` 管的是「新会话默认开不开」，命令管的是「这个会话现在开不开」。

`unload` 把身份置成空串而不是删键——删了就回落成默认身份，卸下成了空话。

### 三组范围：可读 / 可写 / 自动落盘（2026-12-10）

`/mem` 与 `/mem load` 都印一张表，一棵树一行、三个勾：

```
范围（凭证挂载表 = 服务端真正会放行的）
  树                            读  写  落盘
  BlackEggAI/zero@main         ✓   ✓   ·
  BlackEggAI/zero@main.chat    ✓   ✓   问答
  BlackEggAI/zero@main.record  ✓   ·   ·
  BlackEggAI/zero@main.me      ✓   ✓   ·
  BlackEggAI/zero@fact         ✓   ✓   ·

自动落盘
  问答 → BlackEggAI/zero@main.chat:record
```

为什么必须分开显示：可读与可写来自**凭证的挂载表**（服务端真正会放行的），
自动落盘来自 **personas 配置**（`recordScope`）。两个来源，所以能不一致——
而写入被拒的错误在落盘路径上会被吞掉，用户看到的是「记忆莫名其妙不存了」。
落点写在一棵不可写的树上时，这张表当场给一行 ⚠。

为什么排成表而不是三个列表：可读与可写几乎总是重叠（rwx），列两遍是同一份
内容看两次。人真正要回答的问题是「**这一棵树**我能干什么」——那是行。

### 为什么「身份」要分两处注入（2026-12-10）

常驻那条系统提示说的是「身份在记忆库里，以它为准」——**是**什么身份它不说，
因为系统提示的 section 在插件挂载时注册一次，拿不到会话。

于是装载后的「你现在是 `zero`，落点在 `BlackEggAI/zero@main.chat:record`，
被问到自己是谁时先去 mem 查再答」走 `agent/pre-step` 注入。两句话缺一不可：

| 缺哪句 | 症状（实测） |
| :-- | :-- |
| 只有常驻那句 | `/mem load zero` 之后模型仍然答「我是一个 AI 助手」 |
| 只有装载那句 | 没装载的会话不知道有记忆库可查 |

注入一次而不是每步一次：这些消息会留在会话里，每步一条会把上下文塞满。
换身份时 `setSessionState` 清掉标记，下一次 pre-step 重新注入——不清的话
`/mem load A` → `/mem load B` 之后模型仍然以为自己是 A。

## 安装

```bash
dsh plugin --profile web add dsh-zero-memcp
```

profile 的 `cordis.patch.yml` 里加一行（`dsh plugin add` 装的是包，挂载要这一行）：

```yaml
- insert:
    - id: zero-memcp
      name: dsh-zero-memcp
      config:
        enabled: true
        identityName: weft
```

**配置读的是 pi 侧同一批文件**（`configCandidates`，与 pi 扩展同构）：

1. `ZERO_MEMCP_CONFIG` 设了 → 只读它那份，不合并
2. 否则 `~/.zero-memcp.toml`，再叠 `cwd` 向上第一个 `.zero-memcp.toml`（项目那份赢）

只有 TOML 一种格式，写坏了当场抛错（不静默回落默认值）。

上面 `config` 里写了的键覆盖它们——dsh 的开关不该去动 pi 的文件。凭证与身份只写文件，
别抄进 `cordis.patch.yml`。

| 键 | 默认 | 含义 |
| :-- | :-- | :-- |
| `enabled` | `true` | `false` = 这个 profile 不接记忆库，五件事一件都不注册 |
| `identityName` | `''` | 人格名，去 `[personas.*]` 找落点、`[tokens]` 找凭证 |
| `transport` | `http` | `stdio` = 拉一个 `zero-memcp daemon stdio` 子进程；`http` = 打 `endpoint` |
| `stdioCommand` / `stdioArgs` | `zero-memcp` / `[]` | `stdio` 模式拉什么；参数空 = 默认 `daemon stdio` |
| `endpoint` | `http://127.0.0.1:1729` | 服务地址（`http` 模式） |
| `recall` / `recallLimit` / `recallTimeoutMs` | `true` / `3` / `300` | 每轮一次联想 |
| `recordThinking` | `false` | 推理链也写一条（dsh 的 assistant 消息里有 `reasoning` 块） |
| `role` | `''` | 调用时声明的收窄档案（`X-Memcp-Role`）；`/mem role <name>` 也能挂 |
| `sessionTree` | `''` | 已废弃：日期与槽由服务端分，插件不再拼落点子树 |

### 两种传输

```yaml
# 手机 agent / 一次性容器：不占端口，不用管凭证
config:
  transport: stdio

# 服务在另一台机器：没有子进程可拉，只有 URL
config:
  transport: http
  endpoint: http://127.0.0.1:1729
```

`stdio` 模式下拉起的是 `zero-memcp daemon stdio`：它**先确保实例在跑**，
再把 stdin/stdout 桥到本地 HTTP 端点。所以宿主不需要探活、不需要知道端口、
也不需要自己持有 token（子进程与宿主同一用户）。

两种模式之后语义完全一样——同一个 MCP 端点、同一个 `tools/call` 形状。
区别只在消息怎么到那儿。一处例外：`http` 模式下联想走 `/recall` 端点，
`stdio` 模式下没有那个端点，改用 `mem recall` 动词再把输出解析回同一形状。

> `transport` 写错会当场报错，不会静默回落到 `http`——回落会让「配了 stdio」
> 的部署仍去打一个根本没在跑的端口，症状是连不上服务。

## 落点：一轮一个目录，时间由服务端分桶

```
BlackEggAI/weft@main.record:record/2026-12-05/072/120821.994600-3060/
    q.md        这一轮的问
    a.md        这一轮的答
    t/001.md    思维链第 1 片（有多片就 002…003…）
    src.md      出处（谁写的），一轮一份，不进索引
└────── 落点（role 的 --land）────┘└ 日期 ┘└槽┘└── 轮次 id ──┘
```

落点由 role 的 `--land proj@branch:tree` 声明，插件从服务端读回来
（`/identity` 的 `land` 字段 / `whoami` 的 `Land:` 行），不自己配一份。

优先级：persona 自己写的 `recordScope` > role 的 `land` > 顶层 `recordScope`。
顶层那份是**部署**的默认（别的身份在用），从顶层回落过来的值不为空
并不说明它对这个身份有意——所以它盖不住 role 说的落点。

**正文裸存**：一个字节的元数据都不写进正文。出处靠同目录的 `src.md`，
时间靠路径。这是为了让 **git 的 blob 名（sha1）自然去重**：
同一段内容在不同会话里重现就是同一个 blob，而不是两份。
一旦把时刻写进正文，同一段内容就变成两个不同的 blob——去重当场失效。

为什么一轮一次写：服务端的 `round` 动词收一整轮，时刻只取一次。
早先是分开的几次 `put`，共用同一个 `--at`——否则各自取时间，一轮被
拆成几轮，召回命中一片思维链时就找不到它的问答了。

现在插件连 `--at` 都不给了：cmd 里一个引用都不写，整张表就是这一轮。

```jsonc
// 一次往返
{"cmd": "put <落点>/ --branch <proj>@<branch> --at <RFC3339>",
 "args": {"q.md": "问题", "a.md": "回答", "t/001.md": "推理第 1 片"}}
```

片名（`q.md` / `a.md` / `t/NNN.md`）、日期、槽、轮次 id 全部由服务端定
——插件拼它们就是一个迟早会漂的副本，这句原本写在 `roundPieces` 的
注释里，现在由代码本身兑现。

服务端是两阶段的（全量校验通过才落盘），所以不存在「写了 3 片中的
2 片」——那种状态比什么都没写更危险，因为它看起来是成功的。

## 水位：写失败的那一轮不会消失

宿主持着已吊销的旧凭证，两轮问答被 401 拒了，此后没有任何机制会再提起
它们——直到人工从会话日志里挖出原文补写。水位就是那个「再提起」：

- 写成功才推进，键是**答的全文哈希**（dsh 的 `deriveMessages()` 会被
  compaction 重写，轮次下标会漂，哈希不会）
- 写失败的那一轮带着**它原本的时刻**进 pending，下一次 `turn-stopping`
  或 `/mem sync` 先补队头，再写当前
- 队头补不上就停：同一张凭证、同一条网络，挨个撞一遍只是把同一个错误
  重复 N 次
- 落盘在 `~/.zero-memcp/wm/dsh-<sid>.json`（与 pi 侧同一个目录，`dsh-`
  前缀），进程重启也不重写；`ZERO_MEMCP_WM_DIR` 可改位置，测试用它

调试：`DSH_ZERO_MEMCP_DEBUG=/tmp/zm.log`，写挂载、联想命中、落盘失败。
