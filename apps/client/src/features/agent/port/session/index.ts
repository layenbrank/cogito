/**
 * 会话端口的装配点：service 函数直接对外，不再经一层纯转发。
 *
 * `bindGoalResume` 必须在任何目标轮次挂泵之前完成，所以放在模块求值时执行 ——
 * 全仓只有这一处「导入即装配」，改它之前先确认 `goal/attach` 的注入点仍然唯一。
 */
import { bindGoalResume } from '@/features/agent/goal/attach'

import { AUTO_COMPACT_RANGE, AUTO_COMPACT_THRESHOLD } from './constant'
import type { AcpMcpServer, ThreadRunItem } from './schema'
import { findApprovalState, respondToApproval, respondToElicitation } from './service/approval-bridge'
import {
  applyGooseTemperature,
  applyGooseThinking,
  applyThinkingToOpenSessions,
  readGooseAutoCompactThreshold,
  switchGooseProviderModel,
  writeGooseAutoCompactThreshold
} from './service/goose-tuning'
import { findSessionMcpServers, readBuiltinMcpSwitches } from './service/mcp-servers'
import { readGooseStatus, waitGooseReady } from './service/readiness'
import {
  clearThreadSessions,
  closeThreadSession,
  ensureThreadSession,
  findThreadAcpSessionID,
  hasThreadSession
} from './service/thread-record'
import { compactThreadSession, resumeThreadRun, runThreadPrompt } from './service/turn'

bindGoalResume(resumeThreadRun)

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
  readBuiltinMcpSwitches,
  readGooseAutoCompactThreshold,
  readGooseStatus,
  respondToApproval,
  respondToElicitation,
  resumeThreadRun,
  runThreadPrompt,
  switchGooseProviderModel,
  waitGooseReady,
  writeGooseAutoCompactThreshold
}
export type { AcpMcpServer, ThreadRunItem }
