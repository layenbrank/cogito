import { describe, expect, it } from 'vitest'

import { GOAL_BODY } from '@/http/dto/goal'

describe('agentd/http/dto/goal', function () {
  it('五个动作各自的合法形状', function () {
    expect(
      GOAL_BODY.parse({ action: 'start', runID: 'run-1', spec: { objective: '目标' } })
    ).toMatchObject({ action: 'start', runID: 'run-1' })

    expect(
      GOAL_BODY.parse({ action: 'transition', status: 'paused', reason: '用户停止' })
    ).toMatchObject({ action: 'transition', status: 'paused' })

    expect(
      GOAL_BODY.parse({ action: 'task', taskID: 't1', status: 'completed' })
    ).toMatchObject({ action: 'task', taskID: 't1' })

    expect(GOAL_BODY.parse({ action: 'decision', decisionID: 'd1' })).toMatchObject({
      action: 'decision'
    })

    expect(GOAL_BODY.parse({ action: 'clear' })).toEqual({ action: 'clear' })
  })

  it('runID 只有 start 必填（工具调用不知道 runID）', function () {
    expect(GOAL_BODY.safeParse({ action: 'start', spec: {} }).success).toBe(false)
    expect(GOAL_BODY.safeParse({ action: 'transition', status: 'paused' }).success).toBe(true)
  })

  it('状态枚举来自协议包，未知值被拒', function () {
    expect(GOAL_BODY.safeParse({ action: 'transition', status: 'done' }).success).toBe(false)
    expect(GOAL_BODY.safeParse({ action: 'task', taskID: 't1', status: 'running' }).success).toBe(
      false
    )
  })

  it('判别联合：动作与字段错配在边界被拒', function () {
    // start 带 taskID / transition 带 taskID
    expect(
      GOAL_BODY.safeParse({ action: 'start', runID: 'r', spec: {}, taskID: 't1' }).success
    ).toBe(false)
    expect(
      GOAL_BODY.safeParse({ action: 'transition', status: 'paused', taskID: 't1' }).success
    ).toBe(false)
    // clear 不接受任何额外字段
    expect(GOAL_BODY.safeParse({ action: 'clear', reason: 'x' }).success).toBe(false)
  })

  it('未知动作被拒（不会静默当成 400 之外的某种分支）', function () {
    expect(GOAL_BODY.safeParse({ action: 'reset' }).success).toBe(false)
    expect(GOAL_BODY.safeParse({}).success).toBe(false)
  })

  it('reason 有长度上限', function () {
    expect(
      GOAL_BODY.safeParse({ action: 'transition', status: 'paused', reason: 'x'.repeat(9000) })
        .success
    ).toBe(false)
  })
})
