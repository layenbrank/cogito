import { describe, expect, it } from 'vitest'

import { toReadFailure } from './to-read-failure'

describe('toReadFailure', function () {
  it('新形状：结构化错误取值并保留 details', function () {
    const failure = toReadFailure({
      code: 'validation',
      message: '缺少 path 参数',
      details: { field: 'path' }
    })
    expect(failure).toEqual({
      code: 'validation',
      message: '缺少 path 参数',
      details: { field: 'path' }
    })
  })

  it('旧形状：字符串错误归 unknown', function () {
    expect(toReadFailure('agentd 未就绪')).toEqual({ code: 'unknown', message: 'agentd 未就绪' })
  })

  it('Error 实例同样可读', function () {
    expect(toReadFailure(new Error('boom')).message).toBe('boom')
  })

  it('未知 code 不瞎猜', function () {
    expect(toReadFailure({ code: 'weird', message: 'x' }).code).toBe('unknown')
  })

  it('空值给一句能看的默认文案', function () {
    expect(toReadFailure(undefined)).toEqual({ code: 'unknown', message: '操作失败' })
    expect(toReadFailure({}).message).toBe('操作失败')
  })
})
