/**
 * 兜底错误中间件：错误体形状、5xx 才打 error、已发头时只收尾。
 */
import type { NextFunction, Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/domain/errors'
import { errorHandler } from '@/http/middleware/error-handler'

function toLogger() {
  return { error: vi.fn(), warn: vi.fn() }
}

function toRes(headersSent = false) {
  const res = {
    headersSent,
    statusCode: 0,
    payload: undefined as unknown,
    ended: false,
    status(code: number) {
      res.statusCode = code
      return res
    },
    json(body: unknown) {
      res.payload = body
      return res
    },
    end() {
      res.ended = true
      return res
    }
  }
  return res
}

const req = { method: 'POST', originalUrl: '/threads/t1/runs' } as Request
const next = vi.fn() as unknown as NextFunction

describe('errorHandler', function () {
  it('ApiError → 对应状态码与 envelope', function () {
    const logger = toLogger()
    const res = toRes()

    errorHandler(logger as never)(
      new ApiError('run_mismatch', '这一轮已经被取消'),
      req,
      res as unknown as Response,
      next
    )

    expect(res.statusCode).toBe(409)
    expect(res.payload).toEqual({
      error: { code: 'run_mismatch', message: '这一轮已经被取消' }
    })
    // 4xx 是调用方的错：不该刷 error 日志
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('未知异常 → 500 且不泄露内部消息', function () {
    const logger = toLogger()
    const res = toRes()

    errorHandler(logger as never)(
      new Error('SQLITE_CORRUPT: d:/secret/agentd.db'),
      req,
      res as unknown as Response,
      next
    )

    expect(res.statusCode).toBe(500)
    const body = res.payload as { error: { code: string; message: string } }
    expect(body.error.code).toBe('internal')
    expect(body.error.message).not.toContain('SQLITE_CORRUPT')
    // 但服务端必须留痕
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('响应头已发出（SSE 已开始推）时只收尾，不再写状态码', function () {
    const logger = toLogger()
    const res = toRes(true)

    errorHandler(logger as never)(
      new ApiError('internal', '流中途失败'),
      req,
      res as unknown as Response,
      next
    )

    expect(res.statusCode).toBe(0)
    expect(res.ended).toBe(true)
  })
})
