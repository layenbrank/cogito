/**
 * 失败归因词表：桌面端 / 浏览器扩展 / agentd 共用一套。
 *
 * `FailureCode` 是**结构化错误**可用的全集；`RunFailureCode` 是「从一段自由文本
 * 能认出来的子集」—— 文本里认不出 `validation` / `not_found` 这类协议层语义，
 * 硬猜只会把人引到错的那一层。
 */
type FailureCode =
  | 'cancelled'
  | 'timeout'
  | 'connection'
  | 'permission'
  | 'provider'
  | 'tool'
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'internal'
  | 'unknown'

type RunFailureCode =
  | 'cancelled'
  | 'timeout'
  | 'connection'
  | 'permission'
  | 'provider'
  | 'tool'
  | 'unknown'

const RUN_FAILURE_CODES: readonly RunFailureCode[] = [
  'cancelled',
  'timeout',
  'connection',
  'permission',
  'provider',
  'tool',
  'unknown'
]

function isRunFailureCode(value: unknown): value is RunFailureCode {
  return typeof value === 'string' && RUN_FAILURE_CODES.includes(value as RunFailureCode)
}

export { RUN_FAILURE_CODES, isRunFailureCode }
export type { FailureCode, RunFailureCode }
