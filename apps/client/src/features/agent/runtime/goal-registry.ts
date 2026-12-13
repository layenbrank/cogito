/**
 * 目标推进的内存态：派生 `GoalRun` 缓存、推进代数、续跑 prompt、预算订阅者。
 *
 * `plan-store` 的档案仍是唯一持久真相；这里只保存「热路径同步读」所需的镜像，
 * 并让同一份状态可以被测试单独实例化。
 */
import type { GoalRun } from '@/features/agent/goal-run'
import type { GoalRecord } from '@/features/agent/plan-store'

type BudgetListener = () => void

class GoalRegistry {
  private runCache = new WeakMap<GoalRecord, GoalRun>()
  private readonly budgetListeners = new Set<BudgetListener>()
  private readonly advanceGenerations = new Map<string, number>()
  private readonly expectedPrompts = new Map<string, string>()

  getRun(record: GoalRecord): GoalRun | null {
    return this.runCache.get(record) ?? null
  }

  setRun(record: GoalRecord, run: GoalRun): void {
    this.runCache.set(record, run)
  }

  readGeneration(threadID: string): number {
    return this.advanceGenerations.get(threadID) ?? 0
  }

  writeGeneration(threadID: string, generation: number): void {
    this.advanceGenerations.set(threadID, generation)
  }

  getPrompt(threadID: string): string | null {
    return this.expectedPrompts.get(threadID) ?? null
  }

  setPrompt(threadID: string, prompt: string): void {
    this.expectedPrompts.set(threadID, prompt)
  }

  forgetPrompt(threadID: string): void {
    this.expectedPrompts.delete(threadID)
  }

  subscribeBudget(listener: BudgetListener): () => void {
    this.budgetListeners.add(listener)
    return () => {
      this.budgetListeners.delete(listener)
    }
  }

  notifyBudget(): void {
    for (const listener of Array.from(this.budgetListeners)) listener()
  }

  /** 测试 / 切会话：清掉内存镜像（不动 plan-store 的库） */
  reset(): void {
    this.runCache = new WeakMap()
    this.advanceGenerations.clear()
    this.expectedPrompts.clear()
    this.notifyBudget()
  }
}

function createGoalRegistry(): GoalRegistry {
  return new GoalRegistry()
}

export { createGoalRegistry, GoalRegistry }
export type { BudgetListener }
