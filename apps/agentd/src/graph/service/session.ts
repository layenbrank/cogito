/**
 * goose 会话的复用条件：MCP / cwd 指纹、失效判定、以及 `session/new`。
 *
 * 先复用、stale 才重开、重开只一次，这三步顺序在 `compileGooseGraph`。
 * 这里只放「怎么判断、怎么开一个新会话」。
 */

import { AcpTimeoutError } from '@/goose/client'

import type { GooseSessionReuse, OpenedGooseSession, OpenGooseSessionInput } from '@/graph/schema'

/**
 * MCP 配置指纹：`name` + `command` + `args` + 排序后的 `env`。
 *
 * 只取会影响「子进程怎么被拉起」的字段。`COGITO_BRIDGE_URL` 每次 app 重启都变，
 * 所以这个指纹天然能反映「旧会话挂的 MCP 已经连不上了」。
 */
function fingerprintMcpServers(servers: readonly unknown[]): string {
  if (servers.length === 0) return ''
  const rows = servers.map(function (server) {
    const item = (server ?? {}) as {
      name?: unknown
      command?: unknown
      args?: unknown
      env?: unknown
    }
    const env = Array.isArray(item.env) ? item.env : []
    const pairs = env
      .map(function (entry) {
        const pair = (entry ?? {}) as { name?: unknown; value?: unknown }
        return `${String(pair.name ?? '')}=${String(pair.value ?? '')}`
      })
      .sort()
    return [
      String(item.name ?? ''),
      String(item.command ?? ''),
      JSON.stringify(item.args ?? []),
      pairs.join('&')
    ].join('|')
  })
  return rows.sort().join('\n')
}

/**
 * 会话复用指纹：MCP 配置 + cwd。
 *
 * 只看 MCP 不够：用户把会话切到另一个工作区后，复用的旧 session 仍以旧 cwd 为根，
 * 工具会在旧目录读写（看起来像「模型写错地方」）。cwd 变了就重开会话。
 */
function fingerprintSession(cwd: string, servers: readonly unknown[]): string {
  return `cwd:${cwd}\n${fingerprintMcpServers(servers)}`
}

/**
 * 已有 session 且指纹没变，才能复用。
 *
 * 空 sessionId 是首轮；指纹不同说明桥端口或 cwd 已经换了，复用旧会话不会重挂 MCP。
 */
function canReuseGooseSession(input: GooseSessionReuse): boolean {
  return Boolean(input.sessionId) && input.storedFingerprint === input.nextFingerprint
}

/**
 * 判断错误是不是「会话不再可用」（goose 重启 / session 失效）。
 *
 * - `-32602`：goose 对「同一 session 已有活跃轮」与「cwd 不存在」都回同一句，
 *   但这段判定只在**复用已有会话**的路径上跑：`session/new` 的 -32602 不会到这里，
 *   所以把它归为「重开会话」是安全的（这是唯一一次重试，新会话路径不再判定）。
 * - `AcpTimeoutError.sessionDead`：空闲超时后发了 cancel、宽限期内仍没回包 —— 会话还卡着。
 */
function isStaleSession(error: unknown): boolean {
  if (error instanceof AcpTimeoutError && error.sessionDead) return true
  const message = error instanceof Error ? error.message : String(error)
  // -32602 的原文里没有 "session" 字样（`ACP -32602: Invalid params`），单独判定
  if (/-32602/.test(message)) return true
  return /session/i.test(message) && /(not found|unknown|closed|不存在|失效|-32002)/i.test(message)
}

/**
 * 开一个新的 goose 会话（首轮，或复用失败后的那一次重开）。
 *
 * 指纹按这次的 cwd / MCP 计算，调用方把它写回图 state，下一轮才能判断能不能复用。
 */
async function openGooseSession(input: OpenGooseSessionInput): Promise<OpenedGooseSession> {
  const session = await input.client.newSession({
    cwd: input.cwd,
    mcpServers: input.mcpServers
  })
  return {
    sessionId: session.sessionId,
    mcpFingerprint: fingerprintSession(input.cwd, input.mcpServers)
  }
}

export {
  canReuseGooseSession,
  fingerprintMcpServers,
  fingerprintSession,
  isStaleSession,
  openGooseSession
}
