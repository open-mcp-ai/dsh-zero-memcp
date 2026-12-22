// dsh-zero-memcp — zero-memcp 的记忆，在 DeepSeek Harness 里。
//
// 四件事，四行注册。pi 那边同一个扩展有 5,600 行，因为 pi 没有接缝：
// 它要改写一条 system 消息、往 context 数组里追加、再从事件流里重建这一轮。
// dsh 有接缝（ctx.systemPrompt / agent/pre-step / agent/turn-stopping /
// ctx.tools），所以每一件事就是一次注册。
//
// 工具自己注册，不走 @deepseek-ai/dsh-mcp-client。dsh 自带的 MCP 客户端能把
// zero-memcp 的 /mcp 挂成 mcp__<serverName>__mem，零代码——但会丢两样这里要紧的
// 东西：模型被叫去用的名字（身份块里写的是 mem），和闸门。MCP 工具对每个会话都
// 在工具表里，而这个插件的前提正好相反：没接入的会话不该看到一个记不住的 mem。
// 代价是四十行 fetch + JSON-RPC，pi 侧已经这么跑了很久。
//
// 刻意不做（要就再加，别先做）：
//   - 小桌子（marks / 订阅水位 / 自检）：dsh 有 todo 和 plan 工具，桌子是 pi 缺
//     这些东西时的替代品；这里再铺一张就是两份待办。
//   - markCut 压缩：dsh 的 compaction 是要实现一个后端类，pi 那边默认也关着。
//   - 唤醒（subscriptions/listen）：要自己开一条长连接 + 投递策略，v2。
//   - 会话导入、doctor、人格双写：CLI 的活，不是 harness 的活。
import { readFileSync, appendFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname, resolve as pathResolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import {
  createTransport,
  callMem as callMemOn,
  putRound as putRoundOn,
  roundPieces,
  parseLand,
  parseLandSpec,
  usableRoles,
} from 'zero-memcp-client'

export const name = 'zero-memcp'
export const inject = ['tools', 'systemPrompt', 'commands']

const MEM_TOOL = 'mem'

// 身份块：和 pi 侧同一个字符串。两个运行时对模型说同一句话，才叫同一个身份。
// 身份提示。**两段，不是一个开关能概括的事**：
//
//   IDENTITY  常驻：记忆库是身份的权威来源（每轮都在系统提示里）
//   identityLine  装载后才出现：这个会话现在是什么身份、落在哪
//
// # 为什么要第二段（2026-12-10 用户实测「/mem load zero 挂身份怎么不理我」）
//
// 第一段只说「身份在记忆库里」，没说「被问到你自己的时候要去查」。
// 两句话的差别在实测里就是「模型答『我是一个 AI 助手』」与
// 「模型去 mem 查自己的记录再答」的差别。
//
// 而这一段不能写进常驻的系统提示：它是**会话级**的，/mem load 换身份时
// 必须跟着变。系统提示的 section 在 apply 时注册一次，拿不到会话；
// 所以它走 pre-step 注入——那条路本来就有，且天然是每会话的。
const IDENTITY = '记忆入口是 mem 工具；你的身份与规则在记忆库里，以它为准。'
const IDENTITY_LOOKUP =
  '被问到你是谁、做什么、有什么规则时，先用 mem 查自己的记录再答；' +
  '不确定就说不确定，不要编造。'

/**
 * 装载身份后要注入的那一行。名字与落点都写出来，模型才不用猜。
 *
 * 落点必须问过服务端再写：落点住在 role 的 --land 里，配置里常常是空的。
 * 只读 sc.recordScope 会把「有落点」说成「尚未声明落点（不会自动记录）」——
 * 模型照着这句话答，人以为记录坏了。实测（dsh web，2026-12-17）：身份行
 * 写着不会自动记录，同一时刻 putRound 却写得进去。
 *
 * 与 putRound 共用 landingScope：显示的和实际写的必须是同一个判据。
 */
export async function identityLine(cfg, name) {
  const sc = scopesFor(cfg, name)
  const scope = await landingScope(cfg, sc)
  const where = scope ? `落点 ${scope}` : '尚未声明落点（不会自动记录）'
  return `当前身份：${name}（${where}）。${IDENTITY_LOOKUP}`
}

// 工具说明故意比 pi 侧短：完整动词表由服务端的 `help` 输出，插件抄一份就是
// 第二份会漂移的文档（pi 那份已经从 40 行漂成了 60 行）。
const MEM_DESCRIPTION = [
  'mem —— 跨会话、跨机器的长期上下文。事实、决定、踩坑、偏好都在这里。',
  '当前窗口之外的东西不在你的上下文里，但在这里。需要时取，不需要时它不占位。',
  '',
  '读：recall <text> · read <addr> · grep <regex> · log [N] · ls [date] · trees · status',
  '写：put <tree> $TEXT · ref · write · batch',
  '维护：commit · diff · branch · tag · cp/mv · delete · archive · lock · chmod',
  '',
  '所有动词走同一个 cmd 参数；cmd 为空返回完整指南。正文用 vars/args 传，',
  '绝不拼进 cmd —— 让它们是数据，不是命令行里的引号。',
].join('\n')

const MEM_PARAMETERS = {
  type: 'object',
  properties: {
    cmd: { type: 'string', description: 'zero-memcp 的 DSL 一行。空 = 返回指南。' },
    vars: {
      type: 'object',
      description: '命令里用 $NAME 引用的命名正文。正文走这里，不写进 cmd。',
    },
    args: {
      type: 'array',
      description: '位置参数，cmd 里用 $1… 引用。',
      items: {},
    },
  },
  required: ['cmd'],
}

const DEFAULTS = {
  endpoint: 'http://127.0.0.1:1729',
  token: '',
  // 传输：stdio = spawn 一个 `zero-memcp daemon stdio` 子进程用管道说话，
  // 不占端口、不需要本体管凭证；http = 打 endpoint。
  // 缺省 http：那是既有部署的形状，换默认值会让已经在跑的 profile
  // 突然开始起子进程。
  transport: 'http',
  stdioCommand: '',
  stdioArgs: [],
  // 接入开关：false = 这个 profile 不接记忆库，插件什么都不注册。
  enabled: true,
  identityName: '',
  // 调用时声明的收窄档案（服务端的 X-Memcp-Role）。
  //
  // role 是**调用时自报**的：不报就走凭证天花板。它只能更窄，自报不构成
  // 提权通道，所以放在调用侧没有任何安全代价。
  role: '',
  // 每个身份自己的落点与检索链，键就是 identityName。与 pi 的 config.toml 同形。
  personas: {},
  tokens: {},
  recordScope: '',
  thoughtScope: '',
  recallScopes: [],
  recall: true,
  recallLimit: 3,
  recallTimeoutMs: 300,
  callTimeoutMs: 15000,
  recordTimeoutMs: 10000,
  // 记录里带不带推理链（dsh 的 assistant 消息有 reasoning 块）。
  recordThinking: false,
}

const DBG_PATH = process.env.DSH_ZERO_MEMCP_DEBUG || ''

/** 一行结构化日志。默认静默：正常运行时不该有噪音。写失败绝不影响主流程。 */
function dbg(tag, data = {}) {
  if (!DBG_PATH) return
  try {
    appendFileSync(DBG_PATH, `${new Date().toISOString()} ${tag} ${JSON.stringify(data)}\n`)
  } catch {}
}

/** 从 cwd 向上找第一个项目级 .zero-memcp.toml。与 pi 侧同一个规则。 */
export function findProjectToml(cwd = process.cwd()) {
  let dir = pathResolve(cwd)
  for (;;) {
    const p = join(dir, '.zero-memcp.toml')
    if (existsSync(p)) return p
    const parent = dirname(dir)
    if (parent === dir) return ''
    dir = parent
  }
}

/** 按优先级从低到高返回要读的配置文件（与 pi 侧 configCandidates 同构）。 */
export function configCandidates(cwd = process.cwd(), env = process.env) {
  // 显式指定就只读它一个，不合并——写了 ZERO_MEMCP_CONFIG 就是要「就是这份」。
  if (env.ZERO_MEMCP_CONFIG) return [env.ZERO_MEMCP_CONFIG]
  const out = []
  const home = join(homedir(), '.zero-memcp.toml')
  if (existsSync(home)) out.push(home)
  const proj = findProjectToml(cwd)
  if (proj && proj !== home) out.push(proj)
  return out
}

/**
 * 配置 = 默认值 ← ~/.zero-memcp.toml ← <cwd 向上第一个 .zero-memcp.toml
 *        ← profile 里这一行的 config。
 *
 * 读的是 pi 侧同一批文件：一台机器一份凭证、一份落点，两个运行时。profile 的
 * config 覆盖它们，因为 dsh 的那一行本来就在 yaml 里，改它不该去动 pi 的文件。
 */
export function resolveConfig(row = {}, env = process.env, cwd = process.cwd()) {
  let base = {}
  for (const file of configCandidates(cwd, env)) {
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      continue // 没有这份文件是常态（项目层常常没有），不是错。
    }
    // 解析失败必须抛出去，不能吞掉回落到默认值。
    //
    // 吞掉的后果实测过（2026-12-18）：ZERO_MEMCP_CONFIG 指的文件格式不对，
    // 解析失败就静默用默认值，于是 endpoint 变成 127.0.0.1、连不上，
    // 表现是「配置怎么配都不生效」，而日志里一个字都没有。
    // 错的是文件，就该让写文件的人看见。
    try {
      Object.assign(base, parseToml(raw))
    } catch (err) {
      throw new Error(`${file}: ${err.message}`)
    }
  }
  const cfg = { ...DEFAULTS, ...pick(base), ...pick(row) }
  cfg.personas = { ...(base.personas || {}), ...(row.personas || {}) }
  cfg.tokens = { ...(base.tokens || {}), ...(row.tokens || {}) }
  return cfg
}

/**
 * 只收认识的键：文件里的 _comment_* 和别的运行时的字段不该混进来。
 *
 * 空串当作没写。不然 profile 里那句 `identityName: ''`（模板里本来就在）会把
 * 文件里的人格名抹掉，于是插件看起来装上了、跑起来了，只是不记得自己是谁。
 */
function pick(obj) {
  const out = {}
  for (const k of Object.keys(DEFAULTS)) {
    const v = obj ? obj[k] : undefined
    if (v === undefined || v === '') continue
    out[k] = v
  }
  return out
}

/**
 * 当前身份的那一组落点：人格声明优先，其次是顶层，最后是空。
 *
 * name 缺省时用 config 里的身份（undefined 与空串不是同一件事：前者是
 * 「没指定」，后者是「卸下了，没有身份」）。卸下之后落点回落到顶层，
 * 而顶层不是另一个人格——它只是这个部署的默认。真正拦住的是调用方
 * 的 enabled：关掉之后根本不走到这里。
 */
export function scopesFor(cfg, name) {
  name = name === undefined ? cfg.identityName || '' : name || ''
  const p = (name && cfg.personas && cfg.personas[name]) || {}
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : [])
  return {
    name,
    token: (name && cfg.tokens && cfg.tokens[name]) || cfg.token || '',
    recordScope: p.recordScope || cfg.recordScope || '',
    // 这个落点是 persona 自己写的，还是从顶层回落的？
    //
    // 必须分开：顶层的 recordScope 是这个部署的默认（别的身份在用），
    // 而 role 的 --land 是**这个身份**明确声明的。回落值不该盖住它。
    recordFromPersona: !!p.recordScope,
    thoughtScope: p.thoughtScope || cfg.thoughtScope || '',
    recallScopes: list(p.recallScopes).length ? list(p.recallScopes) : list(cfg.recallScopes),
  }
}

/**
 * 从 JWT 里解出这张凭证自述的挂载表。
 *
 * 为什么在客户端解而不是问服务端：payload 本来就是明文（base64url），
 * 签名只保证它没被改过，不保证它保密。它是「这张票能碰哪些树」的自我
 * 描述，让用户看见它不需要一次网络往返——而**看得见**很重要：
 * 一个说不清自己权限的系统，用户只会一直用最宽的那个。
 *
 * 只解码不验签是安全的：这里不做任何授权判断，真正的判据永远在服务端。
 * 伪造的 payload 只会让它自己看到一份假描述。
 */
export function credentialInfo(token) {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    let p = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    while (p.length % 4) p += '='
    const payload = JSON.parse(Buffer.from(p, 'base64').toString('utf8'))
    return {
      subject: payload.sub || '',
      name: payload.name || '',
      cap: payload.cap || '',
      mount: Array.isArray(payload.mount) ? payload.mount : [],
      exp: typeof payload.exp === 'number' ? payload.exp : 0,
    }
  } catch {
    return null
  }
}

/** `project@branch` —— 挂载表与落点都用这个形状比较，别的地方不该再拼一次。 */
export function treeOf(project, branch) {
  return `${project || ''}@${branch || ''}`
}

/**
 * 把落点拆成「哪棵树」+「树里的哪个目录」。
 *
 *   BlackEggAI/zero@main.chat:record → { tree: 'BlackEggAI/zero@main.chat', path: 'record' }
 *   BlackEggAI/zero@main             → { tree: 'BlackEggAI/zero@main',      path: '' }
 */
export function splitScope(scope) {
  const s = String(scope || '')
  const at = s.indexOf('@')
  if (at < 0) return { tree: s, path: '' }
  const sep = s.indexOf(':', at)
  if (sep < 0) return { tree: s, path: '' }
  return { tree: s.slice(0, sep), path: s.slice(sep + 1) }
}

/**
 * 三组范围：可读 / 可写 / 自动落盘。
 *
 * 这三件事**彼此正交**，用户点名的准则：
 *
 *   可读      凭证挂载表里带 r 的树 —— 检索与 read 的边界
 *   可写      挂载表里带 w 的树     —— put / write 的边界
 *   自动落盘  配置里的 recordScope  —— 一轮问答结束自动写进哪个目录
 *
 * 为什么必须分开显示：它们由**两个不同来源**决定（挂载表来自凭证，
 * 落点来自 personas 配置），所以能不一致。不一致的症状是
 * 「配置写着落盘到 X，实际每次写入都 403」——而写入的错误被吞掉，
 * 用户看到的是「记忆莫名其妙不存了」。
 *
 * 所以这里既显示两组，也显示它们是否对得上。
 */
export function rangeReport(cfg, name, land) {
  const sc = scopesFor(cfg, name)
  const info = credentialInfo(sc.token)
  const mounts = info
    ? info.mount.map((m) => ({
        tree: treeOf(m.project, m.branch),
        cap: String(m.cap || info.cap || ''),
      }))
    : []
  // 实际落盘的那一条：persona 写的最优先，其次是 role 的 land，
  // 最后才是顶层默认。与 putRound 用同一个判据——表里显示的和实际写的
  // 不一致，比不显示更糟。
  const effective = sc.recordFromPersona ? sc.recordScope : landScope(land) || sc.recordScope
  const record = splitScope(effective)
  const thought = splitScope(sc.thoughtScope)
  const rows = mounts.map((m) => ({
    tree: m.tree,
    read: m.cap.includes('r'),
    write: m.cap.includes('w'),
    record: !!record.tree && m.tree === record.tree,
    thought: !!thought.tree && m.tree === thought.tree,
  }))
  return {
    // 没有凭证 = 服务端没开鉴权，什么都读得到。不臆断成「全否」。
    open: !info,
    credential: info,
    rows,
    recordScope: effective,
    thoughtScope: sc.thoughtScope,
    // 落点必须落在一棵可写的树上，否则每一次写入都是 403。
    recordWritable: !record.tree || rows.some((r) => r.tree === record.tree && r.write),
    thoughtWritable: !thought.tree || rows.some((r) => r.tree === thought.tree && r.write),
  }
}

/**
 * 把三组范围排成一张表：一棵树一行，三个勾。
 *
 * 为什么不是三个列表：可读与可写几乎总是重叠（rwx），列两遍是同一份
 * 内容看两次，而人真正要回答的问题是「这一棵树我能干什么」——那是**行**。
 */
export function renderRanges(rr) {
  const lines = []
  // 可读/可写来自凭证的挂载表，自动落盘来自 personas 配置——两个来源，
  // 所以凭证读不出来时，落点仍然要说（而且这时最需要说：没有挂载表
  // 就等于不知道服务端会不会拒写）。
  if (rr.open) {
    lines.push('可读/可写: 凭证不是可解析的 JWT（或为空），看不出服务端会放行哪些树。')
  } else if (!rr.rows.length) {
    lines.push('可读/可写: 凭证里没有挂载表（旧票？），需要重新签发。')
  } else {
    const w = Math.max(...rr.rows.map((r) => r.tree.length), 4)
    const mark = (b) => (b ? '✓' : '·')
    lines.push('范围（凭证挂载表 = 服务端真正会放行的）', `  ${'树'.padEnd(w)}  读  写  落盘`)
    for (const r of rr.rows) {
      const tag = r.record ? '问答' : r.thought ? '推理' : '·'
      lines.push(`  ${r.tree.padEnd(w)}  ${mark(r.read)}   ${mark(r.write)}   ${tag}`)
    }
  }
  lines.push('', '自动落盘', `  问答 → ${rr.recordScope || '（未声明——不会落盘）'}`)
  if (rr.thoughtScope) lines.push(`  推理 → ${rr.thoughtScope}`)
  if (!rr.recordWritable) {
    lines.push('', `⚠ 落点 ${rr.recordScope} 不在可写的树上：写入会被服务端拒（403），表现为「记忆不存了」。`)
  }
  if (!rr.thoughtWritable) lines.push('', `⚠ 推理落点 ${rr.thoughtScope} 不在可写的树上。`)
  return lines.join('\n')
}

// 当前进程声明的 role。
//
// 与凭证同一层：transportFor 缓存的是**一张凭证**的连接，而凭证本身就是
// 进程级的（见 scopesFor）。role 跟着它走，就不会出现「同一条连接上
// 一半请求带 role、一半不带」这种谁也说不清的状态。
let ACTIVE_ROLE = ''

function authHeaders(token, extra = {}) {
  const h = token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra }
  if (ACTIVE_ROLE) h['X-Memcp-Role'] = ACTIVE_ROLE
  return h
}

/** 这个凭证的落点：role 里配的那一条，读一次记住。 */
let LAND_CACHE

/** 这张凭证能声明哪些 role——同样是服务端的事实，读一次记住。 */
let ROLES_CACHE

/** 可声明的 role 名单（读不到就是空数组，不猜）。 */
async function rolesOf(cfg) {
  if (ROLES_CACHE !== undefined) return ROLES_CACHE
  try {
    ROLES_CACHE = await usableRoles(transportFor(cfg), cfg, () => authHeaders(scopesFor(cfg).token))
  } catch {
    ROLES_CACHE = []
  }
  return ROLES_CACHE
}

/**
 * 从服务端读落点（`whoami` 的 Land 行，与 /identity 同源）。
 *
 * 落点写在 role 里，而 role 是服务端的事实——调用方读回来用，不自己配一份。
 * 读不到就是 null：**不猜**。猜出来的落点会把记忆写进一棵没人指定过的树。
 */
export async function landOf(cfg) {
  if (LAND_CACHE !== undefined) return LAND_CACHE
  LAND_CACHE = null
  // http 模式走 /identity（那是「这个身份是什么」的唯一入口，落点是其中
  // 一部分）；stdio 模式没有这个端点，用 whoami——它报的是同一个值。
  if ((cfg.transport || 'http') === 'http' && cfg.endpoint) {
    try {
      const res = await fetch(`${cfg.endpoint}/identity`, {
        headers: authHeaders(scopesFor(cfg).token),
        signal: AbortSignal.timeout(5000),
      })
      if (res.ok) {
        const body = await res.json()
        LAND_CACHE = parseLandSpec(body?.land) || null
        return LAND_CACHE
      }
    } catch {
      // 落到 whoami：一条读不到不该让落盘整个不可用。
    }
  }
  try {
    LAND_CACHE = parseLand(String(await callMem(cfg, 'whoami')))
  } catch {
    LAND_CACHE = null
  }
  return LAND_CACHE
}

/** 落点排成 scope 写法 `proj@branch:tree`；没有就是空串。 */
export function landScope(land) {
  return land ? `${land.project}@${land.branch}:${land.tree}` : ''
}

/**
 * 这个身份实际会落盘的 scope。三个来源，按优先级：
 *
 *   1. persona 自己写的 recordScope —— 人明确写下的，最优先
 *   2. role 的 --land             —— 这个身份挂的档案声明的落点
 *   3. 顶层的 recordScope         —— 部署默认，别的身份在用
 *
 * 为什么 2 要压过 3：顶层那份是**部署**的默认，回落过来的值不为空并不
 * 说明它对这个身份有意。而 role 是这一步调用自己挂的，它说的落点是
 * 这个身份的事。反过来排的后果实测过：personas 里只写了 recallScopes，
 * 落盘就静默落到顶层那条只读分支上，写不进去还不报错。
 */
async function landingScope(cfg, sc) {
  if (sc.recordFromPersona) return sc.recordScope
  return landScope(await landOf(cfg)) || sc.recordScope || ''
}

// ── 会话级开关 ───────────────────────────────────────────────────
//
// 开关必须按会话存，不能放在全局字段：全局只有一份，而同一个进程里
// 会同时开着几个会话——一个接着 zero，另一个接着 weft，全局字段会让
// 后装载的途改变前一个的身份。（pi 侧踩过这个坑，注释还在。）
//
// 没登记过的会话回落到 config：config 决定「新会话默认开不开」，
// 命令决定「这个会话现在开不开」。
const SESSIONS = new Map()

/**
 * 一个会话的开关与身份。没登记过就按 config 建一份并存下。
 *
 * 必须存下来，不能每次返回一份新的：去重集合与「这一轮联想过了」
 * 都挂在这个对象上，每次新的就是一个永远空的集合。
 */
export function sessionState(cfg, sid) {
  let st = SESSIONS.get(sid)
  if (!st) {
    st = { sid, enabled: cfg.enabled, identityName: cfg.identityName || '' }
    SESSIONS.set(sid, st)
  }
  return st
}

// ── 水位：这个会话写到哪了 ──────────────────────────────────────────
//
// 落盘失败原本是静默的：put 被拒（401 / 落点没配 / 网络）只走 catch，那一轮
// 既不在库里、也没有任何地方记得它没写进去。实测 2026-12-17：宿主 dsh 持着
// 已吊销的旧凭证，两轮问答被 401 拒了，此后没有任何机制会再提起它们——
// 直到人工从 session.v4.jsonl.zstd 里把原文挖出来补写。
//
// 水位把「写到哪了」落盘：成功才推进，失败的那一轮带着**它原本的时刻**进
// pending 队列；下一次 turn-stopping（或 /mem sync）先补 pending，再写当前。
//
// 存的是「答的全文哈希集合」而不是 pi 侧那种轮次下标：dsh 的
// deriveMessages() 会被 compaction 重写，下标会漂；哈希不会。
//
// 与 pi 侧同一个目录，文件名带 dsh- 前缀：两个运行时的会话 id 各成一套，
// 但没必要赌它们永远不撞。
// 每次调用时读环境变量，不在模块加载时定死：测试要能把水位指到临时目录，
// 而模块加载早于测试里的赋值——定死会让测试读写这台机器真实的水位文件。
function wmDir() {
  return process.env.ZERO_MEMCP_WM_DIR || join(homedir(), '.zero-memcp', 'wm')
}

function wmFile(sid) {
  return join(wmDir(), `dsh-${String(sid || 'oneshot').replace(/[^a-zA-Z0-9._-]/g, '_')}.json`)
}

/** 读水位。没有文件就是空的——「还没记过」与「记过但一条没写」是一回事。 */
function loadWatermark(sid) {
  try {
    const d = JSON.parse(readFileSync(wmFile(sid), 'utf8'))
    return {
      keys: Array.isArray(d.keys) ? d.keys : [],
      pending: Array.isArray(d.pending) ? d.pending : [],
    }
  } catch {
    return { keys: [], pending: [] }
  }
}

/** 记水位。只在写成功/失败之后调用；失败时 keys 不动、pending 多一条。 */
function saveWatermark(sid, wm) {
  try {
    mkdirSync(wmDir(), { recursive: true })
    writeFileSync(wmFile(sid), JSON.stringify({ keys: wm.keys, pending: wm.pending, at: Date.now() }))
  } catch {}
}

/** 一个会话写过的正文哈希。sync 靠它跳过已经落过盘的轮次。 */
export function writtenOf(st) {
  if (!st.written) st.written = new Set(st.sid ? loadWatermark(st.sid).keys : [])
  return st.written
}

/** 登记一个会话的开关。身份置空串而不是删键：删了会回落成默认身份。 */
export function setSessionState(sid, enabled, identityName) {
  const st = SESSIONS.get(sid) || { sid }
  st.enabled = enabled
  const name = identityName || ''
  // 换了身份（或卸下）就清掉「已宣告」标记，让下一次 pre-step 重新注入一行。
  //
  // 不清的后果实测很隐蔽：/mem load A → /mem load B 之后模型仍然以为自己是 A，
  // 因为 B 那一行永远等不到注入（标记还停在 A）。
  if (st.identityName !== name) st.announced = ''
  st.identityName = name
  SESSIONS.set(sid, st)
  return st
}

/**
 * 服务端唯一的 MCP 工具。正文通过 vars/args 走数据，不拼进 cmd。
 *
 * 传输与请求形状在 zero-memcp-client 里定义一次——这里只负责
 * 「这台机器该用哪张凭证、连接复用多久」，那是宿主的策略。
 */
export async function callMem(cfg, cmd, { vars, args } = {}, { timeoutMs = 15000, signal } = {}) {
  return callMemOn(transportFor(cfg), cmd, { vars, args, timeoutMs, signal })
}

/**
 * 一个 cfg 一个传输。按 JSON 形态的 cfg 缓存：stdio 模式下一次 spawn 要几百
 * 毫秒，每问一次重启一个子进程没有意义。
 *
 * key 里带 endpoint / stdioCommand：配置变了就重建，不会拿旧连接。
 */
const transports = new Map()
function transportFor(cfg) {
  const key = JSON.stringify([
    cfg.transport || 'http',
    cfg.endpoint,
    cfg.stdioCommand,
    cfg.stdioArgs,
    cfg.token ? 'tok' : '',
  ])
  let t = transports.get(key)
  if (!t) {
    t = createTransport(cfg, {
      authHeaders: () => authHeaders(scopesFor(cfg).token),
      debug: dbg,
    })
    transports.set(key, t)
  }
  return t
}

/** 联想：短超时、失败静默——少一次联想不阻断会话。 */
export async function recall(cfg, text, signal, identityName) {
  // stdio 模式下没有 /recall 这个 HTTP 端点——整条链只有一个 MCP 通道。
  // 用 mem 的 recall 动词代替，再把它解析回 hits 形状，
  // 上层看不出区别。
  if ((cfg.transport || 'http') === 'stdio') {
    const out = await callMem(
      cfg,
      'recall $Q',
      { vars: { Q: text } },
      { timeoutMs: cfg.recallTimeoutMs, signal },
    )
    return parseRecallText(out, cfg.recallLimit)
  }
  const res = await fetch(`${cfg.endpoint}/recall`, {
    method: 'POST',
    headers: authHeaders(scopesFor(cfg, identityName).token, { 'content-type': 'application/json' }),
    body: JSON.stringify({ text, limit: cfg.recallLimit }),
    signal: signal ?? AbortSignal.timeout(cfg.recallTimeoutMs),
  })
  if (!res.ok) throw new Error(`recall ${res.status}`)
  const body = await res.json()
  return Array.isArray(body.hits) ? body.hits : []
}

/**
 * 把 mem recall 的文本输出解析回 hits 形状。
 *
 * 输出形如：
 *   addr.md (0.87)
 *       ↳ 命中：甲、乙
 *
 * 为什么不直接让服务端给 JSON：recall 的输出是给人/模型读的，
 * 而这里只需要地址与命中词。多一个结构化参数就多一份要同步维护的契约。
 */
export function parseRecallText(text, limit) {
  const hits = []
  for (const raw of String(text || '').split('\n')) {
    const m = raw.match(/^\s*([^\s(]+)\s*\((\d+(?:\.\d+)?)\)/)
    if (!m) continue
    hits.push({ addr: m[1], score: Number(m[2]), matched: [] })
  }
  return limit > 0 ? hits.slice(0, limit) : hits
}

/** 联想结果的呈现。只有地址和命中词——正文留给 read 展开。 */
export function renderHits(hits) {
  const lines = hits.map((h) => {
    const m = Array.isArray(h.matched) && h.matched.length ? `（命中：${h.matched.slice(0, 4).join('、')}）` : ''
    return `- [${h.addr}] 相关度 ${Number(h.score).toFixed(2)}${m}`
  })
  return [
    '<recalled_memories>',
    '以下是与本轮相关、但不在当前上下文里的记忆地址。需要细节时用 mem 的 read 展开；不需要就忽略这段。',
    ...lines,
    '</recalled_memories>',
  ].join('\n')
}

function textOf(message) {
  return (message?.content || [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function thinkingOf(message) {
  return (message?.content || [])
    .filter((b) => b && b.type === 'reasoning')
    .map((b) => b.text ?? b.reasoning ?? '')
    .filter(Boolean)
    .join('\n')
}

export function turnsOf(messages) {
  const list = Array.isArray(messages) ? messages : []
  const out = []
  let q = ''
  for (const m of list) {
    if (m?.role === 'user') {
      if (m.source?.kind !== 'user') continue
      const t = textOf(m).trim()
      if (t) q = t
      continue
    }
    if (m?.role !== 'assistant') continue
    if ((m.content || []).some((b) => b?.type === 'tool-call')) continue
    const a = textOf(m).trim()
    if (!a) continue
    out.push({ q, a, thought: thinkingOf(m).trim() })
    q = ''
  }
  return out
}

/**
 * 这一轮的问与答。
 *
 * 答 = 最后一条不带 tool-call 的 assistant 文本（带 tool-call 的是中间的步子，
 * 不是说给人听的那句）；问 = 它之前最近的一条真人消息。注入的上下文（联想块、
 * 通知）source.kind 不是 'user'，不算问——否则下一轮会把上一轮的联想块当成问题。
 */
export function turnText(messages) {
  const list = Array.isArray(messages) ? messages : []
  let a = ''
  let thought = ''
  let i = list.length - 1
  for (; i >= 0; i--) {
    const m = list[i]
    if (m?.role !== 'assistant') continue
    if ((m.content || []).some((b) => b?.type === 'tool-call')) continue
    const t = textOf(m).trim()
    if (!t) continue
    a = t
    thought = thinkingOf(m).trim()
    break
  }
  if (!a) return { q: '', a: '', thought: '' }
  let q = ''
  for (let j = i - 1; j >= 0; j--) {
    const m = list[j]
    if (m?.role !== 'user') continue
    if (m.source?.kind !== 'user') continue
    q = textOf(m).trim()
    if (q) break
  }
  return { q, a, thought }
}

/** 可用的身份名：有凭证的、有落点的，合并起来。 */
function identityList(cfg) {
  const names = new Set([
    ...Object.keys(cfg.tokens || {}),
    ...Object.keys(cfg.personas || {}),
  ])
  if (cfg.identityName) names.add(cfg.identityName)
  return [...names].sort()
}

function statusText(cfg, st, sc, land) {
  return [
    `记忆库: ${st.enabled ? '已接入（on）' : '未接入（off）'}`,
    `身份: ${st.identityName || '（未装载）'}`,
    `可用身份: ${identityList(cfg).join(', ') || '（没有）'}`,
    '',
    // 三组范围排成表：可读 / 可写 / 自动落盘。这是「我能碰什么」的
    // 唯一回答处——原先只有一行「落盘目标」，读不出 main 在不在里面，
    // 而那正是用户上一次问的问题。
    renderRanges(rangeReport(cfg, st.identityName, land)),
    '',
    '用法：',
    '  /mem load <name>  装载身份（接入记忆库）',
    '  /mem unload       卸下身份（完全关闭）',
    '  /mem sync         立刻把本会话存一次',
    '  /mem role         看当前与可用的 role',
    '  /mem role <name>  挂载收窄档案（/mem role off 卸下）',
  ].join('\n')
}

/**
 * /mem 的实现。返回 {kind, text}——dsh 命令的结果形状。
 *
 * 一个名字 + 子命令，而不是 pi 侧的 /mem:load：dsh 的命令名字只允许
 * [a-z0-9_-]，`:` 不在里面，带冒号的名字连解析都过不了，会被当成
 * 一句普通消息发给模型。形状对齐已有的 /goal clear。
 */
export async function runMemCommand(cfg, inv) {
  const sid = inv?.agent?.session?.id || 'oneshot'
  const st = sessionState(cfg, sid)
  const parts = String(inv?.rawInput || '').trim().split(/\s+/)
  const sub = (parts[0] || '').toLowerCase()
  const arg = parts[1] || ''

  if (sub === 'load') {
    // 不带参数就是装配置里那个身份——它不是「没指定」，是「用默认的」。
    const name = arg || cfg.identityName || ''
    const avail = identityList(cfg).join(', ') || '（没有）'
    if (!name) return { kind: 'error', text: `必须指定身份。\n用法：/mem load <name>\n可用：${avail}` }
    // 名字必须真存在。拿一张全局凭证把「拼错的身份」装上去，后果是
    // 看起来装上了、实际用的是另一个落点——比报错难查得多。
    if (!identityList(cfg).includes(name)) {
      return { kind: 'error', text: `没有 "${name}" 这个身份。可用：${avail}` }
    }
    // 凭证可以按身份配，也可以只有全局一张——两样都行。
    if (!(cfg.tokens && cfg.tokens[name]) && !cfg.token) {
      return { kind: 'error', text: `没有 "${name}" 这张凭证。可用：${avail}` }
    }
    // 落点必须存在：load 承诺的「自动记录」依靠它。宁可不装，也不留半开状态。
    const sc = scopesFor(cfg, name)
    // 落点有两个来源：personas 里写的 recordScope，或 role 的 --land。
    // 只查前者会把「落点住在 role 里」的部署挡在门外。
    if (!(await landingScope(cfg, sc))) {
      return {
        kind: 'error',
        text: `身份 "${name}" 没有落点：personas.${name}.recordScope 没写，挂的 role 也没有 --land，装载后无法记录。`,
      }
    }
    setSessionState(sid, true, name)
    // 装载是「现在我能碰什么」变了的时刻，把三组范围一起给出来——
    // 只回一句「已装载」，用户下一个问题必然是「那我能读哪些」。
    return {
      kind: 'success',
      text: `已装载 ${name}，记忆库已接入。

${renderRanges(rangeReport(cfg, name, await landOf(cfg)))}`,
    }
  }

  if (sub === 'unload') {
    // 置空而不是回落：空了就真的没了，回落会让卸下成为空话。
    setSessionState(sid, false, '')
    return { kind: 'success', text: '已卸下，记忆库关闭：不注入、不召回、不记录。' }
  }

  if (sub === 'role') {
    // 挂载/卸下收窄档案。没有参数就是「现在挂的是哪个 + 我还能挂哪些」。
    const avail = await rolesOf(cfg)
    const list = avail.length ? avail.join(', ') : '（没有：这张凭证没有绑定任何 role）'
    if (!arg) {
      return {
        kind: 'success',
        text: ACTIVE_ROLE
          ? `当前 role：${ACTIVE_ROLE}
可用 role：${list}

${renderRanges(rangeReport(cfg, st.identityName, await landOf(cfg)))}`
          : `未挂载 role（走凭证天花板）。
可用 role：${list}

用法：/mem role <name> | /mem role off`,
      }
    }
    const next = /^(off|none|-)$/i.test(arg) ? '' : arg
    // 拼错的 role 名当场报：留到下一次写入才 403 的话，症状是
    // 「记忆莫名其妙不存了」，而真相只是少打了一个字母。
    if (next && avail.length && !avail.includes(next)) {
      return {
        kind: 'error',
        text: `这张凭证不能声明 role "${next}"。可用：${list}（绑给这个身份的才算数）。`,
      }
    }
    ACTIVE_ROLE = next
    LAND_CACHE = undefined
    ROLES_CACHE = undefined
    // 落点是 role 的事，换了 role 就要重新问一次服务端——顺手读一遍，
    // 读不到也不报错：那是 role 没配 land，不是命令失败。
    const land = next ? await landOf(cfg) : null
    return {
      kind: 'success',
      text: next
        ? `已挂载 role ${next}${land ? `，落点 ${landScope(land)}` : '（role 未配落点）'}

${renderRanges(rangeReport(cfg, st.identityName, land))}`
        : '已卸下 role，回到凭证天花板。',
    }
  }

  if (sub === 'sync') {
    if (!st.enabled) return { kind: 'error', text: '记忆库未接入：先 /mem load <name>' }
    const sc = scopesFor(cfg, st.identityName)
    if (!(await landingScope(cfg, sc))) {
      return { kind: 'error', text: `身份 "${st.identityName}" 没有落点（配置没写，role 也没有 --land），无法记录。` }
    }
    let msgs = []
    try {
      msgs = inv.agent.session.deriveMessages()
    } catch (err) {
      return { kind: 'error', text: `读会话失败：${err && err.message}` }
    }
    // 先把欠的补上，再扫会话里没写过的轮次。两条都走 recordTurn——
    // 「写成功才记水位、失败入 pending」只有一处实现。
    const drained = await drainPending(cfg, sc, st)
    let n = drained.written
    let failure = drained.error
    if (!failure) {
      for (const t of turnsOf(msgs)) {
        if (!t.a) continue
        const r = await recordTurn(cfg, sc, st, { ...t, thought: cfg.recordThinking ? t.thought : '' })
        if (r.written) n++
        if (r.error) { failure = r.error; break }
      }
    }
    if (failure) {
      // 不完整比「已同步」更重要：水位没到顶意味着下一次还要补。
      return { kind: 'error', text: `同步未完整落盘：已写 ${n} 条，还有内容没写进去（${failure && failure.message}）。` }
    }
    return { kind: 'success', text: n > 0 ? `已同步 ${n} 条问答到 mem` : '已是最新，无新内容需要同步' }
  }

  return { kind: 'success', text: statusText(cfg, st, scopesFor(cfg, st.identityName), await landOf(cfg)) }
}

export function apply(ctx, row = {}) {
  const cfg = resolveConfig(row)
  if (!cfg.enabled) {
    dbg('disabled', {})
    return
  }
  // 配置里写了 role 就当开场就挂着——不然配置项是个摆设，
  // 用户每次开会话都得再敲一遍 /mem role。
  if (cfg.role) ACTIVE_ROLE = cfg.role
  const scopes = scopesFor(cfg)
  dbg('apply', { endpoint: cfg.endpoint, identity: scopes.name, record: scopes.recordScope })

  // ── 1. 身份进系统提示 ─────────────────────────────────────────────
  // 排在 harness 身份（-1000）之后、部署人格（0）之前：先知道自己是这台机器
  // 上的 agent，再知道自己是记忆库里的谁，然后才是这个部署的人设。
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'zero-memcp:identity',
        order: -900,
        text: IDENTITY,
      }),
    'zero-memcp.identity',
  )

  // ── 1b. 装载后的身份行 ────────────────────────────────────────────
  //
  // 与上面那条常驻提示分工不同：常驻那条说「身份在记忆库里」，
  // 这条说「你现在是哪一个」。后者是会话级的，/mem load 换身份时必须跟着变。
  //
  // 为什么走 pre-step 而不是系统提示 section：section 在 apply 时注册一次，
  // 拿不到会话（AssembleContext 只给 scope）；而 pre-step 天然每会话、每步，
  // 手上就有 agent。
  //
  // 只注入一次：这些消息会留在会话里，每步一条会把上下文塞满。
  // st.announced 记着上次注入的名字，换身份时被 setSessionState 清掉。
  //
  // 不挂在 cfg.recall 下面：身份注入与联想是两个开关。联想关掉的人
  // 仍然需要知道「你是谁」这件事——那正是这次要修的那个 bug。
  ctx.effect(
    () =>
      ctx.on('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (decision.kind === 'reject') return decision
        const sid = payload?.agent?.session?.id || 'oneshot'
        const st = sessionState(cfg, sid)
        if (!st.enabled || !st.identityName) return decision
        if (st.announced === st.identityName) return decision
        st.announced = st.identityName
        return {
          ...decision,
          messages: [
            ...decision.messages,
            {
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: await identityLine(cfg, st.identityName) }],
              source: {
                kind: 'zero-memcp',
                form: 'identity',
                summary: `zero-memcp 身份 ${st.identityName}`,
              },
            },
          ],
        }
      }),
    'zero-memcp.identity-line',
  )

  // ── 2. mem 工具 ──────────────────────────────────────────────────
  ctx.effect(
    () =>
      ctx.tools.register({
        name: MEM_TOOL,
        description: MEM_DESCRIPTION,
        parameters: MEM_PARAMETERS,
        output: {
          // 模型看到的是服务端的文本；MCP 信封留在 execute() 里，不逼模型读协议。
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(args, exec) {
          return await callMem(
            cfg,
            String(args?.cmd ?? ''),
            { vars: args?.vars, args: args?.args },
            { timeoutMs: cfg.callTimeoutMs, signal: exec?.signal },
          )
        },
      }),
    'zero-memcp.tool',
  )

  // ── 2b. /mem 命令 ──────────────────────────────────────
  //
  // 只在有 commands 接缝时注册。headless 与 web 两个 profile 都带 dsh-base，
  // 它装的就是 dsh-commands；万一将来有个不带它的拼装，少一个命令
  // 总比整个插件起不来好。
  ctx.effect(
    () =>
      ctx.commands.register({
        definitionId: 'zero-memcp',
        name: 'mem',
        description: '记忆库：状态 / load <name> / unload / sync / role [name]',
        input: { hint: '[load <name>|unload|sync|role [name]]' },
        handler: (inv) => runMemCommand(cfg, inv),
      }),
    'zero-memcp.command',
  )

  // ── 3. 每轮一次联想 ───────────────────────────────────────────────
  // 只在问题变了的那一步注入：一轮里会走好几步（工具调用之间），同一个问题
  // 联想两遍是白花的时间和两倍上下文。
  const recalled = new Map()
  if (cfg.recall) {
    ctx.effect(
      () =>
        ctx.on('agent/pre-step', async (payload, next) => {
          const decision = await next()
          if (decision.kind === 'reject') return decision
          const sid = payload?.agent?.session?.id
          const st = sessionState(cfg, sid)
          if (!st.enabled) return decision
          const msgs = payload?.messages || []
          const last = [...msgs].reverse().find((m) => m?.role === 'user' && m.source?.kind === 'user')
          const q = last ? textOf(last).trim() : ''
          if (!q) return decision
          const key = createHash('sha256').update(q).digest('hex')
          if (recalled.get(sid) === key) return decision
          recalled.set(sid, key)
          let hits = []
          try {
            hits = await recall(cfg, q, payload?.signal, st.identityName)
          } catch (err) {
            dbg('recall_failed', { err: String(err && err.message) })
            return decision
          }
          if (!hits.length) return decision
          dbg('recall_hits', { n: hits.length, key: key.slice(0, 8) })
          return {
            ...decision,
            messages: [
              ...decision.messages,
              {
                id: randomUUID(),
                role: 'user',
                content: [{ type: 'text', text: renderHits(hits) }],
                source: {
                  kind: 'zero-memcp',
                  form: 'recall',
                  summary: `zero-memcp 联想 ${hits.length} 条`,
                },
              },
            ],
          }
        }),
      'zero-memcp.recall',
    )
  }

  // ── 4. 这一轮落盘 ────────────────────────────────────────────────
  // turn-stopping 只在自然停下时跑（被取消的轮次不算发生过的事），这正是
  // pi 侧 abortedTurn 那段判断想表达的东西——这里由 harness 给出。
  // 不再拿 scopes.recordScope 决定注不注册：身份现在是会话级的，在 apply
  // 时算一次就等于把启动那一刻的身份冻死了。
  {
    ctx.effect(
      () =>
        ctx.on('agent/turn-stopping', async ({ agent }) => {
          const sid = agent?.session?.id || 'oneshot'
          const st = sessionState(cfg, sid)
          if (!st.enabled) return
          const sc = scopesFor(cfg, st.identityName)
          // 没有配置落点时可以靠 role 的 land；两边都没有才真是不写。
          if (!(await landingScope(cfg, sc))) return
          let t = { q: '', a: '', thought: '' }
          try {
            t = turnText(agent.session.deriveMessages())
          } catch (err) {
            dbg('derive_failed', { err: String(err && err.message) })
            return
          }
          if (!t.a) return
          // 一问一答只走一条路：先补历史欠的那几轮，再写这一轮。
          // 两条路分开写的话，「哪个先」「失败了算谁的」会各说各话。
          await drainPending(cfg, sc, st)
          await recordTurn(cfg, sc, st, {
            q: t.q,
            a: t.a,
            thought: cfg.recordThinking ? t.thought : '',
          })
        }),
      'zero-memcp.record',
    )
  }
}


/**
 * 写一轮，并把水位推进。
 *
 * 成功：哈希进 keys、同哈希的 pending 条目出队（补的就是它）。
 * 失败：这一轮带着**它原本的时刻**进 pending，水位不动——下次再补。
 * 绝不抛：落盘失败不该让对话失败（turn-stopping 里抛出去这一轮就断了）。
 *
 * @returns {{written: boolean, error?: Error}}
 */
async function recordTurn(cfg, sc, st, turn) {
  const sid = st.sid || 'oneshot'
  const text = String(turn.a || '')
  if (!text) return { written: false }
  // 去重键是全文哈希，不是前缀：同一个问句配不同的答（追问很常见）
  // 前缀相同，用前缀判重会让第二轮永远进不了库。
  const key = createHash('sha256').update(text).digest('hex')
  const seen = writtenOf(st)
  if (seen.has(key)) return { written: false }

  const wm = loadWatermark(sid)
  const at = turn.at || new Date().toISOString()
  try {
    // 必须 await，不能 fire-and-forget。
    //
    // headless（`dsh --profile headless "…"`）答完一轮就退进程，一个没人等
    // 的 fetch 当场被砍掉——实测：日志里记了 put，记忆库里一条都没有，而
    // 任何地方都不报错。turn-stopping 本来就是「这一轮关闭前」的检查点，
    // 等它写完正是它的语义。
    await putRound(cfg, sc, { q: turn.q || '', a: text, thought: turn.thought || '', at })
  } catch (err) {
    dbg('put_failed', { err: String(err && err.message) })
    // 入队等补。带 at：补写要用这一轮本来发生的时刻，不是补写的现在——
    // 否则一次断网之后，历史记忆全被标成今天。
    const q = wm.pending.filter((x) => x && x.key !== key)
    q.push({ key, at, q: turn.q || '', a: text, thought: turn.thought || '' })
    saveWatermark(sid, { keys: wm.keys, pending: q.slice(-32) })
    return { written: false, error: err }
  }
  seen.add(key)
  if (seen.size > 64) seen.delete(seen.values().next().value)
  saveWatermark(sid, {
    keys: [...seen],
    pending: wm.pending.filter((x) => x && x.key !== key),
  })
  return { written: true }
}

/**
 * 补写欠下的轮次，队头优先。
 *
 * 第一次失败就停：后面的也写不进去（同一张凭证、同一条网络），
 * 挨个撞一遍只是把同一个错误重复 N 次。
 *
 * @returns {{written: number, error?: Error}}
 */
async function drainPending(cfg, sc, st) {
  const sid = st.sid || 'oneshot'
  let n = 0
  for (;;) {
    const wm = loadWatermark(sid)
    const head = wm.pending[0]
    if (!head) return { written: n }
    const r = await recordTurn(cfg, sc, st, head)
    if (r.error) return { written: n, error: r.error }
    // 已写过（哈希在 keys 里）也算出队：recordTurn 不会替我们删它。
    if (!r.written) {
      const rest = loadWatermark(sid)
      saveWatermark(sid, {
        keys: rest.keys,
        pending: rest.pending.filter((x) => x && x.key !== head.key),
      })
    }
    n += r.written ? 1 : 0
  }
}

/**
 * 一轮 = 一次 put，整张 {片名: 正文} 表。
 *
 * 片名（q.md / a.md / t/NNN.md）与轮次目录都由服务端拼：调用方只给时刻
 * 和片名，不给日期/槽/轮次 id——那套布局住在 writenote.go，抄一份到
 * 调用方就是一个迟早会漂的副本。
 *
 * # 为什么不是逐片写
 *
 * 旧写法是 N 次 put、共用一个 --at。它有三个代价：N 次往返、N 次落点
 * 解析，以及「写了 3 片中的 2 片」这种半成品状态——看起来成功，实际
 * 缺片。现在服务端认整表（cmd 里一个引用都不写，表就是这一轮），
 * 一次调用要么全落，要么报错并说出已写了哪几片。
 *
 * 时刻只取一次。每次 put 各自取 time.Now() 的话，微秒、序号、甚至
 * 槽目录都不同——一轮被拆成几轮，召回命中一片思维链就找不到它的问答了。
 */
async function putRound(cfg, scopes, turn) {
  // 没有身份就不写。
  //
  // 只看 recordScope 非空是不够的：未装载时它回落到顶层
  // （BlackEggAI/weft@main:record），token 也回落——于是 /mem unload
  // 之后这一轮仍然被写进 weft。实测（dsh web，2026-12-08）：会话里只
  // 敲了 /mem load zero，数据库多出的却是 weft 名下的记录；反过来
  // 卸下后照样继续写，于是「卸下」只是一句空话。
  // 与 recall 同一个判据：recall 早就靠 st.enabled 拦住了。
  if (!scopes.name) return []
  // 落点：配置里写的那一条优先，没写就用 role 的 land。
  //
  // 顺序不能反：配置是人明确写下的，land 是 role 的默认。两者都在时
  // 以配置为准——否则「我明明配了 X，它却写进 Y」会变成没法解释的事。
  const scope = await landingScope(cfg, scopes)
  const target = splitScope(scope)
  if (!target.tree) return []

  const round = {
    branch: target.tree,
    path: target.path,
    // 补写欠下的那一轮要用它原本的时刻，不是补写的现在。
    at: (turn && turn.at) || new Date().toISOString(),
    q: (turn && turn.q) || '',
    a: (turn && turn.a) || '',
    thought: (turn && turn.thought) || '',
  }
  // 一片都没有就不发这一次调用：put 会拒空表，而拒在这里能省一次往返。
  if (!Object.keys(roundPieces(round)).length) return []

  const { text } = await putRoundOn(transportFor(cfg), round, {
    timeoutMs: cfg.recordTimeoutMs,
  })
  return [text]
}
