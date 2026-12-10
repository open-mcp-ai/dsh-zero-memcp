// 传输层：一个 profile 用 HTTP 还是 stdio 都行，上层只调 call()。
//
// # 为什么两种都要
//
// stdio 是 dsh / pi 这类宿主拉插件的默认形状：它 spawn 一个子进程，用管道
// 说话。不占端口、不需要宿主自己管凭证、headless 也能用，而「服务在不在」
// 由子进程自己保证（zero-memcp daemon stdio 会先确保实例在跑）。
//
// http 不能删：服务在另一台机器上时没有子进程可拉，那种部署只有 URL。
//
// 两条路之后的语义完全一样——同一个 MCP 端点、同一个 tools/call 形状。
// 差别只在「消息怎么到那儿」。所以这里只做转发，不碰 cmd / vars / args。

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const MEM_TOOL = 'mem'

/** HTTP：一行 fetch，服务端已有一个 stdin/stdout 桥可用时用不着它。 */
function httpTransport(cfg, deps) {
  const fetchImpl = deps.fetch ?? globalThis.fetch
  return {
    kind: 'http',
    async call(rpcArgs, { timeoutMs }) {
      const res = await fetchImpl(`${cfg.endpoint}/mcp`, {
        method: 'POST',
        headers: {
          ...deps.authHeaders(),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name: MEM_TOOL, arguments: rpcArgs },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      return parseHTTP(res, cfg)
    },
    close() {},
  }
}

/** HTTP 响应的解释只写一次：两种模式最终拿到的是同一个 JSON-RPC 响应体。 */
async function parseHTTP(res, cfg) {
  if (!res.ok) {
    // 401/403 是凭证问题，与其它 HTTP 错误不是一类：前者要换票，后者可能是网络。
    if (res.status === 401 || res.status === 403) {
      const who = cfg.identityName ? `：${cfg.identityName}` : ''
      throw new Error(`凭证被拒（HTTP ${res.status}）${who} —— 检查 token 是否有效`)
    }
    throw new Error(`${MEM_TOOL} ${res.status}`)
  }
  return unwrapRPC(await res.json())
}

/**
 * 取正文。error 与 isError 分两种：前者是协议层失败（动词不存在、参数错），
 * 后者是动词自己报告失败。两者对调用方都是「这一问没答上」，
 * 所以都抛——把它们混进正文会让模型把错误信息当记忆内容读。
 */
function unwrapRPC(body) {
  if (body.error) throw new Error(body.error.message || `${MEM_TOOL} failed`)
  if (body.result?.isError) {
    const c = body.result?.content
    throw new Error(Array.isArray(c) && c[0]?.text ? c[0].text : `${MEM_TOOL} failed`)
  }
  const c = body.result?.content
  return Array.isArray(c) && c[0]?.text ? c[0].text : ''
}

/**
 * stdio：spawn 一个 `zero-memcp daemon stdio`，用换行分隔的 JSON-RPC 说话。
 *
 * 它自己会先确保服务实例在跑再把管道桥过去，所以这边不需要探活、不需要
 * 知道端口、也不需要 token（子进程与宿主同一用户，凭证走环境变量）。
 *
 * 一次只有一条在飞：MCP 的 stdio 客户端本来就这么用，而并发会让响应乱序，
 * 乱序的 JSON-RPC 流没法和请求对上。
 */
function stdioTransport(cfg, deps) {
  const command = cfg.stdioCommand || 'zero-memcp'
  // stdioArgs 是「完整参数」，这里不偷偷补 `daemon stdio`。
  //
  // 无条件拼上那两个词的后果：任何想用别的命令（自构建的二进制、
  // 包装脚本、测试里的假服务）都得先想办法排除它们——而测试里的
  // `node fake.mjs` 会把 `daemon` 当成脚本路径，直接 MODULE_NOT_FOUND。
  //
  // 缺省值仍是最常用的那个，写在这里一次。
  const args = cfg.stdioArgs?.length ? cfg.stdioArgs : ['daemon', 'stdio']
  let child = null
  let pending = null
  let seq = 0
  let ready = null

  const start = () => {
    const ch = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(cfg.token ? { ZERO_MEMCP_TOKEN: cfg.token } : {}) },
    })
    ch.on('error', (err) => {
      if (pending) {
        pending.reject(new Error(`stdio 子进程失败：${err.message}`))
        pending = null
      }
    })
    ch.on('exit', (code) => {
      if (pending) {
        pending.reject(new Error(`stdio 子进程退出（code ${code}）`))
        pending = null
      }
      child = null
      ready = null
    })
    const rl = createInterface({ input: ch.stdout })
    rl.on('line', (line) => {
      const text = line.trim()
      if (!text) return
      let msg
      try {
        msg = JSON.parse(text)
      } catch {
        return
      }
      if (!pending || msg.id !== pending.id) return
      const p = pending
      pending = null
      try {
        p.resolve(unwrapRPC(msg))
      } catch (err) {
        p.reject(err)
      }
    })
    // 子进程的 stderr 只在调试时看：正常运行时它是空的。
    ch.stderr.on('data', (buf) => {
      if (deps.debug) deps.debug('stdio_stderr', { text: String(buf).trim() })
    })
    return ch
  }

  const send = (payload) =>
    new Promise((resolve, reject) => {
      if (!child) child = start()
      pending = { id: payload.id, resolve, reject }
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    })

  // initialize 一次，之后复用同一个子进程。
  const handshake = () => {
    if (ready) return ready
    ready = send({
      jsonrpc: '2.0',
      id: ++seq,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'dsh-zero-memcp', version: '1' },
      },
    }).then((text) => {
      // 通知式收尾：服务端对没有 id 的消息回 202 且无正文，
      // 这里不等响应，否则握手会卡在一条永远不来的回复上。
      try {
        child?.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
        )
      } catch {}
      return text
    })
    ready.catch(() => {
      ready = null
    })
    return ready
  }

  return {
    kind: 'stdio',
    async call(rpcArgs, { timeoutMs }) {
      await handshake()
      const id = ++seq
      const timer = setTimeout(() => {
        if (pending?.id === id) {
          pending.reject(new Error(`${MEM_TOOL} stdio 超时（${timeoutMs}ms）`))
          pending = null
        }
      }, timeoutMs)
      try {
        return await send({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: MEM_TOOL, arguments: rpcArgs },
        })
      } finally {
        clearTimeout(timer)
      }
    },
    close() {
      try {
        child?.stdin.end()
      } catch {}
      child = null
      ready = null
    },
  }
}

/**
 * 造一个传输。mode 缺省走 http——那是既有部署的形状，换默认值会让
 * 已经在跑的 profile 突然起子进程。
 */
export function createTransport(cfg, deps) {
  const mode = cfg.transport || 'http'
  if (mode === 'stdio') return stdioTransport(cfg, deps)
  if (mode !== 'http') {
    // 写错了要当场说，别静默回落到 http：那会让「配了 stdio」的部署
    // 仍去打端口，症状是连不上一个根本没在跑的服务。
    throw new Error(`transport 只能是 stdio 或 http，实际 ${JSON.stringify(mode)}`)
  }
  return httpTransport(cfg, deps)
}