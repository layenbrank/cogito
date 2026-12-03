/**
 * HTTP 错误序列化：把任意异常折成**唯一信封**。
 *
 * ```
 * { "error": { "code": "thread_not_found", "message": "这个会话没在这里登记…", "details": {...} } }
 * ```
 *
 * 为什么单独一个文件：信封形状只该有一个实现。旧实现里 9 种形状散在 40 条路由上，
 * 客户端只能按文案猜；改成 `code` 驱动后，新增路由不可能再漏掉信封。
 */

import type { Response } from 'express'

import { ApiError, toApiError } from '../domain/errors'
import type { ErrorCode } from '../domain/errors'

interface ErrorEnvelope {
  error: {
    code: ErrorCode
    message: string
    details?: Record<string, unknown>
  }
}

interface ErrorResponse {
  /** HTTP 状态码：由 `ApiError` 决定，路由不再自己挑 */
  status: number
  body: ErrorEnvelope
}

/** 任意异常 → 可发送的 (status, body)；调用方负责先留痕再发送 */
function toErrorResponse(error: unknown): ErrorResponse {
  const apiError = error instanceof ApiError ? error : toApiError(error)
  const body: ErrorEnvelope = {
    error: {
      code: apiError.code,
      message: apiError.message
    }
  }
  if (apiError.details) body.error.details = apiError.details
  return { status: apiError.status, body }
}

/**
 * 显式回包：路由层唯一允许的错误写法。
 *
 * 用它的理由：状态码由 `STATUS_BY_CODE` 决定，路由不再自己挑 400 / 404 / 409；
 * 信封与兜底中间件（`errorHandler`）是同一个 `toErrorResponse`，
 * 客户端不可能收到两种形状。
 */
function sendError(
  res: Response,
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>
): void {
  const { status, body } = toErrorResponse(
    details ? new ApiError(code, message, details) : new ApiError(code, message)
  )
  res.status(status).json(body)
}

/** 校验失败的便捷构造：把 zod 的 issue 列表塞进 details（不含用户输入原文） */
function validationError(message: string, fields?: readonly string[]): ApiError {
  const details = fields && fields.length > 0 ? { fields: [...fields] } : undefined
  return new ApiError('validation_failed', message, details)
}

export { sendError, toErrorResponse, validationError }
export type { ErrorEnvelope, ErrorResponse }
