import { describe, expect, it } from 'vitest'

import {
  ApiError,
  ERROR_CODES,
  STATUS_BY_CODE,
  isApiError,
  toApiError
} from '@/domain/errors'

describe('agentd/domain/errors', function () {
  it('每个错误码都有状态映射（新增 code 不会漏）', function () {
    for (const code of ERROR_CODES) {
      expect(STATUS_BY_CODE[code], `缺少映射：${code}`).toBeTypeOf('number')
    }
  })

  it('关键状态码符合契约', function () {
    expect(STATUS_BY_CODE.thread_not_found).toBe(404)
    expect(STATUS_BY_CODE.writer_lease_held).toBe(409)
    expect(STATUS_BY_CODE.validation_failed).toBe(400)
    expect(STATUS_BY_CODE.goose_unavailable).toBe(503)
    expect(STATUS_BY_CODE.internal).toBe(500)
  })

  it('ApiError 自带 code 与 status，details 可选', function () {
    const error = new ApiError('goal_invalid', '目标请求不合法')
    expect(error.code).toBe('goal_invalid')
    expect(error.status).toBe(400)
    expect(error.details).toBeUndefined()

    const withDetails = new ApiError('input_invalid', '请求体不合法', { fields: ['spec'] })
    expect(withDetails.details).toEqual({ fields: ['spec'] })
  })

  it('未知异常归 internal，且不把内部消息外传', function () {
    const internal = toApiError(new Error('SQLITE_BUSY: /Users/me/secret.db'))
    expect(internal.code).toBe('internal')
    expect(internal.status).toBe(500)
    expect(internal.message).not.toContain('secret.db')
    expect(toApiError('奇怪的值').code).toBe('internal')
  })

  it('已是 ApiError 时原样返回（不降级成 internal）', function () {
    const original = new ApiError('run_mismatch', '这一轮已经不是当前轮')
    expect(toApiError(original)).toBe(original)
    expect(isApiError(original)).toBe(true)
    expect(isApiError(new Error('x'))).toBe(false)
  })
})
