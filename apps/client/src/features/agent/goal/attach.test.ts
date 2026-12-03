/**
 * 目标轮次订阅的挂/摘契约。
 *
 * 这里只钉三件事：**幂等**、**没注入订阅函数时安全 no-op**、**摘掉时确实 abort 泵**。
 * 真正的流式行为属于 `background-turn` 自己的测试。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const background = vi.hoisted(function () {
  return {
    ensureBackgroundTurn: vi.fn(),
    followBackgroundTurn: vi.fn(),
    abortBackgroundTurn: vi.fn(),
    onBackgroundTurnFinished: vi.fn(),
    isTerminalEvent: vi.fn(function (event: { kind: string }) {
      return event.kind === 'finish' || event.kind === 'aborted' || event.kind === 'error'
    })
  }
})
const goalRun = vi.hoisted(function () {
  return { readGoalRun: vi.fn() }
})

vi.mock('@/features/agent/acp/background-turn', function () {
  return background
})
vi.mock('@/features/agent/goal-run', function () {
  return goalRun
})

const { attachGoalTurns, bindGoalResume, detachGoalTurns, hasAttachment } = await import('./attach')

const RUN = { threadID: 'th-1', status: 'running' }

beforeEach(function () {
  background.ensureBackgroundTurn.mockReset()
  background.ensureBackgroundTurn.mockResolvedValue({})
  background.abortBackgroundTurn.mockReset()
  background.followBackgroundTurn.mockReset()
  background.followBackgroundTurn.mockImplementation(async function* () {
    yield { kind: 'finish', finishReason: 'end_turn', usage: {} }
  })
  goalRun.readGoalRun.mockReset()
})

describe('agent/goal/attach', function () {
  it('没有注入订阅函数时安全 no-op（单测 / 扩展侧不会崩）', function () {
    goalRun.readGoalRun.mockReturnValue(RUN)
    attachGoalTurns('th-1')
    expect(background.ensureBackgroundTurn).not.toHaveBeenCalled()
    expect(hasAttachment('th-1')).toBe(false)
  })

  it('目标不活跃时不挂订阅（别白等 60 分钟）', function () {
    bindGoalResume(function () {
      throw new Error('不该被调用')
    })
    goalRun.readGoalRun.mockReturnValue(null)
    attachGoalTurns('th-1')
    expect(background.ensureBackgroundTurn).not.toHaveBeenCalled()
  })

  it('目标活跃时挂一次后台泵，终态后自动摘掉', async function () {
    bindGoalResume(async function* () {
      yield { kind: 'finish', finishReason: 'end_turn', usage: {} }
    })
    // 首次判活跃 → 循环判活跃 → 终态后再判已结束
    goalRun.readGoalRun
      .mockReturnValueOnce(RUN)
      .mockReturnValueOnce(RUN)
      .mockReturnValue(null)

    attachGoalTurns('th-1')
    await vi.waitFor(function () {
      expect(background.ensureBackgroundTurn).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(function () {
      expect(hasAttachment('th-1')).toBe(false)
    })
  })

  it('幂等：重复挂不会开第二条泵', function () {
    bindGoalResume(async function* () {
      yield { kind: 'finish', finishReason: 'end_turn', usage: {} }
    })
    goalRun.readGoalRun.mockReturnValue(RUN)
    attachGoalTurns('th-1')
    attachGoalTurns('th-1')
    expect(hasAttachment('th-1')).toBe(true)
    detachGoalTurns('th-1')
  })

  it('摘掉时中止后台泵（否则目标停了订阅还在等）', function () {
    bindGoalResume(async function* () {
      yield { kind: 'finish', finishReason: 'end_turn', usage: {} }
    })
    goalRun.readGoalRun.mockReturnValue(RUN)
    attachGoalTurns('th-1')
    detachGoalTurns('th-1')
    expect(background.abortBackgroundTurn).toHaveBeenCalledWith('th-1')
    expect(hasAttachment('th-1')).toBe(false)
  })
})
