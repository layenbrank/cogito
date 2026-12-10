/**
 * 一个 UI 会话在内存里的登记：游标、ACP session、正在跑的那一轮，以及工作目录。
 */
import { homeDir } from '@tauri-apps/api/path'
import { exists } from '@tauri-apps/plugin-fs'
import { AGENTD_ROUTES } from '@cogito/agent-runtime/agentd/runs'

import { pickWorkspaceCwd } from '@/features/agent/acp/workspace-cwd'
import { clearSentSystemText, forgetSentSystemText } from '@/features/agent/sent-system-text'
import { callAgentd, callAgentdJson } from '@/features/agent/port/agentd-rpc'
import { findThreadBinding, findWorkspaceFolders } from '@/features/agent/port/session/repository'
import type { ThreadSession } from '@/features/agent/port/session/schema'
import { reportCaught } from '@/utils/exception-report'

const sessionByThread = new Map<string, ThreadSession>()

/** 每个 thread 的事件流序号（恢复订阅时用来续读） */

const seqByThread = new Map<string, number>()

// ── 会话登记 ────────────────────────────────────────────────────────────────

function ensureRecord(threadID: string): ThreadSession {
  const existing = sessionByThread.get(threadID)
  if (existing) return existing
  // 刷新（WebView reload）后模块级的 `seqByThread` 是空的，但库里存着上一轮的游标。
  // 不读它，`runThreadPrompt` 会拿 `after=0` 去订阅 —— agentd 会把整段环形缓冲重放，
  // 里面**上一轮的 `settled` / `error` 事件会被当成本轮的终态**：新一轮立刻「结束」甚至报错。
  const bound = findThreadBinding(threadID)
  const record: ThreadSession = {
    threadID,
    // 会话 id 一并恢复：`bindSession` 每轮都写，库里就是最新值
    sessionID: bound?.acpSessionId ?? null,
    MCPServers: [],
    run: null,
    agentMode: null,
    lastSeq: seqByThread.get(threadID) ?? bound?.lastSeq ?? 0,
    // epoch 与 lastSeq 成对：跨进程（agentd 重启）不再比较 seq
    epoch: bound?.lastEpoch ?? null
  }
  sessionByThread.set(threadID, record)
  return record
}

function findThreadAcpSessionID(threadID: string): string | null {
  return sessionByThread.get(threadID.trim())?.sessionID ?? null
}

function hasThreadSession(threadID: string): boolean {
  const key = threadID.trim()
  if (!key) return false
  if (sessionByThread.get(key)?.sessionID) return true
  // 刷新 / 重开应用后内存表是空的，但库里存着上一轮的 ACP session id ——
  // 以前只看 `Map.has`，于是「有历史但没内存记录」的对话被当成「还没有会话」，
  // 压缩按钮点了只回一句「先发一条消息建立会话」。
  return Boolean(findThreadBinding(key)?.acpSessionId)
}

/**

 * 让 agentd 停掉这个线程上正在跑的那一轮。
 *
 * **只 abort 本地 SSE 是不够的**：agentd 的图还在跑、goose 还在执行工具、checkpoint 还在写。
 * UI 说「已停止」而进程还在动，是最难查的那类不一致。ACP 的 `session/cancel` 是唯一能真正
 * 收住长工具的信号。
 *
 * 幂等：没有活跃轮时 agentd 回 200（`{cancelled:false}`），重复调用无害。
 */

function requestThreadCancel(threadID: string, runID?: string | null): void {
  const key = threadID.trim()
  if (!key) return
  void callAgentd(AGENTD_ROUTES.cancel(key), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // 带上 runID：agentd 只在「当前活跃轮就是它」时才真的取消。
    // 不带的话，停止后立刻重发那一轮会被这条迟到的取消误杀。
    body: JSON.stringify(runID ? { runID } : {})
  }).catch(function (error: unknown) {
    reportCaught('agent.session.cancel', error, 'warning')
  })
}

function clearThreadSessions(): void {
  for (const thread of sessionByThread.values()) {
    thread.run?.controller.abort()
    // 停全部也要告诉 agentd，否则被切走的会话会在后台继续跑完
    requestThreadCancel(thread.threadID)
  }
  sessionByThread.clear()
  seqByThread.clear()
  clearSentSystemText()
}

function closeThreadSession(threadID: string): void {
  const key = threadID.trim()
  const record = sessionByThread.get(key)
  if (!record) return
  record.run?.controller.abort()
  sessionByThread.delete(key)
  seqByThread.delete(key)
  forgetSentSystemText(key)
  // 没有活跃轮时 agentd 返回 200；网络失败也不该抛给调用方
  requestThreadCancel(key)
}

/** 幂等建线程：`thread_id` 就是本地会话 id，agentd 重启后仍能对上 checkpoint。 */

async function ensureThreadSession(threadID: string): Promise<ThreadSession> {
  const key = threadID.trim()
  if (!key) throw new Error('缺少会话 id')
  const record = ensureRecord(key)
  await callAgentdJson<{ thread_id: string }>(AGENTD_ROUTES.threads, {
    method: 'POST',
    body: JSON.stringify({ thread_id: key })
  })
  return record
}

/** 从图状态里补回 sessionId（首轮跑完 / 刷新后都能拿到）。 */

async function refreshSessionID(threadID: string): Promise<string | null> {
  const record = ensureRecord(threadID)
  try {
    const state = await callAgentdJson<{ values?: { sessionId?: unknown } }>(
      AGENTD_ROUTES.state(threadID)
    )
    const value = state.values?.sessionId
    record.sessionID = typeof value === 'string' && value ? value : null
    return record.sessionID
  } catch (error) {
    // 读不到状态就沿用本地记录：首轮刚建时 state 可能还是空的
    console.warn('[agent/session] 读取会话状态失败:', error)
    return record.sessionID
  }
}

/**

 * 会话的工作目录：按**这个会话自己的工作区**取第一个文件夹，没有就退回用户家目录。
 *
 * 不能读全局「当前工作区」指针：多个会话可以同时跑，指针早就指向别人了。
 */

async function findWorkspaceCwd(
  workspaceID: string | null,
  workspacePath?: string | null
): Promise<string> {
  const explicit = workspacePath?.trim()
  if (explicit) {
    if ((await probeWorkspacePath(explicit)) === false) {
      throw new Error(`任务指定的目录已不存在：${explicit}。请到任务表单重新选择目录`)
    }
    return explicit
  }
  return pickWorkspaceCwd(findWorkspaceFolders(workspaceID), probeWorkspacePath, homeDir)
}

async function probeWorkspacePath(path: string): Promise<boolean | null> {
  try {
    return await exists(path)
  } catch (error) {
    console.warn('[agent/session] 探测工作区目录失败，按「无法判断」处理:', path, error)
    return null
  }
}

export {
  clearThreadSessions,
  closeThreadSession,
  ensureRecord,
  ensureThreadSession,
  findThreadAcpSessionID,
  findWorkspaceCwd,
  hasThreadSession,
  refreshSessionID,
  requestThreadCancel,
  seqByThread,
  sessionByThread
}
