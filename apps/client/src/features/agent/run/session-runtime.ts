/**
 * 会话运行时：每个 UI 会话的游标、ACP 会话、在飞轮次与待审批票据的**唯一**归属地。
 *
 * 本批（B3 PR1）先把 `thread-record` 的两张模块级 Map 收进来；后续 PR 会把
 * background-turn / composer-queue / session-binding / goal-run 的缓存逐个搬进来。
 * 依赖（取消、清系统提示）由装配层注入，runtime 自己不做 IO。
 */
import type { ThreadSession } from '@/features/agent/session/port/schema'

interface SessionRuntimeDeps {
  /** 让 agentd 停掉该线程上正在跑的一轮（ACP cancel 的唯一入口） */
  cancelThread: (threadID: string) => void
  /** 清掉全部会话的「已发送系统提示」缓存 */
  clearSentSystemText: () => void
  /** 忘掉单个会话的「已发送系统提示」缓存 */
  forgetSentSystemText: (threadID: string) => void
}

class SessionRuntime {
  /** threadID → 会话登记（游标、ACP session、在飞轮次） */
  readonly sessions = new Map<string, ThreadSession>()
  /** threadID → 事件流序号（恢复订阅时续读） */
  readonly seqs = new Map<string, number>()
  private readonly deps: SessionRuntimeDeps
  private disposed = false

  constructor(deps: SessionRuntimeDeps) {
    this.deps = deps
  }

  find(threadID: string): ThreadSession | null {
    return this.sessions.get(threadID) ?? null
  }

  has(threadID: string): boolean {
    return this.sessions.has(threadID)
  }

  /** 关掉单个会话：abort 本地轮次 + 通知 agentd + 清缓存。 */
  forget(threadID: string): void {
    const record = this.sessions.get(threadID)
    if (!record) return
    record.run?.controller.abort()
    this.sessions.delete(threadID)
    this.seqs.delete(threadID)
    this.deps.forgetSentSystemText(threadID)
    this.deps.cancelThread(threadID)
  }

  /** 切走 / 退出时停掉全部：被切走的会话不能在后台继续跑完。 */
  clear(): void {
    for (const thread of this.sessions.values()) {
      thread.run?.controller.abort()
      this.deps.cancelThread(thread.threadID)
    }
    this.sessions.clear()
    this.seqs.clear()
    this.deps.clearSentSystemText()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clear()
  }
}

function createSessionRuntime(deps: SessionRuntimeDeps): SessionRuntime {
  return new SessionRuntime(deps)
}

export { createSessionRuntime, SessionRuntime }
export type { SessionRuntimeDeps }
