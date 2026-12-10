/**
 * 审批 / 追问回执：票据在渲染进程记账，结案立刻塞回这一轮的事件流，再投给 agentd。
 */
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse
} from '@agentclientprotocol/sdk'
import {
  createApprovalLedger,
  createElicitationRegistry,
  postApproval,
  postElicitation
} from '@cogito/agent-runtime/agentd/approvals'
import type {
  AgentdApprovalTicket,
  AgentdElicitationPayload
} from '@cogito/agent-runtime/agentd/runs'
import type { ChatElicitationResponse, ChatToolApproval } from '@cogito/chat/ports'

import {
  parseAcpApprovalRequest,
  parseAcpElicitationRequest,
  parseAcpElicitationResponse
} from '@/features/agent/acp/stream'
import { reportCaught } from '@/utils/exception-report'

import { agentdTransport } from '@/features/agent/port/agentd-rpc'
import type { ThreadRunItem } from '@/features/agent/port/session/schema'

import { sessionByThread } from './thread-record'

/**

 * 审批票据与已拍板结果：与浏览器扩展共用同一份实现。
 *
 * 票据必须带 `threadID` —— 用户点审批时当前会话可能已经切走了（见 `respondToApproval`）。
 */

const approvalLedger = createApprovalLedger()

/** 待追问票据：回执只有 elicitationId，要靠它定位线程（与审批账本同层，故同生命周期） */

const pendingElicitations = createElicitationRegistry()

/** 这张追问表单我们渲染得了吗（只实现了 `form` 模式） */

function canRenderElicitation(request: AgentdElicitationPayload['elicitation']): boolean {
  return (
    parseAcpElicitationRequest({
      mode: 'form',
      sessionId: request.sessionId,
      requestedSchema: request.requestedSchema
    } as CreateElicitationRequest) !== null
  )
}

/** 协议层的审批票据 → UI 事件 + 原始 params（自绘对话框那种消费者要 params） */

function toApprovalItem(
  ticket: AgentdApprovalTicket
): Extract<ThreadRunItem, { kind: 'approval' }> {
  const params = {
    sessionId: ticket.sessionId,
    toolCall: ticket.toolCall,
    options: ticket.options
  } as unknown as RequestPermissionRequest
  return { kind: 'approval', event: parseAcpApprovalRequest(params), params }
}

/** 协议层的追问票据 → UI 事件；渲染不了就返回 null（状态机已经代发了 decline） */

function toElicitationItem(
  request: AgentdElicitationPayload['elicitation']
): Extract<ThreadRunItem, { kind: 'elicitation' }> | null {
  const params = {
    mode: 'form',
    sessionId: request.sessionId,
    requestedSchema: request.requestedSchema
  } as unknown as CreateElicitationRequest
  const parsed = parseAcpElicitationRequest(params)
  if (!parsed) return null
  return {
    kind: 'elicitation',
    event: {
      kind: 'elicitation-request',
      elicitationId: request.requestId,
      schema: parsed.schema,
      ...(parsed.prompt ? { prompt: parsed.prompt } : {})
    },
    params
  }
}

/** 待审批票据的账本与派生规则在 `@cogito/agent-runtime/agentd/approvals`（与扩展共用）。 */

function findApprovalState(toolCallId: string): 'pending' | boolean | null {
  return approvalLedger.findState(toolCallId)
}

async function settleRemoteApproval(
  threadID: string,
  requestId: string,
  optionId: string | null
): Promise<boolean> {
  const ok = await postApproval(agentdTransport, threadID, requestId, optionId)
  // 失败要进 client 的诊断通道：包里的 console.warn 在打包后的诊断页看不到
  if (!ok) {
    reportCaught('agent.session.approval', new Error(`审批回执投递失败：${requestId}`), 'warning')
  }
  return ok
}

/** 把追问回执写回 agentd；`action` 原样透传（accept 要带 content）。 */

async function settleRemoteElicitation(
  threadID: string,
  requestId: string,
  decision: CreateElicitationResponse
): Promise<boolean> {
  const ok = await postElicitation(agentdTransport, threadID, requestId, decision)
  if (!ok) {
    reportCaught(
      'agent.session.elicitation',
      new Error(`追问回执投递失败：${requestId}`),
      'warning'
    )
  }
  return ok
}

/**

 * 回答一次审批（UI → 端口 → agentd）。
 *
 * 按**票据 id** 定位而不是「当前线程」：端口与工具卡是两个组件树分支，而一个会话可能
 * 在后台继续跑（那时「当前」已经是别人了）。找不到票据就返回 `false`，调用方据此如实
 * 告诉用户「已失效」，而不是假报成功。
 */

function respondToApproval(approval: ChatToolApproval): boolean {
  const taken = approvalLedger.take(approval.toolCallId, {
    approved: approval.approved,
    optionId: approval.optionId ?? null
  })
  if (!taken) return false
  // 立刻把「已拍板」推回事件流：否则消息要等到 `tool-result` 才离开 requires-action，
  // 而工具可能跑几分钟 —— 用户看到的就是「点了审批没反应」。
  // 注入到**票据所属的线程**（可能就是后台那个），不是「当前会话」。
  sessionByThread.get(taken.ticket.threadID)?.run?.inject({
    kind: 'approval_settled',
    toolCallId: approval.toolCallId,
    approved: taken.approved
  })
  void settleRemoteApproval(taken.ticket.threadID, taken.ticket.requestId, taken.optionId)
  return true
}

function respondToElicitation(response: ChatElicitationResponse): boolean {
  const ticket = pendingElicitations.findTicket(response.elicitationId)
  if (!ticket) return false
  pendingElicitations.forget(response.elicitationId)
  const decision = parseAcpElicitationResponse(response)
  void settleRemoteElicitation(ticket.threadID, ticket.requestId, decision)
  return true
}

function requestThreadElicitation(
  _params: CreateElicitationRequest
): Promise<CreateElicitationResponse> {
  return Promise.resolve({ action: 'cancel' })
}

function requestThreadPermission(
  _params: RequestPermissionRequest
): Promise<RequestPermissionResponse> {
  // 反向请求现在是 agentd → 前端的 approval 事件，不再是「前端等回调」
  return Promise.resolve({ outcome: { outcome: 'cancelled' } })
}

export {
  approvalLedger,
  canRenderElicitation,
  findApprovalState,
  pendingElicitations,
  requestThreadElicitation,
  requestThreadPermission,
  respondToApproval,
  respondToElicitation,
  toApprovalItem,
  toElicitationItem
}
