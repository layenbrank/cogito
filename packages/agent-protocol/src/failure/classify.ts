/**
 * 上游自由文本 → 失败归因。唯一实现。
 *
 * 判定顺序就是「先排除最确定的」：
 * 取消 → 空闲超时 → 连接 → 文件系统错误码 → 授权 → 模型/网关 → 工具。
 *
 * - 超时排在连接前：`ACP session/prompt 超时` 同时含 `acp` 与「超时」，
 *   归成连接中断会把人引到代理 / sidecar 上查（完全错的那一层）。
 * - 文件系统错误码排在授权前：`EACCES: permission denied` 是工具撞到文件权限，
 *   不是审批策略拦下。
 * - 模型排在工具前：provider 报错也常说 `tool calling failed`。
 */
import type { RunFailureCode } from './code'

const CANCELLED_PATTERNS: readonly RegExp[] = [
  /abort/i,
  /cancelled by user/i,
  /用户.*取消/,
  /已停止/
]

const TIMEOUT_PATTERNS: readonly RegExp[] = [/acp\s+\S+\s*(?:超时|timeout|timed out)/i]

const CONNECTION_PATTERNS: readonly RegExp[] = [
  /active session disposed/i,
  /connection (?:closed|lost|reset)/i,
  /socket hang ?up/i,
  /econn(refused|reset)|epipe/i,
  /failed to fetch|network ?error|net::err/i,
  /acp .*(?:closed|disconnected|超时)/i,
  /goose (?:acp 已退出|未就绪)/,
  /websocket/i
]

const OS_ERROR_PATTERNS: readonly RegExp[] = [
  /\beacces\b/i,
  /\beperm\b/i,
  /\benoent\b/i,
  /\benotdir\b/i,
  /\beisdir\b/i
]

const PERMISSION_PATTERNS: readonly RegExp[] = [
  /permission/i,
  /never_allow/i,
  /not allowed/i,
  /denied/i,
  /拒绝/,
  /未授权/,
  /授权策略/
]

const PROVIDER_PATTERNS: readonly RegExp[] = [
  /provider/i,
  /model/i,
  /gateway/i,
  /api[ _-]?key/i,
  /rate.?limit/i,
  /quota/i,
  /overloaded/i,
  /context (?:window|length|token)/i,
  /max[ _-]?tokens/i,
  /\b(?:401|403|429|5\d\d)\b/
]

const TOOL_PATTERNS: readonly RegExp[] = [
  /tool/i,
  /工具/,
  /invalid (?:argument|params?)/i,
  /参数(?:不合法|错误)/
]

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some(function (pattern) {
    return pattern.test(text)
  })
}

function classifyUpstreamText(message: string | undefined | null): RunFailureCode {
  const text = (message ?? '').trim()
  if (!text) return 'unknown'
  if (matchesAny(CANCELLED_PATTERNS, text)) return 'cancelled'
  if (matchesAny(TIMEOUT_PATTERNS, text)) return 'timeout'
  if (matchesAny(CONNECTION_PATTERNS, text)) return 'connection'
  if (matchesAny(OS_ERROR_PATTERNS, text)) return 'tool'
  if (matchesAny(PERMISSION_PATTERNS, text)) return 'permission'
  if (matchesAny(PROVIDER_PATTERNS, text)) return 'provider'
  if (matchesAny(TOOL_PATTERNS, text)) return 'tool'
  return 'unknown'
}

export { classifyUpstreamText }
