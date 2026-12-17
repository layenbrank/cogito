/**
 * 目标轮次：拿不到租约必须按「取消」返回，否则目标会被判成阻塞。
 */
import { describe, expect, it } from 'vitest'

import { RunRegistry } from '@/application/runs/run-registry'
import { GoalTurn } from '@/application/goal/goal-turn'

function toHarness(options: { reply?: unknown; failWith?: string } = {}) {
  const registry = new RunRegistry()
  const executed: unknown[] = []
  const turn = new GoalTurn({
    registry,
    execute: async function (lease, payload, onChunk) {
      executed.push(payload)
      if ('reply' in options) onChunk?.('values', { reply: options.reply })
      // 模拟 `runService.execute` 的收尾：释放自己的租约
      registry.release(lease.threadID, lease.runID)
      if (options.failWith) {
        return { runID: lease.runID, status: 'error', message: options.failWith }
      }
      return { runID: lease.runID, status: 'success' }
    },
    newRunID: function () {
      return 'goal-run-1'
    }
  })
  return { registry, turn, executed }
}

describe('new GoalTurn', function () {
  it('跑一轮：payload 带 threadID / prompt / approve 档位', async function () {
    const { turn, executed } = toHarness()

    const result = await turn.run({
      threadID: 't1',
      runID: 'goal-1',
      prompt: '继续',
      systemText: '规则'
    })

    expect(result).toEqual({ status: 'success' })
    expect(executed[0]).toEqual({
      threadID: 't1',
      prompt: '继续',
      systemText: '规则',
      mode: 'approve'
    })
  })

  it('拿不到租约 → 「取消」语义（文案命中 classifyRunFailure）', async function () {
    const { registry, turn } = toHarness()
    // 用户轮正在跑
    const busy = registry.claim({
      threadID: 't1',
      runID: 'user-run',
      revision: 1,
      controller: new AbortController(),
      clientID: 'client-a'
    })
    expect(busy.ok).toBe(true)

    const result = await turn.run({ threadID: 't1', runID: 'goal-1', prompt: '继续', systemText: '' })

    expect(result.status).toBe('error')
    expect(result.message).toContain('run aborted')
    // 不能顶掉用户的在飞轮次
    expect(registry.find('t1')?.runID).toBe('user-run')
  })

  it('执行失败时透出原因', async function () {
    const { turn } = toHarness({ failWith: 'provider 503' })

    const result = await turn.run({ threadID: 't1', runID: 'goal-1', prompt: '继续', systemText: '' })

    expect(result).toEqual({ status: 'error', message: 'provider 503' })
  })

  it('readLastReply 只认本轮流里的字符串 reply', async function () {
    const withReply = toHarness({ reply: '上一轮正文' })
    await withReply.turn.run({ threadID: 't1', runID: 'goal-1', prompt: 'a', systemText: '' })
    expect(await withReply.turn.readLastReply('t1')).toBe('上一轮正文')

    const nonString = toHarness({ reply: 42 })
    await nonString.turn.run({ threadID: 't1', runID: 'goal-1', prompt: 'a', systemText: '' })
    expect(await nonString.turn.readLastReply('t1')).toBe('')

    expect(await toHarness().turn.readLastReply('t1')).toBe('')
  })

  it('每轮分配新的 runID（不复用上一轮的租约）', async function () {
    const seen: string[] = []
    let counter = 0
    const registry = new RunRegistry()
    const turn = new GoalTurn({
      registry,
      execute: async function (lease) {
        seen.push(lease.runID)
        registry.release(lease.threadID, lease.runID)
        return { runID: lease.runID, status: 'success' as const }
      },
      newRunID: function () {
        counter += 1
        return `goal-run-${counter}`
      }
    })

    await turn.run({ threadID: 't1', runID: 'goal-1', prompt: 'a', systemText: '' })
    await turn.run({ threadID: 't1', runID: 'goal-1', prompt: 'b', systemText: '' })

    expect(seen).toEqual(['goal-run-1', 'goal-run-2'])
  })
})
