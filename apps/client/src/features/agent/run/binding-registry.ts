/**
 * ACP 绑定缓存：threadID → 库里的绑定行。
 *
 * 库仍是唯一真相；这里只是同步查询用的内存镜像（`recallBinding` 在渲染路径上
 * 不能 await）。缓存由 registry 持有，便于测试与后续由 SessionRuntime 统一装配。
 */
import type { SessionBinding } from '@/features/agent/backends/local/session-binding'

class BindingRegistry {
  private readonly cache = new Map<string, SessionBinding>()

  get size(): number {
    return this.cache.size
  }

  recall(threadID: string): SessionBinding | null {
    return this.cache.get(threadID) ?? null
  }

  remember(threadID: string, binding: SessionBinding): void {
    this.cache.set(threadID, binding)
  }

  /** 返回是否真的删掉了缓存项（调用方用它判断「曾经绑过」） */
  forget(threadID: string): boolean {
    return this.cache.delete(threadID)
  }

  load(entries: Iterable<readonly [string, SessionBinding]>): number {
    let count = 0
    for (const [threadID, binding] of entries) {
      this.cache.set(threadID, binding)
      count += 1
    }
    return count
  }

  clear(): void {
    this.cache.clear()
  }
}

function createBindingRegistry(): BindingRegistry {
  return new BindingRegistry()
}

export { createBindingRegistry, BindingRegistry }
