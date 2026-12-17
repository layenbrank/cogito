/**
 * 目标驱动循环（agentd 侧）。
 *
 * 一次 `/threads/:id/goal {action:'start'}` 之后由这里**连续**跑多轮 goose turn：
 *
 * ```
 * 规划 → 逐条任务执行 → 收尾审计 → 结束
 * ```
 *
 * 几个刻意的取舍：
 * - **串行**：只有一个 goose 会话，两轮并行必撞 `-32602`（同 session 已有活跃轮）；
 * - **完成/阻塞由模型的工具调用决定**（`cogito_goal_update`），这里只轮询状态，
 *   不去解析「模型说它做完了」这类文本 —— 文本判定是误报的主要来源；
 * - **被打断就暂停**：用户插话会 abort 当前轮，此时不能判 block，否则目标永远卡死；
 * - **审计只做一次**：模型不回应完成信号时，再问一遍还不答就落 `paused`，
 *   不能让循环靠「再问一次」无限拖延。
 */

import type { GoalSpec, GoalTask } from '@cogito/agent-protocol/goal'
import { isGoalRunning } from '@cogito/agent-protocol/goal'

import { classifyRunFailure, toErrorExcerpt } from '@/domain/failure'
import type { GoalRecord, GoalSnapshot, GoalStore } from '@/infrastructure/db/goal-store'
import {
  buildAuditPrompt,
  buildGoalSystemText,
  buildPlanPrompt,
  buildTaskPrompt
} from '@/goal/prompts'
import { parseGoalPlan, selectNextTask } from '@/goal/tasks'

/**
 * 单个目标的循环上限（不是预算，只是防跑飞）：每次迭代最多跑一轮 turn，
 * 真正的上限是 `turnBudget`；这个值兜住「状态机不前进」的病态情况。
 */
const MAX_GOAL_STEPS = 64

interface GoalTurnInput {
  threadID: string
  runID: string
  prompt: string
  systemText: string
}

interface GoalTurnResult {
  status: 'success' | 'error'
  message?: string
}

interface GoalLoopOptions {
  goals: GoalStore
  /** 跑一轮 goose（agent-server 注入：它才有 `executeRun` / 写者租约） */
  turn(input: GoalTurnInput): Promise<GoalTurnResult>
  /** 读这一轮的正文（plan 阶段要靠它解析清单） */
  readReply(threadID: string): Promise<string>
  /** 目标发生变化 → 广播 `goal` 帧 */
  emit(threadID: string, action: string): void
  logEvent?: ((name: string, fields?: Record<string, unknown>) => void) | null
}

interface Job {
  cancelled: boolean
}

/**
 * token 估算：`recordTurn` 需要一个 token 数，而 agentd 没有权威的来源。
 *
 * goose 的 `usage_update` 只带上下文占用（`used` / `size`），不是本轮消耗；
 * 拿它累加会把预算算飞。这里用「字符数 / 2」的粗估（中英混排的常见比值），
 * 只在 `tokenBudget` 被显式设置时才有意义 —— 它是**刹车**，不是账本。
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2)
}

function toSpec(goal: GoalRecord): GoalSpec {
  const spec: GoalSpec = { objective: goal.objective }
  if (goal.turnBudget !== null) spec.turnBudget = goal.turnBudget
  if (goal.tokenBudget !== null) spec.tokenBudget = goal.tokenBudget
  return spec
}

/**
 * 目标驱动循环：规划 → 选任务 → 执行 → 审计，直到终态 / 预算用尽 / 用户停。
 *
 * 每个 thread 一条 `Job`：`start` 重入时直接返回，避免同一目标被两条循环同时推进
 * （两边的状态迁移会互相覆盖）。
 */
class GoalLoop {
  private readonly options: GoalLoopOptions
  private readonly jobs = new Map<string, Job>()

  constructor(options: GoalLoopOptions) {
    this.options = options
  }

  /** 开始驱动；同一线程已在驱动时直接返回（不叠加第二条循环） */
  start(threadID: string, runID: string): void {
    if (!threadID || !runID) return
    const jobs = this.jobs
    if (jobs.has(threadID)) return
    const options = this.options
    const job: Job = { cancelled: false }
    jobs.set(threadID, job)
    const running = this.drive(threadID, runID, job).catch(function (error: unknown) {
      console.error(`[agentd] 目标驱动异常（thread=${threadID}）：${String(error)}`)
      options.goals.transition(threadID, runID, 'blocked', toErrorExcerpt(String(error)))
      options.emit(threadID, 'transition')
    })
    void running.finally(function () {
      if (jobs.get(threadID) === job) jobs.delete(threadID)
    })
  }

  /** 停止驱动：不再开始新的 turn（在飞的那轮由调用方 abort） */
  stop(threadID: string): void {
    const job = this.jobs.get(threadID)
    if (job) job.cancelled = true
  }

  isDriving(threadID: string): boolean {
    return this.jobs.has(threadID)
  }

  /** 关停 / 单测用：等所有驱动退出 */
  async idle(): Promise<void> {
    // 循环是链式的：`start` 里没保留 promise，这里只是让测试有个等待点
    while (this.jobs.size > 0) {
      await new Promise(function (resolve) {
        setTimeout(resolve, 10)
      })
    }
  }

  private async turnOnce(
    threadID: string,
    runID: string,
    prompt: string,
    systemText: string
  ): Promise<{ reply: string } | null> {
    const options = this.options
    const result = await options.turn({ threadID, runID, prompt, systemText })
    if (result.status === 'error') {
      const message = result.message ?? ''
      if (classifyRunFailure(message) === 'cancelled') {
        // 用户插话 / 主动停止：不判 block，留给用户决定要不要继续
        options.goals.transition(threadID, runID, 'paused', 'preempted')
        options.emit(threadID, 'transition')
        options.logEvent?.('goal.turn_cancelled', { threadID, runID })
        return null
      }
      options.goals.transition(threadID, runID, 'blocked', toErrorExcerpt(message))
      options.emit(threadID, 'transition')
      options.logEvent?.('goal.turn_failed', {
        threadID,
        runID,
        errorKind: classifyRunFailure(message),
        error: toErrorExcerpt(message)
      })
      return null
    }
    const reply = await options.readReply(threadID)
    const record = options.goals.recordTurn(threadID, runID, estimateTokens(prompt + reply))
    // 预算刚好用尽：状态已落 budget_limited，下一轮迭代自然退出，但要通知前端
    if (record && !isGoalRunning(record.status)) options.emit(threadID, 'transition')
    return { reply }
  }

  /** 状态已不在 active（模型 / 用户改的）：广播一次并退出 */
  private finish(threadID: string, snapshot: GoalSnapshot): void {
    const options = this.options
    options.emit(threadID, 'transition')
    options.logEvent?.('goal.settled', {
      threadID,
      status: snapshot.goal?.status ?? 'none',
      reason: snapshot.goal?.terminationReason ?? ''
    })
  }

  private async drive(threadID: string, runID: string, job: Job): Promise<void> {
    const options = this.options
    options.logEvent?.('goal.started', { threadID, runID })
    for (let step = 0; step < MAX_GOAL_STEPS; step++) {
      if (job.cancelled) return
      const snapshot = options.goals.read(threadID)
      const goal = snapshot.goal
      // 被新目标取代（或被 clear）：立即收手，别去改别人的状态机
      if (!goal || goal.runID !== runID) return
      if (!isGoalRunning(goal.status)) {
        this.finish(threadID, snapshot)
        return
      }
      const spec = toSpec(goal)
      const baseSystemText = buildGoalSystemText(spec)
      const systemText = goal.instructions
        ? `${baseSystemText}\n\n${goal.instructions}`
        : baseSystemText

      // 1. 还没清单：先规划
      if (snapshot.tasks.length === 0) {
        const planned = await this.turnOnce(threadID, runID, buildPlanPrompt(spec), systemText)
        if (!planned) return
        const parsed = parseGoalPlan(planned.reply)
        if (parsed) {
          options.goals.setTasks(threadID, runID, parsed.tasks)
          options.logEvent?.('goal.planned', {
            threadID,
            runID,
            source: parsed.source,
            tasks: parsed.tasks.length
          })
        } else {
          // 解析不出清单：不判死，整件事当一条任务继续推（模型通常照样能干完）
          const fallback: GoalTask[] = [
            { id: 't1', title: goal.objective.slice(0, 200), status: 'pending' }
          ]
          options.goals.setTasks(threadID, runID, fallback)
          options.logEvent?.('goal.plan_unparsed', { threadID, runID })
        }
        options.emit(threadID, 'task')
        continue
      }

      // 2. 选下一个可跑的任务
      const selection = selectNextTask(snapshot.tasks)
      if (!selection.ready) {
        if (selection.deadlocked.length > 0) {
          // 依赖 id 不存在 / 依赖已 blocked：再跑也解不开，直接落 blocked 并说明
          for (const task of selection.deadlocked) {
            options.goals.setTaskStatus(threadID, runID, task.id, 'blocked')
          }
          options.emit(threadID, 'task')
          options.goals.transition(threadID, runID, 'blocked', 'dependency_deadlock')
          options.emit(threadID, 'transition')
          return
        }
        // 3. 没有可跑的、也没有死锁 → 收尾审计（只做一次）
        const audited = snapshot.tasks.every(function (task) {
          return task.status === 'completed' || task.status === 'deferred'
        })
        if (!audited) {
          // 剩下的都是 in_progress / blocked：状态机不前进，别再问
          options.goals.transition(threadID, runID, 'blocked', 'task_state_stuck')
          options.emit(threadID, 'transition')
          return
        }
        const audit = await this.turnOnce(
          threadID,
          runID,
          buildAuditPrompt(spec, snapshot.tasks),
          systemText
        )
        if (!audit) return
        const after = options.goals.read(threadID)
        if (after.goal && after.goal.runID === runID && isGoalRunning(after.goal.status)) {
          // 审计轮问过了仍然没有完成信号：落 paused，等用户判断
          options.goals.transition(threadID, runID, 'paused', 'audit_no_signal')
        }
        options.emit(threadID, 'transition')
        return
      }

      // 4. 执行这个任务
      const ready = selection.ready
      options.goals.setTaskStatus(threadID, runID, ready.id, 'in_progress')
      options.emit(threadID, 'task')
      const done = snapshot.tasks
        .filter(function (task) {
          return task.status === 'completed'
        })
        .map(function (task) {
          return task.title
        })
      const executed = await this.turnOnce(
        threadID,
        runID,
        buildTaskPrompt({
          spec,
          task: ready,
          index: snapshot.tasks.indexOf(ready) + 1,
          total: snapshot.tasks.length,
          done
        }),
        systemText
      )
      if (!executed) return
      const after = options.goals.read(threadID)
      const afterGoal = after.goal
      if (afterGoal && afterGoal.runID === runID && !isGoalRunning(afterGoal.status)) {
        // 模型在轮内给了终态：当前任务按结局收尾，循环到此为止
        const finalStatus = afterGoal.status === 'complete' ? 'completed' : 'blocked'
        options.goals.setTaskStatus(threadID, runID, ready.id, finalStatus)
        options.emit(threadID, 'task')
        this.finish(threadID, after)
        return
      }
      options.goals.setTaskStatus(threadID, runID, ready.id, 'completed')
      options.emit(threadID, 'task')
    }
    // 步数用尽（病态情况）：落 paused，别把目标永远挂在 active
    const last = options.goals.read(threadID)
    if (last.goal && last.goal.runID === runID && isGoalRunning(last.goal.status)) {
      options.goals.transition(threadID, runID, 'paused', 'loop_exhausted')
      options.emit(threadID, 'transition')
    }
  }
}

export { MAX_GOAL_STEPS, GoalLoop, estimateTokens }
export type { GoalLoopOptions, GoalTurnInput, GoalTurnResult }
