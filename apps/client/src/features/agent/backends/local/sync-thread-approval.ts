/**
 * 按会话把「有效审批档」推到 goose。
 *
 * 与 `approval-switch` 同路径（`syncSessionApprovalMode`），供模式切换 / Goal 启停复用。
 */
import { findAcpHandle } from '@/features/agent/transport/agentd-connection'
import { findThreadAcpSessionID } from '@/features/agent/session/port'
import { syncSessionApprovalMode } from '@/features/agent/backends/local/sync-approval-mode'
import type { ApprovalMode } from '@/features/agent/approval'
import { findRunGooseMode } from '@/features/agent/approval'

/**
 * 有 ACP session 才推；返回是否真的推到了。
 *
 * 返回 `false` 不代表失败：会话还没建（或已释放）时，下一轮 `ensureThreadSession`
 * 会按有效档建会话。但 UI 必须把这两种情况说清楚 —— 以前一律提示「已设为」，
 * 用户在还没建会话时切档会以为立即生效，实际要等发送。
 */
async function syncApprovalForThread(
  threadID: string,
  override?: ApprovalMode
): Promise<boolean> {
  const id = threadID.trim()
  if (!id) return false
  const acpSessionID = findThreadAcpSessionID(id)
  if (!acpSessionID) return false
  const handle = await findAcpHandle()
  await syncSessionApprovalMode(handle.connection, acpSessionID, findRunGooseMode(id, undefined, override))
  return true
}

export { syncApprovalForThread }
