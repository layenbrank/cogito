/**
 * 关停顺序：登记的资源按**逆序**释放。
 *
 * ## 为什么必须逆序
 *
 * 依赖是「后来的依赖前面的」：DB → 仓储 → hub → 图 → HTTP 壳。
 * 正序关会先掐掉 DB，再让上层在已关闭的库上做收尾（写审计、settle 票据），
 * 结果是关停过程本身狂刷 `database is closed`，把真正的错误盖住。
 *
 * ## 为什么单个失败不阻断
 *
 * 关停阶段没有「失败重试」的语义：一个资源已经坏了，剩下的仍必须被释放，
 * 否则进程要靠 `SHUTDOWN_TIMEOUT_MS` 强杀（留下 -wal / 半截文件）。
 * 所以这里收集失败标签、继续往下走，由调用方记录。
 */

type DisposeTask = () => void | Promise<void>

interface LifecycleEntry {
  label: string
  dispose: DisposeTask
}

/**
 * 关停登记表。
 *
 * 用 class 而不是工厂函数：构造器就是最具体的创建动作。
 */
class Lifecycle {
  private readonly entries: LifecycleEntry[] = []

  /** 登记一个资源（应该按「被依赖 → 依赖」的顺序登记） */
  register(label: string, dispose: DisposeTask): void {
    this.entries.push({ label, dispose })
  }

  /** 逆序关停；返回失败资源的标签（顺序与执行顺序一致） */
  async disposeAll(): Promise<string[]> {
    const failures: string[] = []
    // 逆序：最后登记的最先关
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index]
      try {
        await entry.dispose()
      } catch {
        // 关停阶段不抛：记下标签继续关剩下的
        failures.push(entry.label)
      }
    }
    this.entries.length = 0
    return failures
  }

  /** 已登记的资源标签（诊断用） */
  labels(): string[] {
    return this.entries.map(function (entry) {
      return entry.label
    })
  }
}

export { Lifecycle }
