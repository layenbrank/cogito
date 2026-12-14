/**
 * IPC 错误的统一读取：同时吃旧形状（字符串）与新形状（`AppError` 对象）。
 *
 * Rust 命令层正在从 `Result<T, String>` 分批迁到 `AppResult<T>`（`{code,message,details}`），
 * 迁移期间两侧都会出现。这里的双分支保证：无论后端给的是哪种，调用方都拿到
 * 同一份 `{ code, message }`，不需要在每个 catch 里各写一遍。
 */
import type { FailureCode } from '@cogito/agent-protocol/failure'

interface AppFailure {
  code: FailureCode
  message: string
  details?: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 已知的 wire 名字；认不出就当 `unknown`（不猜层级） */
const WIRE_CODES = new Set<string>([
  'cancelled',
  'timeout',
  'connection',
  'permission',
  'provider',
  'tool',
  'validation',
  'not_found',
  'conflict',
  'internal',
  'unknown'
])

function toFailureCode(value: unknown): FailureCode {
  return typeof value === 'string' && WIRE_CODES.has(value) ? (value as FailureCode) : 'unknown'
}

function toReadFailure(error: unknown): AppFailure {
  if (isRecord(error)) {
    const message =
      typeof error.message === 'string' && error.message.trim()
        ? error.message
        : typeof error.code === 'string'
          ? error.code
          : '操作失败'
    const details = isRecord(error.details) ? error.details : undefined
    return {
      code: toFailureCode(error.code),
      message,
      ...(details ? { details } : {})
    }
  }
  if (typeof error === 'string' && error.trim()) {
    return { code: 'unknown', message: error.trim() }
  }
  if (error instanceof Error && error.message.trim()) {
    return { code: 'unknown', message: error.message.trim() }
  }
  return { code: 'unknown', message: '操作失败' }
}

export { toReadFailure }
export type { AppFailure }
