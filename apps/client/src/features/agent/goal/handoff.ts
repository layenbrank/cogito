/**
 * chat 侧的「开目标 / 交接 / 恢复 / 停」：**本地档案 + agentd 真源**各管一段。
 *
 * 为什么分「开」和「交接」两步：第一轮必须由前台发（用户消息就是 objective，
 * 界面要看到它流式产出）。如果一开目标就 `POST /goal start`，agentd 的规划轮会和
 * 前台这一轮抢同一个 goose 会话，第二轮直接撞 `-32602`，还会把会话重开成另一条。
 * 所以顺序是：**前台跑完第一轮 → 再交给 agentd 接着规划**。
 *
 * 为什么本地档案还要写：审批策略 / 右栏进度是同步读的（`readGoalRun`），
 * agentd 是网络真源。镜像由 `applyGoalSnapshot` 负责保持两边一致。
 *
 * 注意 `startGoalRun` 本身被 automation 复用（它自己驱动轮次），
 * 所以「交给 agentd」只发生在 chat 路径，不能塞进 `startGoalRun`。
 */

import { resumeGoalRun, startGoalRun, stopGoalRun } from '@/features/agent/goal-run'
import type { GoalObjective } from '@/features/agent/goal-run'
import { attachGoalTurns, detachGoalTurns } from '@/features/agent/goal/attach'
import { startAgentdGoal, transitionAgentdGoal } from '@/features/agent/port/goal'

/** 失败只留诊断：agentd 没起来时不该把「发消息」整条链路带崩 */
function report(message: string, error: unknown): void {
  console.warn(`[agent/goal] ${message}:`, error)
}

/** 开一个 chat 目标（只落本地档案）：返回是否把审批档抬成了自动 */
function startChatGoal(
  threadID: string,
  objective: string | GoalObjective,
  budget?: number,
  prompt?: string
): boolean {
  return startGoalRun(threadID, objective, budget, prompt)
}

/**
 * 第一轮结束后把目标交给 agentd：它从规划开始接管后续所有轮次。
 *
 * 调用方负责只在「第一轮正常收尾」时调 —— 用户取消后调会把刚停下的目标又拉起来。
 */
function handoffChatGoal(threadID: string, objective: string, budget?: number): void {
  const id = threadID.trim()
  if (!id || !objective.trim()) return
  void startAgentdGoal(id, {
    objective,
    ...(budget === undefined ? {} : { turnBudget: budget })
  })
    .then(function () {
      // 交接成功就挂订阅：从这一刻起轮次全由 agentd 发，UI 要能看到正文 / 工具卡 / 审批
      attachGoalTurns(id)
    })
    .catch(function (error: unknown) {
      report('agentd 接管目标失败（本地记录仍在，可点「继续」重试）', error)
    })
}

/** 从 paused / exhausted 继续：本地重置轮次，并让 agentd 把目标改回 active */
function resumeChatGoal(threadID: string): boolean {
  const next = resumeGoalRun(threadID)
  if (!next) return false
  const id = threadID.trim()
  void transitionAgentdGoal(id, 'active').catch(function (error: unknown) {
    // agentd 侧没有这个目标（首轮出错没交接 / 纯本地记录 / 已结束）：
    // 直接重新开一个，objective 取本地档案 —— 否则本地 running 了却没有任何驱动方
    report('agentd 恢复目标失败，改为重新接管', error)
    handoffChatGoal(id, next.objective, next.budget)
  })
  return true
}

/** 停一个 chat 目标：本地先落终态（界面立刻响应），再让 agentd 暂停 */
function stopChatGoal(threadID: string): void {
  const id = threadID.trim()
  if (!id) return
  stopGoalRun(id)
  detachGoalTurns(id)
  void transitionAgentdGoal(id, 'paused', 'user_stop').catch(function (error: unknown) {
    // agentd 没有这个目标（本地旧记录 / 已结束）会回 409，按正常情况处理
    report('agentd 暂停目标失败', error)
  })
}

export { handoffChatGoal, resumeChatGoal, startChatGoal, stopChatGoal }
