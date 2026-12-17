/**
 * agentd 目标面（渲染进程唯一出口）。
 *
 * 目标状态真源在 agentd（见 `docs/decisions/agent-goal-mode.md`）：前端只允许经过这里
 * 读写，不再自己维护"跑到第几轮"。之前那套渲染侧租约已经证明会与真源漂移 ——
 * 刷新 WebView 就断在半路，而模型的一句"完成了"却能直接改写本地状态。
 *
 * 这里只做**形状转换 + 错误透传**，不做重试与缓存：地址/令牌是每次现取的，
 * agentd 重启后 `callAgentdJson` 自己会清缓存并抛「令牌失效」，让上层决定重来。
 */

import type { GoalSpec, GoalStatus, GoalTaskStatus } from '@cogito/agent-protocol/goal'
import { AGENTD_ROUTES } from '@cogito/agent-runtime/agentd/runs'
import type { AgentdGoalPayload } from '@cogito/agent-runtime/agentd/runs'

import { callAgentdJson } from '@/features/agent/transport/agentd-rpc'

/** agentd 的目标快照（`goal` 帧与 HTTP 回包同形） */
type AgentdGoalSnapshot = Omit<AgentdGoalPayload, 'action'>

/** 启动目标时要给 agentd 的东西：objective 必填，预算是上限而不是承诺 */
type AgentGoalStartInput = Pick<
  GoalSpec,
  'objective' | 'turnBudget' | 'tokenBudget' | 'tasks' | 'instructions'
>

function postGoal(
  threadID: string,
  body: Record<string, unknown>
): Promise<AgentdGoalSnapshot> {
  return callAgentdJson<AgentdGoalSnapshot>(AGENTD_ROUTES.goal(threadID), {
    method: 'POST',
    body: JSON.stringify(body)
  })
}

/**
 * 幂等登记线程。
 *
 * 启动目标发生在「这一轮还没发出去」之前（`port/model` 一进来就建目标），
 * 而 agentd 对未登记的线程回 404。不先登记，首次开启目标一定会失败。
 */
function ensureAgentdThread(threadID: string): Promise<unknown> {
  return callAgentdJson(AGENTD_ROUTES.threads, {
    method: 'POST',
    body: JSON.stringify({ thread_id: threadID })
  })
}

/**
 * 读当前目标。
 *
 * 线程还没在 agentd 登记时抛 404 `thread_not_found` —— 不在这里吞成"没有目标"：
 * 那会把「agentd 没起来 / 线程没注册」伪装成「这个会话本来就没目标」，
 * 排查时完全看不出是谁的问题。
 */
function readAgentdGoal(threadID: string): Promise<AgentdGoalSnapshot> {
  return callAgentdJson<AgentdGoalSnapshot>(AGENTD_ROUTES.goal(threadID))
}

/**
 * 启动一个目标，agentd 随即自己驱动：规划 → 逐条任务 → 收尾审计。
 *
 * `runID` 必须由调用方生成并带着：它是这次目标的**归属凭据**，
 * 旧轮的迟到回调（工具调用 / 事件）只有对得上才允许改状态。
 */
function startAgentdGoal(threadID: string, input: AgentGoalStartInput): Promise<AgentdGoalSnapshot> {
  const spec: Record<string, unknown> = { objective: input.objective }
  if (input.turnBudget !== undefined) spec.turnBudget = input.turnBudget
  if (input.tokenBudget !== undefined) spec.tokenBudget = input.tokenBudget
  if (input.tasks && input.tasks.length > 0) spec.tasks = input.tasks
  if (input.instructions && input.instructions.trim()) spec.instructions = input.instructions
  return ensureAgentdThread(threadID).then(function () {
    return postGoal(threadID, { action: 'start', runID: crypto.randomUUID(), spec })
  })
}

/** 状态迁移（暂停 / 恢复 / 清成阻塞）；`runID` 缺省时 agentd 用当前目标的 */
function transitionAgentdGoal(
  threadID: string,
  status: GoalStatus,
  reason?: string
): Promise<AgentdGoalSnapshot> {
  const body: Record<string, unknown> = { action: 'transition', status }
  if (reason) body.reason = reason
  return postGoal(threadID, body)
}

/** 单条任务的进度（用户手动标记 / 审计 UI 用） */
function setAgentdGoalTask(
  threadID: string,
  taskID: string,
  status: GoalTaskStatus
): Promise<AgentdGoalSnapshot> {
  return postGoal(threadID, { action: 'task', taskID, status })
}

/** 清空目标（不传 `transition`：clear 是删除，不是一种状态） */
function clearAgentdGoal(threadID: string): Promise<AgentdGoalSnapshot> {
  return postGoal(threadID, { action: 'clear' })
}

export {
  clearAgentdGoal,
  readAgentdGoal,
  setAgentdGoalTask,
  startAgentdGoal,
  transitionAgentdGoal
}
export type { AgentGoalStartInput, AgentdGoalSnapshot }
