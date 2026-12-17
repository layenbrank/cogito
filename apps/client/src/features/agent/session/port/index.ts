/** 会话端口的装配点：service 函数直接对外，不再经一层纯转发。 */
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
import {
  cancelThreadRun,
  compactThreadSession,
  resumeThreadRun,
  runThreadPrompt,
  startHostSubagentRun
} from './service/turn'

/** 由启动装配显式调用：goal 挂载前必须先注入续流实现。 */
function initializeSessionPort(): void {
  bindGoalResume(resumeThreadRun)
}

export {
  initializeSessionPort,
  applyGooseTemperature,
  applyGooseThinking,
  applyThinkingToOpenSessions,
  AUTO_COMPACT_RANGE,
  AUTO_COMPACT_THRESHOLD,
  cancelThreadRun,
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
  startHostSubagentRun,
  switchGooseProviderModel,
  waitGooseReady,
  writeGooseAutoCompactThreshold
}
export type { AcpMcpServer, ThreadRunItem }
