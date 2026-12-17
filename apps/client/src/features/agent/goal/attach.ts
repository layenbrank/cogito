/**
 * 目标轮次接入：agentd 自己驱动的那几轮，客户端要**看得见**。
 *
 * ## 为什么需要这一层
 *
 * agentd 的 goal loop 用 `executeRun` 跑轮次，事件只进 agentd 的事件日志 ——
 * 而客户端的事件订阅（`resumeThreadRun`）平时只活在「自己发的那一轮」里。
 * 目标交接之后会话里没有任何前台轮，于是正文、工具卡、审批请求都不会到 UI，
 * 历史也不会落客户端 SQLite（刷新就没了）。
 *
 * 所以这里把「agentd 正在跑的目标轮」当成**后台轮**接进来：
 * 复用既有 `ensureBackgroundTurn` + `resumeThreadRun` —— 它们已经负责
 * 事件缓冲、历史双写、终态钩子（`onBackgroundTurnFinished`），不需要第二套。
 *
 * ## 形状
 *
 * ```
 * while (目标仍 active) {
 *   挂上后台泵（订阅 agentd 事件流，只读不发起轮次）
 *   跟到终态 → 目标若还在跑，继续跟下一轮
 * }
 * ```
 *
 * 目标转终态 / 用户停止 → `detachGoalTurns` 把泵 aborted，循环退出。
 */

import type { ChatStreamEvent } from '@cogito/chat/ports'
import {
  abortBackgroundTurn,
  ensureBackgroundTurn,
  followBackgroundTurn,
  isTerminalEvent,
  onBackgroundTurnFinished
} from '@/features/agent/run/background-turn'
import { readGoalRun } from '@/features/agent/goal-run'
import { requestGoalRefresh } from '@/features/agent/goal/refresh'

/**
 * 订阅函数由 `port/session/index.ts` 在启动装配时注入（它就是 `resumeThreadRun`）。
 *
 * 不直接 import：`session.ts` 需要 import 本模块来在 `goal` 帧上挂/摘泵，
 * 反向 import 会成环。注入点只有一个，且缺省时安全 no-op。
 */
type GoalResume = (threadID: string, signal?: AbortSignal) => AsyncIterable<ChatStreamEvent>

let resumeHook: GoalResume | null = null

/** 两轮之间留一点间隔：终态刚写完就重订阅会让事件流空转 */
const ATTACH_RETRY_MS = 400

function bindGoalResume(resume: GoalResume): void {
  resumeHook = resume
}

interface Attachment {
  stopped: boolean
}

const attachments = new Map<string, Attachment>()

/**
 * 曾经挂过订阅的线程：轮次终态时据此决定要不要请 UI 刷新。
 *
 * 只在挂载时加、不在摘除时删 —— 摘除往往就发生在「最后一轮刚结束」那一刻，
 * 那时正是最需要刷新的一次。集合规模上限就是用户访问过的目标会话数，可以接受。
 */
const watched = new Set<string>()

function hasAttachment(threadID: string): boolean {
  return attachments.has(threadID.trim())
}

/**
 * 挂上目标轮次的订阅（幂等）。
 *
 * 目标不活跃、没有订阅函数、或已经挂着时直接返回 —— 调用方可以放心地
 * 在每一帧 `goal` 上调用。
 */
function attachGoalTurns(threadID: string): void {
  const id = threadID.trim()
  if (!id) return
  if (attachments.has(id)) return
  const resume = resumeHook
  if (!resume) return
  // 本地镜像是同步真源：目标已 pause/done 时不该白白挂一条 60 分钟的订阅
  if (!readGoalRun(id)) return

  const job: Attachment = { stopped: false }
  attachments.set(id, job)
  watched.add(id)
  void followGoalTurns(id, job, resume)
    .catch(function (error: unknown) {
      console.warn(`[agent/goal] 目标轮次订阅异常（thread=${id}）：`, error)
    })
    .finally(function () {
      if (attachments.get(id) === job) attachments.delete(id)
    })
}

/** 摘掉订阅并中止后台泵：目标结束 / 用户停止 / 切换会话时调 */
function detachGoalTurns(threadID: string): void {
  const id = threadID.trim()
  const job = attachments.get(id)
  if (!job) return
  job.stopped = true
  attachments.delete(id)
  void abortBackgroundTurn(id)
}

async function followGoalTurns(
  threadID: string,
  job: Attachment,
  resume: GoalResume
): Promise<void> {
  while (!job.stopped && readGoalRun(threadID)) {
    // 泵只订阅、不发起轮次：`resume` 拿到的是既有事件流（`resumeThreadRun`）
    await ensureBackgroundTurn(threadID, function (signal) {
      return resume(threadID, signal)
    })
    for await (const event of followBackgroundTurn(threadID, undefined)) {
      if (job.stopped) return
      if (isTerminalEvent(event)) break
    }
    if (job.stopped) return
    // 终态已落历史（`onBackgroundTurnFinished` 在落库之后才触发）；目标还在跑就跟下一轮
    await new Promise<void>(function (resolve) {
      setTimeout(resolve, ATTACH_RETRY_MS)
    })
  }
}

/**
 * 每轮终态后请界面重读历史。
 *
 * 目标轮不进 assistant-ui 运行时（没有前台那一轮），正文只有经过
 * 「泵落库 → 重读」才会出现。代价是逐轮刷新而不是逐 token；
 * 要真正的流式得改成常驻消费事件流，属于后续工作。
 */
onBackgroundTurnFinished(function (turn) {
  if (!watched.has(turn.threadID)) return
  requestGoalRefresh(turn.threadID)
})

export { attachGoalTurns, bindGoalResume, detachGoalTurns, hasAttachment }
export type { GoalResume }
