import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { ApiError } from '@/domain/errors'

import { parseBody, toReadIssueFields } from '@/http/parse'

const BODY = z.strictObject({
  name: z.string().min(1),
  nested: z.strictObject({ count: z.number().int().positive() }).optional()
})

describe('agentd/http/parse', function () {
  it('合法输入原样返回', function () {
    expect(parseBody(BODY, { name: 'a' })).toEqual({ name: 'a' })
  })

  it('不合法时抛 input_invalid，并列出字段路径', function () {
    try {
      parseBody(BODY, { name: '', nested: { count: -1 } })
      throw new Error('应当抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError)
      const api = error as ApiError
      expect(api.code).toBe('input_invalid')
      expect(api.status).toBe(400)
      expect(api.details?.fields).toEqual(['name', 'nested.count'])
    }
  })

  it('错误里不回显用户输入值（避免把 prompt 抄进日志/UI）', function () {
    try {
      parseBody(BODY, { name: 'sk-very-secret-token' , extra: true })
      throw new Error('应当抛错')
    } catch (error) {
      expect((error as ApiError).message).not.toContain('sk-very-secret-token')
    }
  })

  it('字段路径去重，根级错误标为 (root)', function () {
    const fields = toReadIssueFields([
      { path: ['spec', 'objective'] },
      { path: ['spec', 'objective'] },
      { path: [] }
    ])
    expect(fields).toEqual(['spec.objective', '(root)'])
  })
})
