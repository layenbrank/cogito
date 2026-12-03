/**
 * 刷新信号：同一帧内多次请求只通知一次（一轮里可能有十几帧 `goal` / 工具事件）。
 */
import { beforeEach, describe, expect, it } from 'vitest'

import {
  hasPendingGoalRefresh,
  requestGoalRefresh,
  resetGoalRefresh,
  subscribeGoalRefresh
} from './refresh'

beforeEach(function () {
  resetGoalRefresh()
})

describe('agent/goal/refresh', function () {
  it('同一帧内多次请求只通知一次', async function () {
    const seen: string[] = []
    subscribeGoalRefresh(function (threadID) {
      seen.push(threadID)
    })
    requestGoalRefresh('th-1')
    requestGoalRefresh(' th-1 ')
    expect(hasPendingGoalRefresh()).toBe(true)
    await Promise.resolve()
    expect(seen).toEqual(['th-1'])
    expect(hasPendingGoalRefresh()).toBe(false)
  })

  it('不同会话各通知一次', async function () {
    const seen: string[] = []
    subscribeGoalRefresh(function (threadID) {
      seen.push(threadID)
    })
    requestGoalRefresh('th-1')
    requestGoalRefresh('th-2')
    await Promise.resolve()
    expect(seen.sort()).toEqual(['th-1', 'th-2'])
  })

  it('空 id 不派发；退订后不再收到', async function () {
    const seen: string[] = []
    const unsubscribe = subscribeGoalRefresh(function (threadID) {
      seen.push(threadID)
    })
    requestGoalRefresh('   ')
    await Promise.resolve()
    expect(seen).toEqual([])

    unsubscribe()
    requestGoalRefresh('th-1')
    await Promise.resolve()
    expect(seen).toEqual([])
  })
})
