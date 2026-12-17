import { describe, expect, it } from 'vitest'

import { MAX_SUBAGENT_CONCURRENT, SubagentBoard, SUMMARY_LIMIT } from './board'

function spawn(board: SubagentBoard, prompt: string, parentSession?: string) {
  const outcome = board.spawn({ prompt, parentSession })
  if (!outcome.ok) throw new Error(outcome.message)
  return outcome.job
}

describe('SubagentBoard', function () {
  it('enforces concurrent and depth limits', function () {
    const board = new SubagentBoard()
    const first = spawn(board, 'one')
    spawn(board, 'two')
    expect(board.spawn({ prompt: 'three' })).toMatchObject({
      ok: false,
      message: expect.stringContaining(`上限 ${MAX_SUBAGENT_CONCURRENT}`)
    })

    board.settle(first.id, { ok: true, summary: 'done' })
    board.settle(board.list()[1].id, { ok: true, summary: 'done' })
    const child = spawn(board, 'child', 'parent-session')
    expect(child.depth).toBe(1)
    board.attachSession(child.id, 'child-session')
    const grandchild = spawn(board, 'grandchild', 'child-session')
    expect(grandchild.depth).toBe(2)
    board.attachSession(grandchild.id, 'grandchild-session')
    board.settle(child.id, { ok: true, summary: 'done' })
    board.settle(grandchild.id, { ok: true, summary: 'done' })
    expect(board.spawn({ prompt: 'too deep', parentSession: 'grandchild-session' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('最多 2 层')
    })
  })

  it('settles idempotently and truncates summaries', function () {
    const board = new SubagentBoard()
    const job = spawn(board, 'work')
    const long = 'x'.repeat(SUMMARY_LIMIT + 10)
    const done = board.settle(job.id, { ok: true, summary: long })
    expect(done?.status).toBe('done')
    expect(done?.summaryTruncated).toBe(true)
    expect(done?.summary?.length).toBeLessThanOrEqual(SUMMARY_LIMIT)
    const ignored = board.settle(job.id, { ok: false, error: 'late' })
    expect(ignored?.status).toBe('done')
  })

  it('cancel wins over later settle and clears awaiting approval', function () {
    const board = new SubagentBoard()
    const job = spawn(board, 'work')
    board.setAwaitingApproval(job.id, true)
    const cancelled = board.cancel(job.id, 'stop')
    expect(cancelled?.status).toBe('cancelled')
    expect(cancelled?.awaitingApproval).toBe(false)
    expect(board.settle(job.id, { ok: true, summary: 'late' })?.status).toBe('cancelled')
  })
})
