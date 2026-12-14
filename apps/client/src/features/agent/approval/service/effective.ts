/**
 * 有效审批档：会话里用户选的询问 / 自动 / 只读，不因计划或问答被改写。
 *
 * 问答和计划的「不能写」不走审批档，走 `decideApproval` 的只读能力面。
 * 发给 goose 的档见 `findRunGooseMode`：这两档必须是 `approve`，否则自动审批会直接放行写工具。
 * 不用 goose 的 `chat`：新版本已删除该档，旧版本则是零工具，问答连文件都读不了。
 */
import { findGooseMode, type ApprovalMode } from '@cogito/agent-protocol/policy'

import { readGoalRun } from '@/features/agent/goal-run'
import { readAgentModeFor } from '@/features/agent/mode'
import type { AgentMode } from '@/features/persist'

import { readApprovalModeFor } from './mode'

function findEffectiveApprovalMode(threadID: string, override?: ApprovalMode): ApprovalMode {
  if (override) return override
  return readApprovalModeFor(threadID)
}

/**
 * 这一轮是不是只读能力面（问答 / 计划，且不在目标推进中）。
 *
 * goose 必须先问我们，不能走 `auto` 或 `chat`。`agentMode` 是本轮快照，不传才读会话偏好 ——
 * 重新生成时两者可能不同：快照说「执行」而偏好已经切到「计划」，若按偏好锁只读，
 * 提示词要它动手、审批却一律拒绝（F-013）。审批档、MCP 写工具、`runThreadPrompt` 都走这一份。
 */
function isReadOnlyTurn(threadID: string, agentMode?: AgentMode): boolean {
  if (readGoalRun(threadID)) return false
  const mode = agentMode ?? readAgentModeFor(threadID)
  return mode === 'ask' || mode === 'plan'
}

function isReadOnlySession(threadID: string, agentMode?: AgentMode): boolean {
  return isReadOnlyTurn(threadID, agentMode)
}

/** 这一轮实际发给 goose 的会话档。 */
function findRunGooseMode(
  threadID: string,
  agentMode?: AgentMode,
  approvalOverride?: ApprovalMode
): string {
  if (isReadOnlyTurn(threadID, agentMode)) return 'approve'
  return findGooseMode(approvalOverride ?? findEffectiveApprovalMode(threadID))
}

export { findEffectiveApprovalMode, findRunGooseMode, isReadOnlySession, isReadOnlyTurn }
