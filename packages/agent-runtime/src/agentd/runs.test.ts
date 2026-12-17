/**
 * 事件帧判别与游标的单元测试。
 *
 * 游标那几条断言对应真实踩过的坑：`sync` 报的 `lastSeq` 必须允许**回退** ——
 * agentd 重启后 seq 从 0 重新开始，本地游标不回退就会把新一轮的每一条事件
 * （含 `settled`）当成重放旧帧丢掉，界面卡在「思考中」直到超时。
 */

import { describe, expect, it } from 'vitest'

import { createRunCursor, parseRunFrame } from './runs'

describe('parseRunFrame', function () {
  it('sync 帧带出权威游标与 epoch/gap', function () {
    expect(
      parseRunFrame({
        event: 'sync',
        data: {
          epoch: 'E1',
          lastSeq: 7,
          minSeq: 3,
          truncated: true,
          degraded: true,
          reset: false,
          activeRunID: 'run-7',
          approvals: [{ requestId: 'r1' }],
          elicitations: [{ requestId: 'e1' }]
        }
      })
    ).toEqual({
      kind: 'sync',
      lastSeq: 7,
      epoch: 'E1',
      minSeq: 3,
      truncated: true,
      degraded: true,
      reset: false,
      activeRunID: 'run-7',
      approvals: [{ requestId: 'r1' }],
      elicitations: [{ requestId: 'e1' }]
    })
  })

  it('sync 帧缺字段时给安全默认值，而不是猜一个数', function () {
    expect(parseRunFrame({ event: 'sync', data: {} })).toEqual({
      kind: 'sync',
      lastSeq: null,
      epoch: null,
      minSeq: null,
      truncated: false,
      degraded: false,
      reset: false,
      activeRunID: null,
      approvals: [],
      elicitations: []
    })
  })

  it('approval_settled / elicitation_settled 是独立帧', function () {
    expect(
      parseRunFrame({
        event: 'run',
        data: { seq: 9, kind: 'approval_settled', payload: { optionId: 'allow_once' } }
      })
    ).toMatchObject({ kind: 'approval_settled', seq: 9 })
    expect(
      parseRunFrame({
        event: 'run',
        data: { seq: 10, kind: 'elicitation_settled', payload: { decision: { action: 'cancel' } } }
      })
    ).toMatchObject({ kind: 'elicitation_settled', seq: 10 })
  })

  it('event 帧带出规范 AgentEvent（ACP 已在宿主侧转换）', function () {
    const frame = parseRunFrame({
      event: 'run',
      data: {
        seq: 4,
        runID: 'run-4',
        kind: 'event',
        payload: { kind: 'text', blockID: 'text:m1', text: '你好' }
      }
    })
    expect(frame).toEqual({
      kind: 'event',
      seq: 4,
      runID: 'run-4',
      event: { kind: 'text', blockID: 'text:m1', text: '你好' }
    })
  })

  it('update 帧带出 seq 与 SessionUpdate', function () {
    const frame = parseRunFrame({
      event: 'run',
      data: { seq: 3, kind: 'update', payload: { sessionUpdate: 'plan', entries: [] } }
    })
    expect(frame.kind).toBe('update')
    if (frame.kind !== 'update') return
    expect(frame.seq).toBe(3)
    expect(frame.update).toEqual({ sessionUpdate: 'plan', entries: [] })
  })

  it('replay 帧与 update 分开：补历史的文案是覆盖语义，不能混进增量', function () {
    const frame = parseRunFrame({
      event: 'run',
      data: { seq: 7, kind: 'replay', payload: { sessionUpdate: 'agent_message_chunk', text: 'x' } }
    })
    expect(frame.kind).toBe('replay')
    if (frame.kind !== 'replay') return
    expect(frame.seq).toBe(7)
    expect(frame.update).toEqual({ sessionUpdate: 'agent_message_chunk', text: 'x' })
  })

  it('approval / elicitation / status 各自带出 payload', function () {
    const approval = parseRunFrame({
      event: 'run',
      data: { seq: 4, kind: 'approval', payload: { approval: { requestId: 'r1' } } }
    })
    expect(approval.kind).toBe('approval')

    const elicitation = parseRunFrame({
      event: 'run',
      data: { seq: 5, kind: 'elicitation', payload: { elicitation: { requestId: 'e1' } } }
    })
    expect(elicitation.kind).toBe('elicitation')

    const status = parseRunFrame({
      event: 'run',
      data: { seq: 6, kind: 'status', payload: { phase: 'settled', status: 'ok' } }
    })
    expect(status.kind).toBe('status')
  })

  it('goal 帧带出目标快照（agentd 是真源）', function () {
    const frame = parseRunFrame({
      event: 'run',
      data: {
        seq: 11,
        kind: 'goal',
        payload: {
          action: 'transition',
          goal: { threadID: 'th1', runID: 'run-1', status: 'budget_limited' },
          tasks: [{ id: 't1', title: '做', status: 'completed' }]
        }
      }
    })
    expect(frame.kind).toBe('goal')
    if (frame.kind !== 'goal') return
    expect(frame.seq).toBe(11)
    expect(frame.payload.goal?.status).toBe('budget_limited')
    expect(frame.payload.tasks).toHaveLength(1)
  })

  it('未知 kind 与无关事件一律 ignored：旧客户端不该被新服务端打挂', function () {
    expect(parseRunFrame({ event: 'run', data: { seq: 9, kind: 'heartbeat' } })).toEqual({
      kind: 'ignored'
    })
    expect(parseRunFrame({ event: 'ping', data: {} })).toEqual({ kind: 'ignored' })
  })

  it('metrics 帧带出成本画像（含真实用量）', function () {
    const frame = parseRunFrame({
      event: 'run',
      data: {
        seq: 12,
        runID: 'run-2',
        kind: 'metrics',
        payload: {
          systemTextBytes: 1200,
          systemTextHash: 'abc',
          promptBytes: 40,
          replyBytes: 80,
          toolCalls: 2,
          toolResultBytes: 900,
          turnMs: 1500,
          usage: {
            requests: 3,
            inputTokens: 1000,
            outputTokens: 100,
            totalTokens: 1100,
            cacheReadTokens: 800,
            cacheWriteTokens: 0,
            compactionRequests: 0,
            cost: null
          }
        }
      }
    })
    expect(frame.kind).toBe('metrics')
    if (frame.kind !== 'metrics') return
    expect(frame.runID).toBe('run-2')
    expect(frame.payload.usage?.cacheReadTokens).toBe(800)
  })
})

describe('createRunCursor', function () {
  it('只接受严格递增的 seq（补发与实时尾部会重叠）', function () {
    const cursor = createRunCursor(10)
    expect(cursor.accept(10)).toBe(false)
    expect(cursor.accept(9)).toBe(false)
    expect(cursor.accept(11)).toBe(true)
    expect(cursor.accept(11)).toBe(false)
    expect(cursor.read()).toBe(11)
  })

  it('sync 允许把游标往回拨（agentd 重启后 seq 从 0 重来）', function () {
    const cursor = createRunCursor(999)
    expect(cursor.reset(0)).toBe(0)
    expect(cursor.read()).toBe(0)
    // 回退后新一轮的第 1 条事件必须被接受，否则界面永远停在「思考中」
    expect(cursor.accept(1)).toBe(true)
  })
})
