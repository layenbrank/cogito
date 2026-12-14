/**
 * 轮次编排的收尾语义。
 *
 * 这些规则以前只被 HTTP 级测试间接覆盖（要起服务、连 SSE），现在直接测：
 * - 被抢占的旧轮不能释放新轮的租约、也不能结掉新轮的票据；
 * - 取消算「error + cancelled」，不入 failed 计数；
 * - 图的异常要透出 message，交给上层翻成状态事件。
 */
import { describe, expect, it, vi } from 'vitest'

import type { EventHub } from '@/application/events/hub'
import type { Metrics } from '@/infrastructure/observability/observability'
import { RunRegistry } from '@/application/runs/run-registry'
import { RunService } from '@/application/runs/run-service'

function toGraph(chunks: unknown[], failure?: Error) {
  return {
    async stream(): Promise<AsyncIterable<unknown>> {
      return (async function* () {
        for (const chunk of chunks) yield chunk
        if (failure) throw failure
      })()
    }
  }
}

function toDeps(overrides: { graph?: ReturnType<typeof toGraph> } = {}) {
  const registry = new RunRegistry()
  const emit = vi.fn()
  const inc = vi.fn()
  const touchThread = vi.fn()
  const cancelOpenGates = vi.fn()
  const service = new RunService({
    graph: overrides.graph ?? toGraph([[['values', { ok: true }]]]),
    graphName: 'agent',
    registry,
    events: { emit } as unknown as EventHub,
    metrics: { inc } as unknown as Metrics,
    touchThread,
    cancelOpenGates
  })
  return { registry, service, emit, inc, touchThread, cancelOpenGates }
}

function toLease(registry: RunRegistry, runID = 'run1') {
  const claimed = registry.claim({
    threadID: 't1',
    runID,
    revision: 1,
    controller: new AbortController()
  })
  if (!claimed.ok) throw new Error('claim 应当成功')
  return claimed.lease
}

describe('new RunService.execute', function () {
  it('成功：状态事件 running → settled，租约释放，票据结案', async function () {
    const { registry, service, emit, inc, touchThread, cancelOpenGates } = toDeps()
    const lease = toLease(registry)

    const outcome = await service.execute(lease, { input: {} })

    expect(outcome).toEqual({ runID: 'run1', status: 'success' })
    expect(registry.find('t1')).toBeNull()
    expect(touchThread).toHaveBeenCalledWith('t1')
    expect(cancelOpenGates).toHaveBeenCalledWith('t1')
    expect(inc).toHaveBeenCalledWith('runs.started')
    expect(inc).toHaveBeenCalledWith('runs.settled')

    const phases = emit.mock.calls.map(function (call) {
      return (call[2] as { phase: string }).phase
    })
    expect(phases).toEqual(['running', 'settled'])
  })

  it('被抢占的旧轮：不释放新租约、也不结掉新轮的票据', async function () {
    const { registry, service, cancelOpenGates } = toDeps()
    const oldLease = toLease(registry, 'run1')
    // 新轮接管同一条线程
    const replaced = registry.claim({
      threadID: 't1',
      runID: 'run2',
      revision: 2,
      controller: new AbortController(),
      takeover: true
    })
    expect(replaced.ok).toBe(true)

    await service.execute(oldLease, { input: {} })

    // 新轮的登记必须还在
    expect(registry.find('t1')?.runID).toBe('run2')
    expect(cancelOpenGates).not.toHaveBeenCalled()
  })

  it('取消：算 error + cancelled，不计入 failed', async function () {
    // 图永不产出：只有 abort 能让这一轮结束（真取消就是这个形状）
    const hanging = {
      async stream(): Promise<AsyncIterable<unknown>> {
        return {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<unknown>> {
                return new Promise<IteratorResult<unknown>>(function () {})
              }
            }
          }
        }
      }
    }
    const { registry, service, inc } = toDeps({ graph: hanging })
    const lease = toLease(registry)

    const pending = service.execute(lease, { input: {} })
    // 等 `Promise.race` 的 abort 监听注册好（它在 `stream()` resolve 之后才挂）
    await new Promise(function (resolve) {
      setTimeout(resolve, 0)
    })
    lease.controller.abort()

    const outcome = await pending

    expect(outcome.status).toBe('error')
    expect(inc).toHaveBeenCalledWith('runs.cancelled')
    expect(inc).not.toHaveBeenCalledWith('runs.failed')
  })

  it('图抛错：message 透出，计入 failed', async function () {
    const { registry, service, inc } = toDeps({
      graph: toGraph([], new Error('provider 503'))
    })
    const lease = toLease(registry)

    const outcome = await service.execute(lease, { input: {} })

    expect(outcome).toEqual({ runID: 'run1', status: 'error', message: 'provider 503' })
    expect(inc).toHaveBeenCalledWith('runs.failed')
  })

  it('图快照逐块交给 onChunk（流式端点用）', async function () {
    const { registry, service } = toDeps({
      graph: toGraph([
        ['values', { a: 1 }],
        ['updates', { b: 2 }]
      ])
    })
    const lease = toLease(registry)
    const chunks: Array<[string, unknown]> = []

    await service.execute(lease, { input: {} }, function (mode, value) {
      chunks.push([mode, value])
    })

    expect(chunks).toEqual([
      ['values', { a: 1 }],
      ['updates', { b: 2 }]
    ])
  })
})
