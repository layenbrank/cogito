/**
 * 按会话把「有效审批档」推到 goose。
 *
 * 与 `approval-switch` 同路径（`syncSessionApprovalMode`），供模式切换 / Goal 启停复用。
 */
import { findAcpHandle } from '@/features/agent/port/agentd-connection'
import { findThreadAcpSessionID } from '@/features/agent/port/session'
import { syncSessionApprovalMode } from '@/features/agent/acp/sync-approval-mode'
import type { ApprovalMode } from '@/features/agent/approval'
import { findRunGooseMode } from '@/features/agent/effective-approval'

/**
 * 有 ACP session 才推；没有则静默返回（下次 ensureThreadSession 会按有效档同步）。
 *
 * goose 档必须是**本轮口径**（`findRunGooseMode`）：计划/问答推 `approve`，
 * 其余按用户审批档。以前这里直接 `findGooseMode(审批档)`，于是「切到计划」会把
 * goose 推成 `smart_approve`（或 `auto`），与每轮下发的档打架，
 * `auto` 下甚至会让计划模式的写工具直接执行。
 */
async function syncApprovalForThread(
  threadID: string,
  override?: ApprovalMode
): Promise<void> {
  const id = threadID.trim()
  if (!id) return
  const acpSessionID = findThreadAcpSessionID(id)
  if (!acpSessionID) return
  const handle = await findAcpHandle()
  await syncSessionApprovalMode(handle.connection, acpSessionID, findRunGooseMode(id, undefined, override))
}

export { syncApprovalForThread }
