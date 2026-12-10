/**
 * 会话端口的对外函数。只调用 service，不读库、不内联 goose 方法名。
 */
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse
} from '@agentclientprotocol/sdk'
import { humanizeRunError } from '@cogito/agent-runtime/agentd/run-error'
import type { ChatElicitationResponse, ChatStreamEvent, ChatToolApproval } from '@cogito/chat/ports'

import type { ThinkingLevel } from '@/features/persist'
import type { AgentdStatus } from '@/shared/ipc/specs/agentdStatus'

import { AUTO_COMPACT_RANGE, AUTO_COMPACT_THRESHOLD } from './constant'
import {
  findApprovalState as findLedgerState,
  requestThreadElicitation as requestElicitation,
  requestThreadPermission as requestPermission,
  respondToApproval as settleApproval,
  respondToElicitation as settleElicitation
} from './service/approval-bridge'
import {
  applyGooseTemperature as writeTemperature,
  applyGooseThinking as writeThinking,
  applyThinkingToOpenSessions as writeOpenSessionThinking,
  readGooseAutoCompactThreshold as readAutoCompact,
  switchGooseProviderModel as writeProviderModel,
  writeGooseAutoCompactThreshold as writeAutoCompact
} from './service/goose-tuning'
import {
  findSessionMcpServers as findMcpServers,
  readBuiltinMcpSwitches as readMcpSwitches
} from './service/mcp-servers'
import { readGooseStatus as readStatus, waitGooseReady as waitReady } from './service/readiness'
import {
  clearThreadSessions as clearSessions,
  closeThreadSession as closeSession,
  ensureThreadSession as ensureSession,
  findThreadAcpSessionID as findAcpSessionID,
  hasThreadSession as hasSession
} from './service/thread-record'
import {
  compactThreadSession as compactSession,
  resumeThreadRun as resumeRun,
  runThreadPrompt as runPrompt
} from './service/turn'
import type { AcpMcpServer, BuiltinMcpSwitches, ThreadPromptInput, ThreadRunItem } from './schema'

function applyGooseTemperature(temperature: number): Promise<void> {
  return writeTemperature(temperature)
}

function applyGooseThinking(
  threadID: string,
  providerID: string,
  modelID?: string | null,
  override?: ThinkingLevel | null
): Promise<string | null> {
  return writeThinking(threadID, providerID, modelID, override)
}

function applyThinkingToOpenSessions(providerID: string, modelID?: string | null): Promise<void> {
  return writeOpenSessionThinking(providerID, modelID)
}

function clearThreadSessions(): void {
  clearSessions()
}

function closeThreadSession(threadID: string): void {
  closeSession(threadID)
}

function compactThreadSession(threadID: string): Promise<void> {
  return compactSession(threadID)
}

function ensureThreadSession(threadID: string) {
  return ensureSession(threadID)
}

function findApprovalState(toolCallId: string): 'pending' | boolean | null {
  return findLedgerState(toolCallId)
}

function findSessionMcpServers(
  threadID: string,
  options?: { readOnly?: boolean }
): Promise<AcpMcpServer[]> {
  return findMcpServers(threadID, options)
}

function findThreadAcpSessionID(threadID: string): string | null {
  return findAcpSessionID(threadID)
}

function hasThreadSession(threadID: string): boolean {
  return hasSession(threadID)
}

function readBuiltinMcpSwitches(): BuiltinMcpSwitches {
  return readMcpSwitches()
}

function readGooseAutoCompactThreshold(): Promise<number | null> {
  return readAutoCompact()
}

function readGooseStatus(): AgentdStatus | null {
  return readStatus()
}

function requestThreadElicitation(
  params: CreateElicitationRequest
): Promise<CreateElicitationResponse> {
  return requestElicitation(params)
}

function requestThreadPermission(
  params: RequestPermissionRequest
): Promise<RequestPermissionResponse> {
  return requestPermission(params)
}

function respondToApproval(approval: ChatToolApproval): boolean {
  return settleApproval(approval)
}

function respondToElicitation(response: ChatElicitationResponse): boolean {
  return settleElicitation(response)
}

function resumeThreadRun(
  threadID: string,
  signal?: AbortSignal
): AsyncGenerator<ChatStreamEvent, void, unknown> {
  return resumeRun(threadID, signal)
}

function runThreadPrompt(
  threadID: string,
  input: ThreadPromptInput
): AsyncGenerator<ThreadRunItem, void, unknown> {
  return runPrompt(threadID, input)
}

function switchGooseProviderModel(providerID: string, modelID: string | undefined): Promise<void> {
  return writeProviderModel(providerID, modelID)
}

function waitGooseReady(): Promise<void> {
  return waitReady()
}

function writeGooseAutoCompactThreshold(value: number): Promise<number> {
  return writeAutoCompact(value)
}

export {
  applyGooseTemperature,
  applyGooseThinking,
  applyThinkingToOpenSessions,
  AUTO_COMPACT_RANGE,
  AUTO_COMPACT_THRESHOLD,
  clearThreadSessions,
  closeThreadSession,
  compactThreadSession,
  ensureThreadSession,
  findApprovalState,
  findSessionMcpServers,
  findThreadAcpSessionID,
  hasThreadSession,
  humanizeRunError,
  readBuiltinMcpSwitches,
  readGooseAutoCompactThreshold,
  readGooseStatus,
  requestThreadElicitation,
  requestThreadPermission,
  respondToApproval,
  respondToElicitation,
  resumeThreadRun,
  runThreadPrompt,
  switchGooseProviderModel,
  waitGooseReady,
  writeGooseAutoCompactThreshold
}
export type { AcpMcpServer, ThreadRunItem }
