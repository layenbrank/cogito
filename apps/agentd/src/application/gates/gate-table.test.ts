/**
 * 闸门公共核：超时 fail-closed、越权不结案、线程兜底结案。
 *
 * 这些规则以前分散在 `approvals.ts` / `elicitations.ts` 两份重复实现里，
 * 谁改了其中一份，另一份就会静默偏离 —— 所以这里逐条钉住。
 */
import { describe, expect, it, vi } from 'vitest'

import { GateTable } from '@/application/gates/gate-table'

interface Ticket {
  requestId: string
  threadID: string
  sessionId: string
  createdAt: number
  label: string
}

function toTable(options: { timeoutMs?: number; onTimeout?: () => void } = {}) {
  return new GateTable<Ticket, string | null>({
    kind: 'approval',
    timeoutMs: options.timeoutMs ?? 60_000,
    toFallbackChoice: function () {
      return null
    },
    toStoreDecision: function (choice) {
      return choice
    },
    toStorePayload: function (ticket) {
      return { label: ticket.label }
    },
    isAllowedChoice: function (_ticket, choice) {
      return choice === null || choice === 'allow' || choice === 'deny'
    },
    ...(options.onTimeout ? { onTimeout: options.onTimeout } : {})
  })
}

function toTicket(base: { requestId: string; createdAt: number }): Ticket {
  return {
    requestId: base.requestId,
    threadID: 't1',
    sessionId: 's1',
    createdAt: base.createdAt,
    label: 'shell'
  }
}

describe('new GateTable', function () {
  it('settle 结案并解析出回执', async function () {
    const table = toTable()
    const pending = table.open(toTicket)
    expect(table.pending('t1')).toHaveLength(1)

    expect(table.settle(table.pending()[0].requestId, 'allow')).toBe(true)
    await expect(pending).resolves.toBe('allow')
    expect(table.pending()).toEqual([])
  })

  it('越权回执一律 not_found（不暴露「存在但属于别的线程」）', function () {
    const table = toTable()
    void table.open(toTicket)
    const requestId = table.pending()[0].requestId

    expect(table.settleFor('other-thread', requestId, 'allow')).toBe('not_found')
    expect(table.settleFor('t1', requestId, 'allow')).toBe('ok')
    // 已经结案：再结一次是 not_found（幂等，不报错）
    expect(table.settleFor('t1', requestId, 'allow')).toBe('not_found')
  })

  it('不在可选集合里的回执给 invalid_option，且票据仍然挂着', function () {
    const table = toTable()
    void table.open(toTicket)
    const requestId = table.pending()[0].requestId

    expect(table.settleFor('t1', requestId, 'bogus')).toBe('invalid_option')
    expect(table.pending('t1')).toHaveLength(1)
  })

  it('超时按 fail-closed 结案，并回调 onTimeout', async function () {
    vi.useFakeTimers()
    try {
      const onTimeout = vi.fn()
      const table = toTable({ timeoutMs: 10, onTimeout })
      const pending = table.open(toTicket)

      vi.advanceTimersByTime(11)

      await expect(pending).resolves.toBeNull()
      expect(onTimeout).toHaveBeenCalledTimes(1)
      expect(table.pending()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancelThread 只结掉该线程的票据', async function () {
    const table = toTable()
    const first = table.open(toTicket)
    const second = table.open(function (base) {
      return { ...toTicket(base), threadID: 't2' }
    })

    table.cancelThread('t1')

    await expect(first).resolves.toBeNull()
    expect(table.pending('t1')).toEqual([])
    expect(table.pending('t2')).toHaveLength(1)
    // 收尾，避免悬挂的包票影响其它用例
    table.cancelAll()
    await expect(second).resolves.toBeNull()
  })

  it('开票与结案各广播一次', function () {
    const table = toTable()
    const opened: string[] = []
    const settled: Array<string | null> = []
    table.onOpened(function (ticket) {
      opened.push(ticket.requestId)
    })
    table.onSettled(function (_ticket, choice) {
      settled.push(choice)
    })

    void table.open(toTicket)
    table.settle(table.pending()[0].requestId, 'deny')

    expect(opened).toHaveLength(1)
    expect(settled).toEqual(['deny'])
  })

  it('findOfSession 按 session 找票据', function () {
    const table = toTable()
    void table.open(toTicket)
    expect(table.findOfSession('s1')?.label).toBe('shell')
    expect(table.findOfSession('s2')).toBeUndefined()
    table.cancelAll()
  })
})
