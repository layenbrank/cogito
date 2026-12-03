import { describe, expect, it } from 'vitest'

import { toReadLogLevel } from './logger'

describe('agentd/infrastructure/observability/logger', function () {
  it('识别白名单等级（大小写不敏感、允许首尾空白）', function () {
    expect(toReadLogLevel('debug')).toBe('debug')
    expect(toReadLogLevel('  WARN ')).toBe('warn')
    expect(toReadLogLevel('silent')).toBe('silent')
  })

  it('非法 / 缺失 / 非字符串一律回退 info', function () {
    expect(toReadLogLevel(undefined)).toBe('info')
    expect(toReadLogLevel('')).toBe('info')
    expect(toReadLogLevel('verbose')).toBe('info')
    expect(toReadLogLevel(42)).toBe('info')
  })
})
