/**
 * 目标状态真源（agentd）。
 *
 * 目标不再是渲染进程里的 `agent_goal` 表 + 一堆租约：
 * - `goal_runs`：每个线程一条，记录 objective / 预算 / 已用轮次与 token / 状态；
 * - `goal_tasks`：planner 产出的任务 DAG（含 `dependsOn` / `parallelizable` / `deferred`）；
 * - `goal_decision_keys`：决策日志的**幂等键**（真正的审计行落在客户端 SQLite，
 *   agentd.db 按仓库约定可整份重置，不适合放审计）。
 *
 * 状态机 6 态对齐 Codex：active / paused / blocked / usage_limited / budget_limited / complete。
 * 轮次耗尽与 token 耗尽都落到 `budget_limited`，具体原因记在 `termination_reason`
 * （`turn_exhausted` / `token_budget`），避免为一个“用完了”造两个状态。
 */
import type { GoalSpec, GoalStatus, GoalTask, GoalTaskStatus } from '@cogito/agent-protocol/goal'
import { GOAL_STATUSES, GOAL_TASK_STATUSES } from '@cogito/agent-protocol/goal'

import type { AgentdDb } from '@/infrastructure/db'
import { withTransaction } from '@/infrastructure/db/transaction'

interface GoalRecord {
  threadID: string
  runID: string
  objective: string
  status: GoalStatus
  turnBudget: number | null
  tokenBudget: number | null
  instructions: string | null
  turnsUsed: number
  tokensUsed: number
  terminationReason: string | null
  createdAt: number
  updatedAt: number
}

interface GoalSnapshot {
  goal: GoalRecord | null
  tasks: GoalTask[]
}

interface GoalStartInput {
  threadID: string
  runID: string
  spec: GoalSpec
  now?: number
}

interface GoalRow {
  thread_id: string
  run_id: string
  objective: string
  status: string
  turn_budget: number | null
  token_budget: number | null
  turns_used: number
  tokens_used: number
  termination_reason: string | null
  created_at: number
  updated_at: number
}

interface TaskRow {
  task_id: string
  title: string
  prompt: string | null
  depends_on: string
  parallelizable: number
  status: string
  ordinal: number
}

function toReadStatus(value: string): GoalStatus {
  return GOAL_STATUSES.includes(value as GoalStatus) ? (value as GoalStatus) : 'active'
}

function toReadTaskStatus(value: string): GoalTaskStatus {
  return GOAL_TASK_STATUSES.includes(value as GoalTaskStatus)
    ? (value as GoalTaskStatus)
    : 'pending'
}

function toGoalRecord(row: GoalRow, instructions: string | null = null): GoalRecord {
  return {
    threadID: row.thread_id,
    runID: row.run_id,
    objective: row.objective,
    status: toReadStatus(row.status),
    turnBudget: row.turn_budget,
    tokenBudget: row.token_budget,
    instructions,
    turnsUsed: Number(row.turns_used),
    tokensUsed: Number(row.tokens_used),
    terminationReason: row.termination_reason,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  }
}

function parseDependsOn(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(function (item): item is string {
      return typeof item === 'string' && item.length > 0
    })
  } catch {
    return []
  }
}

function toGoalTask(row: TaskRow): GoalTask {
  const task: GoalTask = {
    id: row.task_id,
    title: row.title,
    status: toReadTaskStatus(row.status)
  }
  if (row.prompt !== null && row.prompt.length > 0) task.prompt = row.prompt
  const dependsOn = parseDependsOn(row.depends_on)
  if (dependsOn.length > 0) task.dependsOn = dependsOn
  if (row.parallelizable === 1) task.parallelizable = true
  return task
}

class GoalStore {
  private readonly db: AgentdDb

  constructor(db: AgentdDb) {
    this.db = db
  }

  read(threadID: string): GoalSnapshot {
    const key = threadID.trim()
    if (!key) return { goal: null, tasks: [] }
    const row = this.db.get<GoalRow>('SELECT * FROM goal_runs WHERE thread_id = ?', key)
    if (!row) return { goal: null, tasks: [] }
    const meta = this.db.get<{ instructions: string | null }>(
      'SELECT instructions FROM goal_run_meta WHERE thread_id = ?',
      key
    )
    const goal = toGoalRecord(row, meta?.instructions ?? null)
    return { goal, tasks: this.readTasks(key, goal.runID) }
  }

  readGoal(threadID: string): GoalRecord | null {
    return this.read(threadID).goal
  }

  /** 新目标（或重置同线程的旧目标）：计数归零、任务整份替换 */
  start(input: GoalStartInput): GoalRecord {
    const now = input.now ?? Date.now()
    const threadID = input.threadID.trim()
    if (!threadID) throw new Error('GoalStore.start 缺少 threadID')
    const runID = input.runID.trim()
    if (!runID) throw new Error('GoalStore.start 缺少 runID')
    const objective = input.spec.objective.trim()
    if (!objective) throw new Error('GoalStore.start 缺少 objective')

    // upsert + 整份替换任务必须同生同死（见 `infrastructure/db/transaction`）
    withTransaction(
      this.db,
      function (this: GoalStore) {
        this.db.run(
        `INSERT INTO goal_runs (
           thread_id, run_id, objective, status,
           turn_budget, token_budget, turns_used, tokens_used,
           termination_reason, created_at, updated_at
         ) VALUES (?, ?, ?, 'active', ?, ?, 0, 0, NULL, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           run_id = excluded.run_id,
           objective = excluded.objective,
           status = 'active',
           turn_budget = excluded.turn_budget,
           token_budget = excluded.token_budget,
           turns_used = 0,
           tokens_used = 0,
           termination_reason = NULL,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
        threadID,
        runID,
        objective,
        input.spec.turnBudget ?? null,
        input.spec.tokenBudget ?? null,
        now,
        now
      )
        this.db.run(
          `INSERT INTO goal_run_meta (thread_id, run_id, instructions, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET
             run_id = excluded.run_id,
             instructions = excluded.instructions,
             updated_at = excluded.updated_at`,
          threadID,
          runID,
          input.spec.instructions ?? null,
          now
        )
        this.writeTasks(threadID, runID, input.spec.tasks ?? [], now)
      }.bind(this)
    )
    const record = this.readGoal(threadID)
    if (!record) throw new Error('GoalStore.start 写入后读不到目标')
    return record
  }

  setTasks(threadID: string, runID: string, tasks: readonly GoalTask[], now = Date.now()): void {
    // DELETE + N 条 INSERT：中途失败不能留下「删了旧的、只写了一半新的」
    withTransaction(
      this.db,
      function (this: GoalStore) {
        this.writeTasks(threadID, runID, tasks, now)
      }.bind(this)
    )
  }

  /** 任务整份替换的裸写入：**调用方负责包事务**（`withTransaction` 不能嵌套） */
  private writeTasks(
    threadID: string,
    runID: string,
    tasks: readonly GoalTask[],
    now: number
  ): void {
    const key = threadID.trim()
    const db = this.db
    db.run('DELETE FROM goal_tasks WHERE thread_id = ?', key)
    tasks.forEach(function (task, index) {
      db.run(
        `INSERT INTO goal_tasks (
           thread_id, run_id, task_id, title, prompt,
           depends_on, parallelizable, status, ordinal, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        key,
        runID,
        task.id,
        task.title,
        task.prompt ?? null,
        JSON.stringify(task.dependsOn ?? []),
        task.parallelizable === true ? 1 : 0,
        task.status,
        index,
        now
      )
    })
  }

  setTaskStatus(
    threadID: string,
    runID: string,
    taskID: string,
    status: GoalTaskStatus,
    now = Date.now()
  ): boolean {
    const changes = this.db.runChanges(
      'UPDATE goal_tasks SET status = ?, updated_at = ? WHERE thread_id = ? AND run_id = ? AND task_id = ?',
      status,
      now,
      threadID.trim(),
      runID,
      taskID
    )
    return changes > 0
  }

  /**
   * 状态迁移。终态只能被用户显式恢复成 `active`；`active` 可以转去任何状态。
   * `runID` 不匹配（上一轮的目标已被新目标取代）返回 null。
   */
  transition(
    threadID: string,
    runID: string,
    next: GoalStatus,
    reason: string | null = null,
    now = Date.now()
  ): GoalRecord | null {
    const current = this.readGoal(threadID)
    if (!current || current.runID !== runID) return null
    if (current.status === next) return current
    if (next !== 'active' && current.status !== 'active') return null

    this.db.run(
      'UPDATE goal_runs SET status = ?, termination_reason = ?, updated_at = ? WHERE thread_id = ?',
      next,
      next === 'active' ? null : reason,
      now,
      threadID.trim()
    )
    return this.readGoal(threadID)
  }

  /**
   * 记一轮：轮次 +1、token 累加，并在 `active` 时检查两种预算。
   *
   * 重试不在这里 —— 调用方只在一轮真正“目标推进”结束时调一次；工具级重试不该耗轮次。
   */
  recordTurn(
    threadID: string,
    runID: string,
    tokens: number,
    now = Date.now()
  ): GoalRecord | null {
    const current = this.readGoal(threadID)
    if (!current || current.runID !== runID) return null

    const turnsUsed = current.turnsUsed + 1
    const tokensUsed = current.tokensUsed + Math.max(0, Math.floor(tokens))
    let status = current.status
    let reason = current.terminationReason
    if (status === 'active') {
      if (current.tokenBudget !== null && tokensUsed >= current.tokenBudget) {
        status = 'budget_limited'
        reason = 'token_budget'
      } else if (current.turnBudget !== null && turnsUsed >= current.turnBudget) {
        status = 'budget_limited'
        reason = 'turn_exhausted'
      }
    }

    this.db.run(
      `UPDATE goal_runs
          SET turns_used = ?, tokens_used = ?, status = ?, termination_reason = ?, updated_at = ?
        WHERE thread_id = ?`,
      turnsUsed,
      tokensUsed,
      status,
      reason,
      now,
      threadID.trim()
    )
    return this.readGoal(threadID)
  }

  /** 决策幂等键：同一条决策重复上报只认第一次。真正的审计行在客户端 SQLite。 */
  recordDecisionKey(decisionID: string, threadID: string, runID: string, now = Date.now()): boolean {
    const changes = this.db.runChanges(
      'INSERT OR IGNORE INTO goal_decision_keys (decision_id, thread_id, run_id, created_at) VALUES (?, ?, ?, ?)',
      decisionID,
      threadID.trim(),
      runID,
      now
    )
    return changes > 0
  }

  clear(threadID: string): void {
    const key = threadID.trim()
    // 三张表一起删：中途失败会留下指向已删目标的孤儿任务行
    withTransaction(
      this.db,
      function (this: GoalStore) {
        this.db.run('DELETE FROM goal_tasks WHERE thread_id = ?', key)
        this.db.run('DELETE FROM goal_decision_keys WHERE thread_id = ?', key)
        this.db.run('DELETE FROM goal_run_meta WHERE thread_id = ?', key)
        this.db.run('DELETE FROM goal_runs WHERE thread_id = ?', key)
      }.bind(this)
    )
  }

  private readTasks(threadID: string, runID: string): GoalTask[] {
    const rows = this.db.all<TaskRow>(
      'SELECT task_id, title, prompt, depends_on, parallelizable, status, ordinal FROM goal_tasks WHERE thread_id = ? AND run_id = ? ORDER BY ordinal ASC',
      threadID,
      runID
    )
    return rows.map(toGoalTask)
  }
}

export { GoalStore }
export type { GoalRecord, GoalSnapshot, GoalStartInput }
