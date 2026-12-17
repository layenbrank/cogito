/**
 * 规范事件契约：审批 / 追问票据由宿主转换，渲染进程不再从 ACP 原始参数兜底解析。
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/features/agent/transport/agentd-rpc', function () {
  return {
    agentdTransport: { call: vi.fn(), callJson: vi.fn() }
  }
})

vi.mock('../service/thread-record', function () {
  return { sessionByThread: new Map() }
})

import {
  canRenderElicitation,
  toApprovalItem,
  toElicitationItem
} from '../service/approval-bridge'

const approvalEvent = {
  kind: 'tool-approval-request' as const,
  toolCallId: 'call-1',
  toolName: 'shell',
  input: { command: 'ls' },
  options: [{ id: 'allow', kind: 'allow-once' as const, label: '允许' }]
}

const elicitationEvent = {
  kind: 'elicitation-request' as const,
  elicitationId: 'elicit-1',
  prompt: '要填什么',
  schema: { fields: [] }
}

describe('approval-bridge canonical events', function () {
  it('host-provided approval event maps directly', function () {
    const item = toApprovalItem({
      requestId: 'req-1',
      threadID: 'thread-1',
      sessionId: 'session-1',
      toolCall: { toolCallId: 'call-1' },
      options: [],
      event: approvalEvent
    })
    expect(item?.event).toEqual(approvalEvent)
  })

  it('skips tickets without a canonical event instead of parsing ACP', function () {
    const item = toApprovalItem({
      requestId: 'req-1',
      threadID: 'thread-1',
      sessionId: 'session-1',
      toolCall: { toolCallId: 'call-1' },
      options: []
    })
    expect(item).toBeNull()
  })

  it('requires a canonical elicitation event to render the form', function () {
    const request = {
      requestId: 'req-2',
      sessionId: 'session-1',
      mode: 'form',
      requestedSchema: { type: 'object', properties: { name: { type: 'string' } } }
    }
    expect(canRenderElicitation(request)).toBe(false)
    expect(toElicitationItem(request)).toBeNull()
    expect(canRenderElicitation({ ...request, event: elicitationEvent })).toBe(true)
    expect(toElicitationItem({ ...request, event: elicitationEvent })?.event).toEqual(
      elicitationEvent
    )
  })
})
