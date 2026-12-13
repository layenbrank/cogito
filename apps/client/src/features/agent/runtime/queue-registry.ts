/**
 * composer 队列的内存态：待发送条目、reconcile 水位、补发锁与订阅者。
 *
 * 与 `SessionRuntime` 的关系：registry 只存状态与通知，不碰 assistant-ui / IPC；
 * 落库与回灌仍由 `composer-queue.ts` 的用例函数完成。拆出来是为了让「同一会话的
 * 队列只有一份」这件事可以被测试与替换，而不是散在模块级 Map 里。
 */
import type { RestoredQueueItem } from '@/features/agent/composer-queue'

type QueueListener = () => void

class QueueRegistry {
  /** 会话级的「待发送」条目（会话已结束、或回灌时不在运行） */
  readonly pendingBySession = new Map<string, RestoredQueueItem[]>()
  /** 已经完成 reconcile 的会话：在此之前不允许落库，否则会用空队列把库里的行清掉 */
  readonly readySessions = new Set<string>()
  /** 已经回灌过的会话：同一个会话只回灌一次，重挂载不再读库 */
  readonly reconciledSessions = new Set<string>()
  readonly inflightReconcile = new Map<string, Promise<void>>()
  /** 同会话的补发锁：一条发出去、线程进入运行之前，别再发第二条 */
  readonly pumpArmed = new Map<string, boolean>()
  /** 正在补发的会话：附件挂载是异步的，避免同一会话两条补发挤进来 */
  readonly pumpingSessions = new Set<string>()

  private readonly listeners = new Set<QueueListener>()

  notify(): void {
    for (const listener of this.listeners) listener()
  }

  subscribe(listener: QueueListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 测试 / 切会话：忘掉内存态（不动数据库），并通知订阅方重读 */
  reset(): void {
    this.pendingBySession.clear()
    this.readySessions.clear()
    this.reconciledSessions.clear()
    this.inflightReconcile.clear()
    this.pumpArmed.clear()
    this.pumpingSessions.clear()
    this.notify()
  }
}

function createQueueRegistry(): QueueRegistry {
  return new QueueRegistry()
}

export { createQueueRegistry, QueueRegistry }
export type { QueueListener }
