import { beforeEach, describe, expect, it } from 'vitest'

import type { AgentdMetricsPayload } from '@cogito/agent-runtime/agentd/runs'

import {
  clearRunMetrics,
  findCacheHitRate,
  forgetRunMetrics,
  readRunMetrics,
  recordRunMetrics
} from './run-metrics'

function payload(overrides: Partial<AgentdMetricsPayload> = {}): AgentdMetricsPayload {
  return {
    systemTextBytes: 100,
    systemTextHash: 'hash-a',
    promptBytes: 10,
    replyBytes: 20,
    toolCalls: 1,
    toolResultBytes: 200,
    turnMs: 1000,
    usage: {
      requests: 1,
      inputTokens: 1000,
      outputTokens: 100,
      totalTokens: 1100,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      compactionRequests: 0,
      cost: null
    },
    ...overrides
  }
}

beforeEach(function () {
  clearRunMetrics()
})

describe('run-metrics', function () {
  it('按线程记录最近一轮；空 id 不写', function () {
    recordRunMetrics('th-1', payload())
    expect(readRunMetrics('th-1')?.payload.systemTextHash).toBe('hash-a')
    recordRunMetrics('   ', payload())
    expect(readRunMetrics('')).toBeNull()
  })

  it('同内容重放不重复写入（避免事件补发把 at 刷新成新的一轮）', function () {
    recordRunMetrics('th-2', payload())
    const first = readRunMetrics('th-2')
    recordRunMetrics('th-2', payload())
    expect(readRunMetrics('th-2')).toBe(first)
  })

  it('forget 清掉单线程', function () {
    recordRunMetrics('th-3', payload())
    forgetRunMetrics('th-3')
    expect(readRunMetrics('th-3')).toBeNull()
  })

  it('缓存命中率：没有输入或未上报时返回 null，而不是 0%', function () {
    expect(findCacheHitRate(null)).toBeNull()
    expect(findCacheHitRate(payload().usage)).toBeCloseTo(0.8)
    expect(
      findCacheHitRate({
        requests: 1,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        compactionRequests: 0,
        cost: null
      })
    ).toBeNull()
  })
})
