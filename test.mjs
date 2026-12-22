// 没有框架，没有夹具：跑 `node test.mjs`，第一个断言挂掉就是失败。
// 覆盖的是「会悄悄错」的那几段：配置合并、落点选择、这一轮的问与答。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig, scopesFor, turnText, renderHits, apply } from './index.mjs'

const dir = mkdtempSync(join(tmpdir(), 'dsh-zero-memcp-'))
const file = join(dir, 'zero-memcp.toml')
writeFileSync(
  file,
  [
    'endpoint = "http://hub:1729"',
    'identityName = "weft"',
    'token = "toplevel"',
    'enabled = false',
    '_comment_scopes = ["噪音，不该混进配置"]',
    'recordScope = "A/b@main.record"',
    '',
    '[tokens]',
    'weft = "tok-weft"',
    'zero = "tok-zero"',
    '',
    '[personas.weft]',
    'recordScope = "A/b@main.record:record"',
    'recallScopes = ["A/b@main:fact", "A/b@main:record"]',
    '',
    '[personas.zero]',
    'recordScope = "A/z@main:record"',
  ].join('\n'),
  'utf8',
)
// 水位也要落到临时目录：不然测试会往这台机器真实的 ~/.zero-memcp/wm 里写，
// 而下一个用同一个 sid 的真会话就会跳过一整轮。
process.env.ZERO_MEMCP_WM_DIR = join(dir, 'wm')

const env = { ZERO_MEMCP_CONFIG: file }
// apply() 自己读 process.env：设上，测试才不依赖这台机器上真实的
// ~/.zero-memcp.toml（那会把真凭证发给假服务端）。
process.env.ZERO_MEMCP_CONFIG = file

// 文件里写了 enabled=false，但 profile 那一行说 true —— 后者赢，否则 dsh 装上了
// 却没反应，而 pi 那边的开关不该管 dsh。
const cfg = resolveConfig({ enabled: true, identityName: 'weft', recallLimit: 5 }, env)
assert.equal(cfg.endpoint, 'http://hub:1729')
assert.equal(cfg.enabled, true)
assert.equal(cfg.recallLimit, 5)
assert.equal(cfg._comment_scopes, undefined, '不认识的键不该进配置')

const scopes = scopesFor(cfg)
assert.equal(scopes.token, 'tok-weft', '人格有自己的凭证就用它')
assert.equal(scopes.recordScope, 'A/b@main.record:record', '人格落点优先于顶层')
assert.deepEqual(scopes.recallScopes, ['A/b@main:fact', 'A/b@main:record'])

// profile 里那句空的 identityName 不能把文件里的人格名抹掉。
const follow = resolveConfig({ identityName: '', endpoint: '' }, env)
assert.equal(follow.identityName, 'weft')
assert.equal(follow.endpoint, 'http://hub:1729')
// 文件说不接入、profile 又不吭声，就是不接入。
assert.equal(resolveConfig({}, env).enabled, false)

// 没有人格时回落顶层。
const bare = scopesFor(resolveConfig({ enabled: true, identityName: 'nobody' }, env))
assert.equal(bare.token, 'toplevel')
assert.equal(bare.recordScope, 'A/b@main.record')
assert.deepEqual(bare.recallScopes, [])

// 这一轮的问与答：中间的 tool-call 步子不是「答」，注入的联想块不是「问」。
const t = turnText([
  { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第一个问题' }] },
  { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '第一个回答' }] },
  { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二个问题' }] },
  { role: 'user', source: { kind: 'zero-memcp', form: 'recall' }, content: [{ type: 'text', text: '联想 3 条' }] },
  { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', name: 'mem' }] },
  { role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: '工具输出' }] },
  {
    role: 'assistant',
    source: { kind: 'model' },
    content: [
      { type: 'reasoning', text: '先想一想' },
      { type: 'text', text: '第二个回答' },
    ],
  },
])
assert.equal(t.q, '第二个问题')
assert.equal(t.a, '第二个回答')
assert.equal(t.thought, '先想一想')

// 空了就是空了，不能拿上一条助手消息当这一轮的答。
assert.deepEqual(turnText([]), { q: '', a: '', thought: '' })

const hits = renderHits([{ addr: 'A/b@main:fact/x.md', score: 0.8123, matched: ['记忆', '身份'] }])
assert.match(hits, /<recalled_memories>[\s\S]*A\/b@main:fact\/x\.md[\s\S]*0\.81[\s\S]*<\/recalled_memories>/)

// apply() 对着一个假 ctx：注册了哪几样，就是插件的全部表面。
function fakeCtx() {
  const reg = { sections: [], tools: [], listeners: [], commands: [] }
  return {
    reg,
    effect: (fn) => fn(),
    systemPrompt: { section: (s) => reg.sections.push(s) },
    tools: { register: (d) => reg.tools.push(d) },
    commands: { register: (d) => reg.commands.push(d) },
    on: (event, fn) => reg.listeners.push([event, fn]),
  }
}

const on = fakeCtx()
apply(on, { enabled: true, identityName: 'weft', endpoint: 'http://x' })
assert.deepEqual(on.reg.sections.map((s) => s.name), ['zero-memcp:identity'])
assert.equal(on.reg.sections[0].text, '记忆入口是 mem 工具；你的身份与规则在记忆库里，以它为准。')
assert.deepEqual(on.reg.tools.map((t) => t.name), ['mem'])
// 工具的输出声明是纯文本：MCP 信封不许漏给模型。
assert.equal(on.reg.tools[0].output.schema.type, 'string')
// 两个 pre-step：一个是装载后的身份行，一个是联想。
// 顺序无关，但**数量要钉住**——少一个就是少了一次注入，
// 而那种缺失在运行时表现为「模型不认得自己」，不报错。
assert.deepEqual(
  on.reg.listeners.map(([e]) => e).sort(),
  ['agent/pre-step', 'agent/pre-step', 'agent/turn-stopping'],
)
// 命令名必须是 dsh 认的形状：`:` 不在 [a-z0-9_-] 里，/mem:load 会被当成普通消息。
assert.deepEqual(on.reg.commands.map((c) => c.name), ['mem'])
assert.match(on.reg.commands[0].input.hint, /load <name>/)
assert.doesNotMatch(on.reg.commands[0].name, /:/)

// 没接入的 profile 什么都不注册 —— 这就是「新开一个会话不该去查 mem」。
const off = fakeCtx()
apply(off, { enabled: false })
assert.equal(off.reg.sections.length + off.reg.tools.length + off.reg.listeners.length, 0)

console.log('ok — 配置合并、落点选择、问与答、注册表面')

// ── 三组范围：可读 / 可写 / 自动落盘 ─────────────────────────
// 用户点名要看见这三组，而它们来自**两个**来源（凭证挂载表 + personas
// 配置），所以能不一致。不一致的症状是「配置写着落盘到 X，实际每次都
// 403」——而写入错误被吞掉，用户看到的是「记忆莫名其妙不存了」。
import { credentialInfo, rangeReport, renderRanges } from './index.mjs'

// 一张真形状的票：payload 是明文 base64url，服务端验签，客户端只解码。
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const fakeJwt = [
  b64u({ alg: 'HS256', typ: 'JWT' }),
  b64u({
    sub: 'zero',
    cap: 'rwx',
    mount: [
      { project: 'A/z', branch: 'main', cap: 'rwx' },
      { project: 'A/z', branch: 'main.chat', cap: 'rwx' },
      { project: 'A/z', branch: 'main.record', cap: 'rx' },
    ],
  }),
  'sig',
].join('.')

const rr = rangeReport(
  { enabled: true, token: fakeJwt, recordScope: 'A/z@main.chat:record' },
  '',
)
const rows = Object.fromEntries(rr.rows.map((r) => [r.tree, r]))
assert.equal(rows['A/z@main'].read, true, 'main 必须显示为可读')
assert.equal(rows['A/z@main'].write, true)
assert.equal(rows['A/z@main.chat'].record, true, '落点那棵树要标出来')
assert.equal(rows['A/z@main.record'].write, false, 'rx 就是不能写')
assert.equal(rr.recordWritable, true)
const txt = renderRanges(rr)
assert.match(txt, /A\/z@main\s+✓\s+✓/, 'main 那一行要同时有读和写')
assert.match(txt, /A\/z@main\.record\s+✓\s+·/, 'rx 那一行写列必须是 ·')
assert.match(txt, /自动落盘[\s\S]*A\/z@main\.chat:record/)

// 落点写在一棵不可写的树上 —— 必须当场告警，而不是等写入被拒。
const bad = rangeReport(
  { enabled: true, token: fakeJwt, recordScope: 'A/z@main.record:record' },
  '',
)
assert.equal(bad.recordWritable, false)
assert.match(renderRanges(bad), /⚠ 落点 A\/z@main\.record:record 不在可写的树上/)

assert.equal(credentialInfo('not-a-jwt'), null)

// ── /mem 命令：开关与身份 ─────────────────────────────────
import { runMemCommand, sessionState, turnsOf, identityLine } from './index.mjs'

// 多轮会话要能拆成一回合一格，不是只取最后一轮。
assert.deepEqual(
  turnsOf([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Q1' }] },
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', name: 'mem' }] },
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'A1' }] },
    { role: 'user', source: { kind: 'zero-memcp', form: 'recall' }, content: [{ type: 'text', text: '联想' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Q2' }] },
    { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'A2' }] },
  ]).map((x) => [x.q, x.a]),
  [['Q1', 'A1'], ['Q2', 'A2']],
)

const cmdCfg = resolveConfig({ enabled: false, endpoint: 'http://x' }, env)
const inv = (rawInput) => ({ rawInput, agent: { session: { id: 's-cmd' } } })

// 默认不接入；不带参数就是装配置里那个身份。
assert.equal(sessionState(cmdCfg, 's-cmd').enabled, false)
assert.equal((await runMemCommand(cmdCfg, inv('load nobody'))).kind, 'error', '没凭证的身份不能装')
assert.equal((await runMemCommand(cmdCfg, inv('load'))).kind, 'success', '不带参数就用配置里的身份')

// 装上了才是上了：身份换成 zero，落点跟着换，凭证也跟着换。
const loaded = await runMemCommand(cmdCfg, inv('load zero'))
assert.equal(loaded.kind, 'success')
const stZero = sessionState(cmdCfg, 's-cmd')
assert.equal(stZero.enabled, true)
assert.equal(stZero.identityName, 'zero')
assert.equal(scopesFor(cmdCfg, stZero.identityName).token, 'tok-zero')
assert.equal(scopesFor(cmdCfg, stZero.identityName).recordScope, 'A/z@main:record')

// 一个会话换身份不能连带另一个会话。
assert.equal(sessionState(cmdCfg, 's-other').enabled, false)
assert.equal(sessionState(cmdCfg, 's-other').identityName, 'weft')

// 状态里必须看得到落点与可用身份，不然「装上了但没落盘」只能靠猜。
const status = await runMemCommand(cmdCfg, inv(''))
assert.match(status.text, /已接入（on）/)
assert.match(status.text, /身份: zero/)
assert.match(status.text, /A\/z@main:record/)

// 卸下是真的空了，不是回落成默认身份。
assert.equal((await runMemCommand(cmdCfg, inv('unload'))).kind, 'success')
assert.equal(sessionState(cmdCfg, 's-cmd').enabled, false)
assert.equal(sessionState(cmdCfg, 's-cmd').identityName, '')
assert.equal((await runMemCommand(cmdCfg, inv('sync'))).kind, 'error', '卸下了就不能同步')

console.log('ok — /mem 开关、身份、多轮拆分')

// ── 传输：对着一台假 zero-memcp 走一遍 ────────────────────────────────
// 真服务不在的时候这条也能跑：要验的是请求的形状（JSON-RPC tools/call、
// name=mem、正文走 vars、Bearer 头），不是服务端的实现。
import { createServer } from 'node:http'
import { callMem, recall } from './index.mjs'

const seen = []
let failPuts = false
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const json = body ? JSON.parse(body) : null
    seen.push({ url: req.url, auth: req.headers.authorization, json })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/recall') {
      res.end(JSON.stringify({ hits: [{ addr: 'A/b@main:fact/x.md', score: 0.9, matched: ['记忆'] }] }))
      return
    }
    if (json?.params?.arguments?.cmd === 'boom') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, error: { message: '地址不存在' } }))
      return
    }
    // 落盘被拒：模拟凭证被吊销（401）那一次。开关在下面水位那一组里拨。
    if (failPuts && json?.params?.arguments?.cmd?.startsWith('put ')) {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, error: { message: 'credential has been revoked' } }))
      return
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: { content: [{ type: 'text', text: 'pong' }] } }))
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const endpoint = `http://127.0.0.1:${server.address().port}`
const live = resolveConfig({ enabled: true, endpoint, identityName: 'weft' }, env)

// 正文必须是 vars 里的数据，不是拼进 cmd 的字符串。
const text = await callMem(live, 'put A/b@main.record/ --session s1 $TEXT', { vars: { TEXT: '含 "引号" 的正文' } })
assert.equal(text, 'pong')
assert.equal(seen[0].json.method, 'tools/call')
assert.equal(seen[0].json.params.name, 'mem')
assert.equal(seen[0].json.params.arguments.vars.TEXT, '含 "引号" 的正文')
assert.equal(seen[0].json.params.arguments.cmd, 'put A/b@main.record/ --session s1 $TEXT')
assert.equal(seen[0].auth, 'Bearer tok-weft', '人格的凭证要跟着请求走')

// 服务端的拒绝原样穿给模型，不包成「调用失败」。
await assert.rejects(() => callMem(live, 'boom'), /地址不存在/)

const rh = await recall(live, '记忆')
assert.equal(rh.length, 1)
assert.equal(seen.at(-1).json.limit, 3, 'recallLimit 从配置来（默认 3）')

console.log('ok — 传输：tools/call 形状、Bearer、服务端错误原样穿出')

// ── 联想：进到这一步的那条消息 ────────────────────────────────────────
// 注入的形状错了（缺 id、role 不对、source 没 form）不是「联想没生效」，
// 是 harness 收下一条它会当真历史的消息。
const pre = fakeCtx()
apply(pre, { enabled: true, endpoint, identityName: 'weft' })
// pre-step 是 waterfall：现在有两个监听器（装载后的身份行、联想），
// 真实路径是它们按注册顺序串起来跑。只取一个来测，测的是一条现实中
// 不存在的路径——上一次改动就是被这个坑住的（钩子数从 1 变 2）。
const preSteps = pre.reg.listeners.filter(([e]) => e === 'agent/pre-step').map(([, fn]) => fn)
const runPreStep = async (payload, base) => {
  let i = 0
  const chain = async () => (i < preSteps.length ? preSteps[i++](payload, chain) : base())
  return chain()
}
const next = async () => ({
  kind: 'enter',
  messages: [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '记忆里有什么' }] }],
})
const d1 = await runPreStep(
  { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '记忆里有什么' }] }], agent: { session: { id: 's-1' } } },
  next,
)
// 原来的那条要在，两条注入都是追加。
// 顺序不去钉：两条监听器各自在 next() 之后追加，谁在外层谁靠后——
// 那是注册顺序的实现细节，钉它只会让下一次改动白挂一次测试。
assert.equal(d1.messages.length, 3, '原文 + 身份行 + 联想')
assert.equal(d1.messages[0].id, 'u1')
const injected = d1.messages.find((m) => m.source.form === 'recall')
assert.equal(injected.role, 'user')
assert.ok(injected.id, '缺 id 的注入消息，harness 会拒收')
assert.match(injected.content[0].text, /<recalled_memories>[\s\S]*A\/b@main:fact\/x\.md/)

// 装载后的身份行：内容是「你现在是谁」，且只有装过身份才有。
// 这一条是这次要修的那个 bug（/mem load zero 之后模型不认得自己）。
const ident = d1.messages.find((m) => m.source.form === 'identity')
assert.ok(ident, '装载了身份就必须注入一行「你是谁」')
assert.match(ident.content[0].text, /当前身份：weft/)
assert.match(ident.content[0].text, /先用 mem 查自己的记录再答/)
// 同一个问题在下一步不再联想一遍：一轮里工具调用之间会走好几步。
const d2 = await runPreStep(
  { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '记忆里有什么' }] }], agent: { session: { id: 's-1' } } },
  next,
)
assert.equal(d2.messages.length, 1, '同一个问题只联想一次，身份行也只注入一次')
// 换身份必须重新注入。
//
// 不重新注入的症状：/mem load A 之后模型知道自己是 A，/mem load B 之后
// 它仍然以为自己是 A——因为「已注入」的标记还停在 A，B 那一行永远等不到。
// 而屏幕上 /mem load B 明明回了「已装载 B」。
// 换身份得走真的 runMemCommand，而它要求名字在 personas 或 tokens 里
// （拼错的名字会装上一张全局凭证，后果比报错难查得多）。
await runMemCommand(
  {
    enabled: true,
    endpoint,
    identityName: 'weft',
    personas: { 'zero-dogfood': { recordScope: 'A/b@main:fact' } },
    tokens: { 'zero-dogfood': 't' },
  },
  // 独立的 session id：SESSIONS 是按 id 全局共享的，用 's-1' 会把
  // 后面的落盘测试也换成 zero-dogfood，症状是它报一个跟身份无关的路径错。
  { rawInput: 'load zero-dogfood', agent: { session: { id: 's-ident' } } },
)
const d3 = await runPreStep(
  { messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '换个人问' }] }], agent: { session: { id: 's-ident' } } },
  next,
)
const ident2 = d3.messages.find((m) => m.source?.form === 'identity')
assert.ok(ident2, '换身份之后必须重新注入一行')
assert.match(ident2.content[0].text, /当前身份：zero-dogfood/)

console.log('ok — 联想：注入的形状、一轮只联想一次、换身份重新注入')

// ── 落盘：一轮跑完，服务端收到的那一条 ────────────────
// 这是插件里唯一有分支的逻辑（挑问、挑答、去重、拼落点），所以它必须有条
// 能跑的检查，而不是靠读一遍相信它。
const rec = fakeCtx()
apply(rec, { enabled: true, endpoint, identityName: 'weft' })
const stopping = rec.reg.listeners.find(([e]) => e === 'agent/turn-stopping')[1]
seen.length = 0
const agent = {
  session: {
    id: 's-1',
    deriveMessages: () => [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '记住这件事' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', name: 'mem' }] },
      { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '记下了' }] },
    ],
  },
}
stopping({ agent })
await new Promise((r) => setTimeout(r, 50))
const puts = seen.filter((s) => s.json?.params?.arguments?.cmd?.startsWith('put '))
assert.equal(
  puts.length,
  1,
  `一问一答 = 一次 put、一张表：seen=${JSON.stringify(seen.map((s) => s.json?.params?.arguments))}`,
)

// 一轮就是一次调用：一个 --at，正文是整张 {片名: 正文} 表。
// 分 N 次写会带来 N 次往返和「写了 3 片中的 2 片」这种半成品状态。
const one = puts[0].json.params.arguments
assert.match(
  one.cmd,
  /^put record\/ --branch A\/b@main\.record --at \S+$/,
  one.cmd,
)
assert.deepEqual(one.args, { 'q.md': '记住这件事', 'a.md': '记下了' })
assert.equal(one.vars, undefined, '整表走 args，不该再有 vars')

// 同一轮重复触发只写一次：全文哈希去重，不是前缀。
seen.length = 0
stopping({ agent })
await new Promise((r) => setTimeout(r, 50))
assert.equal(seen.filter((s) => s.json?.params?.arguments?.cmd?.startsWith('put ')).length, 0)

console.log('ok — 落盘：一轮一次 put、共用 --at、去重')

// 没有身份就不写。
//
// 只看 recordScope 非空是不够的：未装载时它回落到顶层，token 也回落，
// 于是 /mem unload 之后这一轮仍然被写进默认那个人。实测（dsh web，
// 2026-12-08）：会话里只敲了 /mem load zero，库里多出来的却是 weft
// 名下的记录。
{
  // 另起一份配置，里面根本没写 identityName——这才是「默认没有身份」的实情。
  // 用 profile 里的 identityName: '' 关不掉：pick() 有意把空串当「没写」，
  // 于是回落到文件里的名字。这正是当初默认成 weft 的机制。
  const anonFile = join(dir, 'anon.toml')
  writeFileSync(anonFile, ['endpoint = "http://hub:1729"', 'token = "toplevel"', 'recordScope = "A/b@main.record"'].join('\n'), 'utf8')
  process.env.ZERO_MEMCP_CONFIG = anonFile
  const anon = fakeCtx()
  apply(anon, { enabled: true })
  const stop = anon.reg.listeners.find(([e]) => e === 'agent/turn-stopping')[1]
  seen.length = 0
  stop({
    agent: {
      session: {
        id: 's-anon',
        deriveMessages: () => [
          { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '没人装载' }] },
          { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '不该落盘' }] },
        ],
      },
    },
  })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(seen.length, 0, `未装载身份时不该写：${JSON.stringify(seen)}`)
  process.env.ZERO_MEMCP_CONFIG = file
  anon.close?.()
}
console.log('ok — 未装载身份时不落盘')

// ── 传输：stdio 与 http 必须给出同一个结果 ─────────────────────────
//
// 验的是「换传输不该改变语义」：同一个 cmd 走两条路，拿到的正文相同。
// stdio 那条用一个假的子进程脚本模拟 zero-memcp daemon stdio——
// 它按行读 JSON-RPC，回一个 tools/call 结果。
{
  // 传输层测试现在住在 zero-memcp-client（那份实现是搬过去的，不是抄的）：
  // 这里只验 dsh 侧仍然能从包里拿到可用的传输。
  const { createTransport } = await import('zero-memcp-client')
  const { mkdtempSync: mk, writeFileSync: wr } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: jn } = await import('node:path')
  const { chmodSync } = await import('node:fs')

  const dir = mk(jn(td(), 'zm-stdio-'))
  const fake = jn(dir, 'fake-memcp.mjs')
  // .mjs 已经是 ESM，但它在 tmpdir 里、没有上级 package.json——
  // 显式放一个，别让子进程因为模块系统猜错而直接退。
  wr(jn(dir, 'package.json'), '{"type":"module"}')
  wr(
    fake,
    `#!/usr/bin/env node
` +
      `import { createInterface } from 'node:readline'\n` +
      `const rl = createInterface({ input: process.stdin })\n` +
      `rl.on('line', (l) => {\n` +
      `  if (!l.trim()) return\n` +
      `  const m = JSON.parse(l)\n` +
      `  if (m.method === 'initialize') {\n` +
      `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n')\n` +
      `    return\n` +
      `  }\n` +
      `  if (m.id === undefined) return\n` +
      `  process.stdout.write(JSON.stringify({\n` +
      `    jsonrpc: '2.0', id: m.id,\n` +
      `    result: { content: [{ type: 'text', text: 'stdio:' + m.params.arguments.cmd }] },\n` +
      `  }) + '\\n')\n` +
      `})\n`,
  )
  chmodSync(fake, 0o755)

  const cfg = {
    transport: 'stdio',
    stdioCommand: process.execPath,
    stdioArgs: [fake],
    endpoint: 'http://127.0.0.1:1',
    token: '',
    identityName: '',
    personas: {},
    tokens: {},
  }
  const t = createTransport(cfg, { authHeaders: () => ({}), debug: () => {} })
  const got = await t.call({ cmd: 'status' }, { timeoutMs: 5000 })
  assert.equal(got, 'stdio:status', `stdio 传输应把正文原样送回，实际 ${JSON.stringify(got)}`)
  t.close()

  // 写错的 transport 要当场报错，不能静默回落到 http：
  // 那会让「配了 stdio」的部署仍去打端口，症状是连不上一个根本没在跑的服务。
  assert.throws(
    () => createTransport({ ...cfg, transport: 'stdioo' }, { authHeaders: () => ({}) }),
    /transport 只能是 stdio 或 http/,
    '写错的 transport 必须报错',
  )
}
console.log('ok — 传输：stdio 子进程、写错的 mode 当场报错')

// 假服务端要活到文件末尾：后面几组也要对它说话。

// ── /mem role：列出可用的，挂错当场报 ─────────────────────────
{
  const cfg = {
    enabled: true, endpoint: 'http://127.0.0.1:1', token: 'x',
    identityName: 'probe', personas: {}, tokens: {}, recallScopes: [],
  }
  // 服务端不可达：名单读不到就是空数组，不猜——于是也不拦任何名字
  // （拦的依据只能是服务端说的事实）。
  const st = await runMemCommand(cfg, { rawInput: 'role', agent: { session: { id: 'r1' } } })
  assert.match(st.text, /未挂载 role/)
  assert.match(st.text, /可用 role：（没有/, st.text)

  const off = await runMemCommand(cfg, { rawInput: 'role off', agent: { session: { id: 'r1' } } })
  assert.match(off.text, /已卸下 role/)
  console.log('ok — /mem role：列可用、挂错当场报')
}

// ── 身份行里的落点：配置没写就要问服务端 ────────────────────────────
// 实测（dsh web，2026-12-17）：身份行写「尚未声明落点（不会自动记录）」，
// 而同一时刻 putRound 用 role 的 --land 写得进去——显示的和实际做的
// 不是同一个判据，模型照着那句话答，人以为记录坏了。
{
  const landSrv = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/identity') {
      res.end(JSON.stringify({ land: 'BlackEggAI/zero@chat:sessions', roles: ['zero-chat'], blocks: [], inject: false }))
      return
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'pong' }] } }))
  })
  await new Promise((r) => landSrv.listen(0, '127.0.0.1', r))
  const ep = `http://127.0.0.1:${landSrv.address().port}`
  const cfg = {
    enabled: true, endpoint: ep, token: 'x', role: 'zero-chat',
    identityName: 'zero-chat', personas: { 'zero-chat': {} }, tokens: {}, recallScopes: [],
  }
  const line = await identityLine(cfg, 'zero-chat')
  assert.match(line, /落点 BlackEggAI\/zero@chat:sessions/, line)
  assert.doesNotMatch(line, /尚未声明落点/, line)

  // 配置里写了落点就听配置的：人明确写下的压过 role 的默认。
  const own = await identityLine({ ...cfg, personas: { 'zero-chat': { recordScope: 'A/b@main:record' } } }, 'zero-chat')
  assert.match(own, /落点 A\/b@main:record/, own)
  landSrv.close()
  console.log('ok — 身份行：落点问服务端，配置写下的优先')
}


// ── 水位：落盘失败的那一轮要能补回来 ────────────────────────────────
// 实测 2026-12-17：宿主 dsh 持着已吊销的旧凭证，两轮问答被 401 拒了，
// 此后没有任何机制会再提起它们——直到人工从会话日志里把原文挖出来补写。
// 水位就是那个「再提起」：失败入队，下一次落盘先补队。
{
  const wmDir = process.env.ZERO_MEMCP_WM_DIR
  const sid = 's-wm'
  const rec2 = fakeCtx()
  apply(rec2, { enabled: true, endpoint, identityName: 'weft' })
  const stop2 = rec2.reg.listeners.find(([e]) => e === 'agent/turn-stopping')[1]
  const mkAgent = (q, a) => ({
    session: {
      id: sid,
      deriveMessages: () => [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: q }] },
        { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: a }] },
      ],
    },
  })

  // ① 服务端拒收 → 这一轮进 pending，水位文件里有它。
  failPuts = true
  seen.length = 0
  await stop2({ agent: mkAgent('会失败的一轮', '这条没能写进去') })
  const wm1 = JSON.parse(readFileSync(join(wmDir, `dsh-${sid}.json`), 'utf8'))
  assert.equal(wm1.pending.length, 1, `失败要入队：${JSON.stringify(wm1)}`)
  assert.equal(wm1.pending[0].a, '这条没能写进去')
  assert.deepEqual(wm1.keys, [], '失败不推进水位')
  assert.match(wm1.pending[0].at, /^\d{4}-\d{2}-\d{2}T/, '补写要用它原本的时刻')
  const failedAt = wm1.pending[0].at

  // ② 服务端恢复 → 下一轮 turn-stopping 先补欠的那条，再写当前这条。
  failPuts = false
  seen.length = 0
  await stop2({ agent: mkAgent('恢复后的新一轮', '这条是新的') })
  const puts2 = seen.filter((s) => s.json?.params?.arguments?.cmd?.startsWith('put '))
  assert.equal(puts2.length, 2, `先补后写共两次 put：${JSON.stringify(puts2.map((p) => p.json.params.arguments.args))}`)
  const bodies = puts2.map((p) => p.json.params.arguments.args['a.md'])
  assert.deepEqual(bodies, ['这条没能写进去', '这条是新的'], '补的是欠的那条，顺序队头优先')
  assert.ok(
    puts2[0].json.params.arguments.cmd.includes(failedAt),
    `补写要用原本的时刻而不是现在：${puts2[0].json.params.arguments.cmd}`,
  )

  // ③ 队列清空，水位记下两条；同样的内容再来一次不重写。
  const wm2 = JSON.parse(readFileSync(join(wmDir, `dsh-${sid}.json`), 'utf8'))
  assert.equal(wm2.pending.length, 0, `补完要出队：${JSON.stringify(wm2)}`)
  assert.equal(wm2.keys.length, 2, `两条都进了水位：${JSON.stringify(wm2)}`)
  seen.length = 0
  await stop2({ agent: mkAgent('恢复后的新一轮', '这条是新的') })
  assert.equal(seen.filter((s) => s.json?.params?.arguments?.cmd?.startsWith('put ')).length, 0, '已写过的不重写')

  // ④ 水位落在盘上：进程重启（内存集合空了）也不重复写。
  const rec3 = fakeCtx()
  apply(rec3, { enabled: true, endpoint, identityName: 'weft' })
  const stop3 = rec3.reg.listeners.find(([e]) => e === 'agent/turn-stopping')[1]
  seen.length = 0
  await stop3({ agent: mkAgent('恢复后的新一轮', '这条是新的') })
  assert.equal(seen.filter((s) => s.json?.params?.arguments?.cmd?.startsWith('put ')).length, 0, '重启后靠盘上的水位去重')
  console.log('ok — 水位：失败入队、下一轮先补、补完出队、重启不重写')
}

// ── 配置的位置：默认走到哪儿都认那两层 ────────────────────── 
// 容器里的 dsh 不该把凭证拄在 cordis.patch.yml 里：它应该跟 pi 一样，
// 认 ~/.zero-memcp.toml，再加上 cwd 向上那个项目的 .zero-memcp.toml。
{
  const { writeFileSync: wf, mkdirSync: mk } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'dsh-zero-memcp-cfg-'))
  const sub = join(root, 'a', 'b')
  mk(sub, { recursive: true })
  // home 层：用一个假的 HOME，不碰这台机器真实配置。
  wf(join(root, '.zero-memcp-home.toml'), 'endpoint = "http://home:1729"\nidentityName = "homeid"\n', 'utf8')
  wf(join(root, 'a', '.zero-memcp.toml'), 'endpoint = "http://proj:1729"\n', 'utf8')
  const envNoHome = { ZERO_MEMCP_CONFIG: join(root, '.zero-memcp-home.toml') }
  const fromEnv = resolveConfig({}, envNoHome, sub)
  assert.equal(fromEnv.endpoint, 'http://home:1729', '显式指定就读它一个')
  // env 不指的时候：home（假 HOME）+ cwd 向上的项目文件，项目那份赢。
  // os.homedir() 在 Windows 看 USERPROFILE、POSIX 看 HOME：两个都换。
  const realHome = process.env.HOME
  const realProfile = process.env.USERPROFILE
  process.env.HOME = root
  process.env.USERPROFILE = root
  try {
    wf(join(root, '.zero-memcp.toml'), 'endpoint = "http://home:1729"\nidentityName = "homeid"\n', 'utf8')
    const walk = resolveConfig({}, {}, sub)
    assert.equal(walk.endpoint, 'http://proj:1729', 'cwd 向上找到的项目文件盖过 home')
    assert.equal(walk.identityName, 'homeid', '项目没写的键从 home 来')
  } finally {
    if (realHome === undefined) delete process.env.HOME
    else process.env.HOME = realHome
    if (realProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = realProfile
  }
  // 写坏了的配置文件不能说「没配」：必须当场报，不然表现是「我配的全没生效」。
  wf(join(root, 'bad.toml'), 'endpoint = [unclosed', 'utf8')
  assert.throws(
    () => resolveConfig({}, { ZERO_MEMCP_CONFIG: join(root, 'bad.toml') }, sub),
    /bad\.toml/,
    '写坏的配置当场报，不静默回落',
  )
  console.log('ok — 配置位置：home + cwd 向上、显式指定只读它一个、写坏了当场报')
}

server.close()
