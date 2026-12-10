/**
 * 会话端口装配：把恢复订阅交给目标轮次，再导出控制器。
 *
 * 注入而不是让 turn 反向 import `goal/attach` 的挂载入口之外的东西：
 * turn 已经调用挂/摘，订阅函数从这里塞回去，避免成环。
 */
import { bindGoalResume } from '@/features/agent/goal/attach'

import {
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
} from './controller'
import type { AcpMcpServer, ThreadRunItem } from './schema'
import { resumeThreadRun as resumeService } from './service/turn'

bindGoalResume(resumeService)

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
