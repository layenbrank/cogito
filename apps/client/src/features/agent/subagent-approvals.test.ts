import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearSubagentApprovals,
  listSubagentApprovals,
  resetSubagentApprovalsForTests,
  settleSubagentApproval,
  subscribeSubagentApprovals,
  waitForSubagentApproval,
  type SubagentApproval
} from '@/features/agent/subagent-approvals'

function request(overrides: Partial<SubagentApproval> = {}): SubagentApproval {
  return {
    toolCallId: 'call-1',
    threadID: 'child-1',
    jobID: 'job-1',
    jobTitle: '跑一遍单测',
    toolName: 'cogito_terminal_run',
    input: { command: 'pnpm unit' },
    createdAt: 1,
    ...overrides
  }
}

describe('子任务审批队列', function () {
  beforeEach(function () {
    resetSubagentApprovalsForTests()
    vi.useFakeTimers()
  })

  afterEach(function () {
    vi.useRealTimers()
    resetSubagentApprovalsForTests()
  })

  it('入队后清单可见，按 createdAt 排序', function () {
    void waitForSubagentApproval(request({ toolCallId: 'b', createdAt: 2 }), 1_000)
    void waitForSubagentApproval(request({ toolCallId: 'a', createdAt: 1 }), 1_000)
    expect(
      listSubagentApprovals().map(function (item) {
        return item.toolCallId
      })
    ).toEqual(['a', 'b'])
  })

  it('用户允许 → promise 解成 true，卡片出队', async function () {
    const pending = waitForSubagentApproval(request(), 1_000)
    expect(settleSubagentApproval('call-1', true)).toBe(true)
    await expect(pending).resolves.toBe(true)
    expect(listSubagentApprovals()).toHaveLength(0)
  })

  it('用户拒绝 → false', async function () {
    const pending = waitForSubagentApproval(request(), 1_000)
    settleSubagentApproval('call-1', false)
    await expect(pending).resolves.toBe(false)
  })

  it('超时按拒绝收尾（不能让子任务永远挂着）', async function () {
    const pending = waitForSubagentApproval(request(), 5_000)
    vi.advanceTimersByTime(5_001)
    await expect(pending).resolves.toBe(false)
    expect(listSubagentApprovals()).toHaveLength(0)
  })

  it('回合被取消：立刻按拒绝收尾，不等超时', async function () {
    const controller = new AbortController()
    const pending = waitForSubagentApproval(request(), 5 * 60_000, controller.signal)
    controller.abort()
    await expect(pending).resolves.toBe(false)
  })

  it('同一票据只认第一次拍板，重复点不重复发', async function () {
    const pending = waitForSubagentApproval(request(), 1_000)
    expect(settleSubagentApproval('call-1', true)).toBe(true)
    expect(settleSubagentApproval('call-1', false)).toBe(false)
    await expect(pending).resolves.toBe(true)
  })

  it('子会话收尾只清自己那条线程的请求', async function () {
    const mine = waitForSubagentApproval(request({ threadID: 'child-1' }), 60_000)
    const other = waitForSubagentApproval(
      request({ toolCallId: 'call-2', threadID: 'child-2', createdAt: 2 }),
      60_000
    )
    clearSubagentApprovals('child-1')
    await expect(mine).resolves.toBe(false)
    expect(
      listSubagentApprovals().map(function (item) {
        return item.threadID
      })
    ).toEqual(['child-2'])
    settleSubagentApproval('call-2', true)
    await expect(other).resolves.toBe(true)
  })

  it('订阅者在入队 / 出队时都被通知', function () {
    const listener = vi.fn()
    const unsubscribe = subscribeSubagentApprovals(listener)
    const pending = waitForSubagentApproval(request(), 1_000)
    expect(listener).toHaveBeenCalledTimes(1)
    settleSubagentApproval('call-1', true)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    void pending
  })
})
