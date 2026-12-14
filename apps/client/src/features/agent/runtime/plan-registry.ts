/**
 * 计划 / 目标档案的内存态：两份 cache、落库快照、待写队列与 flush 定时器。
 *
 * 拆分动机与 `history` 一致：`plan-store` 原本把 6 张 Map + 定时器 + 订阅者摊在
 * 模块级，切会话 / 测试时只能靠 `resetPlanStore()` 一把清。registry 让这份状态
 * 可实例化，落库实现（IPC + 回滚）由 `plan-store` 通过 `bindFlush` 注入。
 */
import type { GoalRecord, PlanRecord } from '@/features/agent/plan'

type FlushOp = 'write' | 'remove'
type PlanListener = () => void

/** 同一会话连续写合并窗口：400ms 足够把「状态 + 进度 + 时间戳」并成一次 IPC */
const FLUSH_DELAY_MS = 400

class PlanRegistry {
  readonly plans = new Map<string, PlanRecord>()
  readonly goals = new Map<string, GoalRecord>()
  /** 上一次确认已落库的快照：IPC 失败时回滚到它 */
  readonly persistedPlans = new Map<string, PlanRecord>()
  readonly persistedGoals = new Map<string, GoalRecord>()
  readonly pendingPlans = new Map<string, FlushOp>()
  readonly pendingGoals = new Map<string, FlushOp>()

  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushWork: (() => Promise<void>) | null = null
  private readonly listeners = new Set<PlanListener>()

  /** 落库实现由 `plan-store` 注入（registry 不做 IO） */
  bindFlush(work: () => Promise<void>): void {
    this.flushWork = work
  }

  notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  subscribe(listener: PlanListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  schedulePlan(threadID: string, op: FlushOp): void {
    this.pendingPlans.set(threadID, op)
    this.scheduleFlush()
  }

  scheduleGoal(threadID: string, op: FlushOp): void {
    this.pendingGoals.set(threadID, op)
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer)
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushWork?.()
    }, FLUSH_DELAY_MS)
  }

  /** 立即落库全部待写项；定时器一并取消（测试 / 关闭前排空） */
  async flushPending(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    await this.flushWork?.()
  }

  /** 取走待写批次（交给 `plan-store` 逐项持久化） */
  takePending(): { plans: Array<[string, FlushOp]>; goals: Array<[string, FlushOp]> } {
    const plans = [...this.pendingPlans]
    const goals = [...this.pendingGoals]
    this.pendingPlans.clear()
    this.pendingGoals.clear()
    return { plans, goals }
  }

  /** 测试 / 切会话：清空 cache、快照、待写队列与定时器（不动数据库） */
  reset(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.plans.clear()
    this.goals.clear()
    this.persistedPlans.clear()
    this.persistedGoals.clear()
    this.pendingPlans.clear()
    this.pendingGoals.clear()
  }
}

function createPlanRegistry(): PlanRegistry {
  return new PlanRegistry()
}

export { createPlanRegistry, FLUSH_DELAY_MS, PlanRegistry }
export type { FlushOp, PlanListener }
