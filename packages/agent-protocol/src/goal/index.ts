/**
 * 人设 / 权限档 / 目标领域类型（agentd 与前端共享）。
 *
 * 为什么要拆两层：
 * - **人设（persona）** 决定提示词与工具面：执行 / 计划 / 问答 / 目标；
 * - **权限档（approval）** 决定 goose 会话档与审批策略：询问 / 自动 / 只读 / 计划锁写。
 *
 * 以前两者混在一个 `AgentMode` 里（`plan` 同时表示“只读”和“出计划的人设”），
 * 于是「计划模式拒写」只能靠审批回执表达 —— 模型收到的是“用户拒绝”，会放弃取证。
 * 对齐 Claude Code（权限档）与 Copilot（agent persona）后，计划人设直接挂只读工具面，
 * 权限档只负责兜底。
 */

const AGENT_PERSONAS = ['agent', 'plan', 'ask', 'goal'] as const
type AgentPersona = (typeof AGENT_PERSONAS)[number]

const RUN_APPROVAL_MODES = ['ask', 'auto', 'readonly', 'plan'] as const
type RunApprovalMode = (typeof RUN_APPROVAL_MODES)[number]

const GOAL_STATUSES = [
  'active',
  'paused',
  'blocked',
  'usage_limited',
  'budget_limited',
  'complete'
] as const
type GoalStatus = (typeof GOAL_STATUSES)[number]

const GOAL_TASK_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'deferred',
  'blocked'
] as const
type GoalTaskStatus = (typeof GOAL_TASK_STATUSES)[number]

/** 任务清单语义对齐 Copilot ManageTodoList / Codex update_plan：至多一个 in_progress */
interface GoalTask {
  id: string
  title: string
  /** 本轮要发给模型的指令；缺省用 title */
  prompt?: string
  /** 依赖的任务 id：只有全部 completed 才算 ready */
  dependsOn?: readonly string[]
  /** 只作调度提示：可并行时建议交给 subagent，不代表 agentd 会并发开 goose 会话 */
  parallelizable?: boolean
  status: GoalTaskStatus
}

interface GoalSpec {
  /** 用户给的终态，原样带进每轮续跑提示，避免长上下文里漂移 */
  objective: string
  /** 轮次预算（含首轮）；缺省由 agentd 取默认值 */
  turnBudget?: number
  /** token 预算；缺省不设上限 */
  tokenBudget?: number
  /** planner 产出的任务 DAG；没有时按单轮推进 */
  tasks?: readonly GoalTask[]
  /** 附加到目标系统提示的说明（例如自动化任务的工作目录/命令限制） */
  instructions?: string
}

type GoalDecisionType =
  | 'tool_approval'
  | 'plan_gate'
  | 'clarification'
  | 'task_dispatch'
  | 'policy_block'
  | 'turn_termination'

type GoalRiskLevel = 'low' | 'medium' | 'high'
type GoalDecisionOutcome = 'executed' | 'blocked' | 'skipped' | 'deferred'

/**
 * 无人值守决策日志的一条。
 *
 * 关键字段是 `optionsConsidered` 与 `alternativeIfRejected`：用户回来时最需要知道的
 * 不是“做了什么”，而是“当时还能选什么、为什么没选”。`rationale` 必须在决策做出时写入，
 * 不能事后补写。
 */
interface GoalDecision {
  id: string
  threadID: string
  runID: string
  /** 第几轮目标推进（从 1 开始） */
  turnIndex: number
  type: GoalDecisionType
  question: string
  optionsConsidered: readonly string[]
  chosenOption: string
  rationale: string
  riskLevel: GoalRiskLevel
  alternativeIfRejected?: string
  outcome: GoalDecisionOutcome
  createdAt: number
}

function toReadPersona(value: unknown, fallback: AgentPersona = 'agent'): AgentPersona {
  return AGENT_PERSONAS.includes(value as AgentPersona) ? (value as AgentPersona) : fallback
}

function toReadRunApprovalMode(
  value: unknown,
  fallback: RunApprovalMode = 'ask'
): RunApprovalMode {
  return RUN_APPROVAL_MODES.includes(value as RunApprovalMode)
    ? (value as RunApprovalMode)
    : fallback
}

/** 终态：不再自动续跑，也不会被“继续”之外的操作改回 active */
function isGoalTerminal(status: GoalStatus): boolean {
  return (
    status === 'complete' ||
    status === 'blocked' ||
    status === 'usage_limited' ||
    status === 'budget_limited'
  )
}

/** 只有 active 会自动推进；paused / blocked 等需要用户显式继续 */
function isGoalRunning(status: GoalStatus): boolean {
  return status === 'active'
}

/**
 * 从原始输入读一份目标规格。
 *
 * `objective` 必须是非空字符串；预算只接受有限正数；任务缺 id / title 的整条丢弃。
 * 不在这里补默认预算 —— 默认值属于产品策略，留在调用方。
 */
function toReadGoalSpec(input: unknown): GoalSpec | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  const objective = typeof record.objective === 'string' ? record.objective.trim() : ''
  if (objective.length === 0) return null

  const spec: GoalSpec = { objective }
  const turnBudget = toReadPositiveInt(record.turnBudget)
  if (turnBudget !== undefined) spec.turnBudget = turnBudget
  const tokenBudget = toReadPositiveInt(record.tokenBudget)
  if (tokenBudget !== undefined) spec.tokenBudget = tokenBudget
  const tasks = toReadGoalTasks(record.tasks)
  if (tasks.length > 0) spec.tasks = tasks
  if (typeof record.instructions === 'string' && record.instructions.trim()) {
    spec.instructions = record.instructions.trim().slice(0, 16_000)
  }
  return spec
}

function toReadPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

function toReadGoalTasks(value: unknown): GoalTask[] {
  if (!Array.isArray(value)) return []
  const tasks: GoalTask[] = []
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    const title = typeof record.title === 'string' ? record.title.trim() : ''
    if (id.length === 0 || title.length === 0) continue
    const task: GoalTask = {
      id,
      title,
      status: GOAL_TASK_STATUSES.includes(record.status as GoalTaskStatus)
        ? (record.status as GoalTaskStatus)
        : 'pending'
    }
    if (typeof record.prompt === 'string' && record.prompt.trim().length > 0) {
      task.prompt = record.prompt.trim()
    }
    const dependsOn = toReadStringList(record.dependsOn)
    if (dependsOn.length > 0) task.dependsOn = dependsOn
    if (record.parallelizable === true) task.parallelizable = true
    tasks.push(task)
  }
  return tasks
}

function toReadStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text.length > 0) out.push(text)
  }
  return out
}

export type {
  AgentPersona,
  GoalDecision,
  GoalDecisionOutcome,
  GoalDecisionType,
  GoalRiskLevel,
  GoalSpec,
  GoalStatus,
  GoalTask,
  GoalTaskStatus,
  RunApprovalMode
}
export {
  AGENT_PERSONAS,
  GOAL_STATUSES,
  GOAL_TASK_STATUSES,
  RUN_APPROVAL_MODES,
  isGoalRunning,
  isGoalTerminal,
  toReadGoalSpec,
  toReadPersona,
  toReadRunApprovalMode
}
