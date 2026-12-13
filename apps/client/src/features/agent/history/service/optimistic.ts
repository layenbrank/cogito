/**
 * 乐观写入的唯一实现：快照 → 应用 → 落库；失败整份回滚；可选落库后收敛。
 *
 * 以前四个 slice 各写一遍 `structuredClone` + `setters` + try/catch，
 * 17 处模板里任何一处漏了回滚都会留下「界面已改、库里没改」。
 */
import type { HistorySnapshot } from '../schema'

interface HistoryCommit {
  read(): HistorySnapshot
  commit(next: HistorySnapshot, label: string): void
}

interface OptimisticRun {
  label: string
  apply(draft: HistorySnapshot): void
  write(): Promise<void>
  /** 落库成功后的收敛（服务端级联、去重后的真实集合） */
  settle?(draft: HistorySnapshot): void
}

async function runOptimistic(port: HistoryCommit, run: OptimisticRun): Promise<HistorySnapshot> {
  const former = structuredClone(port.read())
  const draft = structuredClone(former)
  run.apply(draft)
  port.commit(draft, run.label + '/optimistic')
  try {
    await run.write()
    if (run.settle) {
      const settled = structuredClone(port.read())
      run.settle(settled)
      port.commit(settled, run.label + '/settled')
    }
    return former
  } catch (error) {
    port.commit(former, run.label + '/rollback')
    throw error
  }
}

export { runOptimistic }
export type { HistoryCommit, OptimisticRun }
