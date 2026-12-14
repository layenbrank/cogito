/**
 * 可观测性：计数器只增不减、日志一行一条 JSON。
 *
 * 这里只断言「形状」而不去盯具体数字：数字的价值在于跑起来之后能对上，
 * 而形状错了会让诊断的人（和 grep 的脚本）直接失效。
 */

import { describe, expect, it, vi } from 'vitest'

import { logger } from '@/infrastructure/observability/logger'
import { METRIC_NAMES, Metrics, Observability } from '@/infrastructure/observability/observability'

describe('计数器', function () {
  it('所有指标初始为 0 且名字已登记', function () {
    const metrics = new Metrics()
    const snapshot = metrics.snapshot()
    expect(Object.keys(snapshot.counters).sort()).toEqual([...METRIC_NAMES].sort())
    for (const name of METRIC_NAMES) {
      expect(snapshot.counters[name]).toBe(0)
    }
  })

  it('inc 支持累加与步长；snapshot 记录最后一次观测时间', function () {
    const metrics = new Metrics()
    metrics.inc('runs.started')
    metrics.inc('runs.started')
    metrics.inc('events.cursor.replays', 3)
    const snapshot = metrics.snapshot()
    expect(snapshot.counters['runs.started']).toBe(2)
    expect(snapshot.counters['events.cursor.replays']).toBe(3)
    expect(typeof snapshot.lastAt['runs.started']).toBe('number')
    // 没被 inc 过的指标不该有 lastAt，否则「最后一次是多久前」会误导
    expect(snapshot.lastAt['runs.failed']).toBeUndefined()
  })

  it('snapshot 是拷贝：之后 inc 不会改已取出的对象', function () {
    const metrics = new Metrics()
    const before = metrics.snapshot()
    metrics.inc('runs.started')
    expect(before.counters['runs.started']).toBe(0)
    expect(metrics.snapshot().counters['runs.started']).toBe(1)
  })
})

describe('结构化日志', function () {
  it('经 pino 仍是一行 AGENTD_EVENT JSON，event / at 与业务字段平铺', function () {
    const previous = logger.level
    logger.level = 'info'
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(function () {})
    const lines: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(function (chunk) {
      lines.push(String(chunk))
      return true
    })
    try {
      const observability = new Observability()
      observability.event('run.settled', {
        threadID: 't1',
        runID: 'r1',
        status: 'success',
        durationMs: 42
      })
      // 不再走 console.log，避免和 pino 各打一行
      expect(consoleSpy).not.toHaveBeenCalled()
      const events = lines.filter(function (line) {
        return line.startsWith('AGENTD_EVENT ')
      })
      expect(events).toHaveLength(1)
      const line = events[0]
      expect(line.endsWith('\n')).toBe(true)
      const body = line.slice('AGENTD_EVENT '.length).trim()
      expect(body.includes('\n')).toBe(false)
      const payload = JSON.parse(body) as Record<string, unknown>
      expect(payload.event).toBe('run.settled')
      expect(typeof payload.at).toBe('string')
      expect(payload.level).toBe('info')
      // 字段必须平铺（不做嵌套），这样 jq / Select-String 都直接可用
      expect(payload.threadID).toBe('t1')
      expect(payload.runID).toBe('r1')
      expect(payload.durationMs).toBe(42)
      expect(payload).not.toHaveProperty('fields')
    } finally {
      consoleSpy.mockRestore()
      stdoutSpy.mockRestore()
      logger.level = previous
    }
  })
})
