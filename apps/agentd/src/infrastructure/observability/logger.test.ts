import { describe, expect, it, vi } from 'vitest'

import { childLogger, logger, toReadLogLevel } from '@/infrastructure/observability/logger'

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

  it('stdout 仍是单行 AGENTD_EVENT JSON，bindings 平铺在顶层', function () {
    const previous = logger.level
    logger.level = 'info'
    const lines: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(function (chunk) {
      lines.push(String(chunk))
      return true
    })
    try {
      childLogger({ threadID: 't1', runID: 'r1' }).info({
        event: 'run.settled',
        at: '2026-01-01T00:00:00.000Z',
        status: 'success'
      })
      const events = lines.filter(function (line) {
        return line.startsWith('AGENTD_EVENT ')
      })
      expect(events).toHaveLength(1)
      expect(events[0].endsWith('\n')).toBe(true)
      const body = events[0].slice('AGENTD_EVENT '.length).trim()
      expect(body.includes('\n')).toBe(false)
      const payload = JSON.parse(body) as Record<string, unknown>
      expect(payload.level).toBe('info')
      expect(payload.service).toBe('cogito-agentd')
      expect(payload.event).toBe('run.settled')
      expect(payload.at).toBe('2026-01-01T00:00:00.000Z')
      expect(payload.threadID).toBe('t1')
      expect(payload.runID).toBe('r1')
      expect(payload.status).toBe('success')
      expect(payload).not.toHaveProperty('fields')
    } finally {
      stdoutSpy.mockRestore()
      logger.level = previous
    }
  })
})
