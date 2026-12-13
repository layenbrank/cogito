/**
 * 后台回合登记表：threadID → 在飞/刚结束的一轮，以及「回合结束」订阅者。
 *
 * 与 `SessionRuntime` 的关系：registry 是纯容器，不碰 IO、不决定取消；由 runtime
 * （或测试）持有一个实例。后台泵、历史适配器、目标续跑都通过它拿同一份登记。
 */
import type { BackgroundTurn } from '@/features/agent/acp/background-turn'

type TurnFinishedHook = (turn: BackgroundTurn) => void | Promise<void>
type TurnPersister = (turn: BackgroundTurn) => void | Promise<void>

class TurnRegistry {
  readonly turns = new Map<string, BackgroundTurn>()
  private readonly finishedHooks = new Set<TurnFinishedHook>()
  private persister: TurnPersister | null = null

  get size(): number {
    return this.turns.size
  }

  find(threadID: string): BackgroundTurn | null {
    return this.turns.get(threadID) ?? null
  }

  has(threadID: string): boolean {
    return this.turns.has(threadID)
  }

  set(turn: BackgroundTurn): void {
    this.turns.set(turn.threadID, turn)
  }

  delete(threadID: string): void {
    this.turns.delete(threadID)
  }

  /** 只在「登记的还是这一轮」时删除，避免旧回合的延迟清理误删新一轮 */
  deleteIf(turn: BackgroundTurn): boolean {
    if (this.turns.get(turn.threadID) !== turn) return false
    this.turns.delete(turn.threadID)
    return true
  }

  keys(): string[] {
    return [...this.turns.keys()]
  }

  values(): IterableIterator<BackgroundTurn> {
    return this.turns.values()
  }

  /** 测试 / 清理：丢掉全部登记（不 abort；调用方自行 cancel） */
  clear(): void {
    this.turns.clear()
  }

  /** 历史补写器：由 `port/thread-history` 在启动时登记；新回合建泵时快照一份 */
  bindPersister(next: TurnPersister | null): void {
    this.persister = next
  }

  getPersister(): TurnPersister | null {
    return this.persister
  }

  subscribeFinished(hook: TurnFinishedHook): () => void {    this.finishedHooks.add(hook)
    return () => {
      this.finishedHooks.delete(hook)
    }
  }

  /** 逐个通知；单个钩子抛错不阻断其余钩子（续跑链不能因一个订阅者坏掉而停） */
  async notifyFinished(turn: BackgroundTurn): Promise<void> {
    for (const hook of [...this.finishedHooks]) {
      try {
        await hook(turn)
      } catch (error) {
        console.warn('[agent/runtime] 回合结束钩子异常:', error)
      }
    }
  }
}

function createTurnRegistry(): TurnRegistry {
  return new TurnRegistry()
}

export { createTurnRegistry, TurnRegistry }
export type { TurnFinishedHook, TurnPersister }
