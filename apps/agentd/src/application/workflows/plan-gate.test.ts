import { describe, expect, it } from 'vitest'

import { openDb } from '@/infrastructure/db'
import { SqliteSaver } from '@/infrastructure/db/checkpointer'
import { PlanGateWorkflow } from './plan-gate'

describe('PlanGateWorkflow', function () {
  it('interrupts at human approval and resumes with the decision', async function () {
    const workflow = new PlanGateWorkflow()
    const first = await workflow.start({
      workflowID: 'w1',
      threadID: 't1',
      plan: '1. 改接口\n2. 跑测试',
      summary: '  实现计划  '
    })
    expect(first.status).toBe('awaiting-approval')
    expect(first.decision).toBeNull()
    expect(first.summary).toBe('实现计划')

    const accepted = await workflow.resume('w1', { decision: 'approved', feedback: ' 可以 ' })
    expect(accepted).toMatchObject({
      status: 'approved',
      workflowID: 'w1',
      threadID: 't1',
      decision: 'approved',
      feedback: '可以'
    })

    const rejected = new PlanGateWorkflow()
    await rejected.start({ workflowID: 'w2', threadID: 't2', plan: 'plan' })
    expect(await rejected.resume('w2', { decision: 'rejected', feedback: '重做' })).toMatchObject({
      status: 'rejected',
      decision: 'rejected',
      feedback: '重做'
    })
  })

  it('returns null when resuming an unknown workflow', async function () {
    const workflow = new PlanGateWorkflow()
    expect(await workflow.resume('missing', { decision: 'approved' })).toBeNull()
  })

  it('persists interrupted state through the sqlite checkpointer', async function () {
    const db = openDb(':memory:')
    const saver = new SqliteSaver(db)
    try {
      const first = new PlanGateWorkflow({ checkpointer: saver })
      const started = await first.start({
        workflowID: 'persisted',
        threadID: 't3',
        plan: 'plan body'
      })
      expect(started.status).toBe('awaiting-approval')
      const second = new PlanGateWorkflow({ checkpointer: saver })
      expect(await second.resume('persisted', { decision: 'approved' })).toMatchObject({
        status: 'approved',
        workflowID: 'persisted'
      })
    } finally {
      db.close()
    }
  })
})
