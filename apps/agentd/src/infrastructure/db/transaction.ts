/**
 * 事务边界：一组写操作要么全成，要么全不成。
 *
 * ## 为什么必须有
 *
 * `goal_runs` 与 `goal_tasks` 是两份表，`start()` 要「upsert 目标 + 整份替换任务」。
 * 中间任何一步失败（约束冲突、磁盘满、进程被杀）都会留下**半份状态**：
 * 目标在、任务空 → 驱动循环认定「没有可执行任务」，目标永远停在第 0 轮。
 *
 * ## 为什么用 `BEGIN IMMEDIATE`
 *
 * `node:sqlite` 的写是同步的，但 `BEGIN`（deferred）会在第一次写时才升级成写锁；
 * 拿到读锁之后再升级，遇到别的连接持写锁就会直接 `SQLITE_BUSY` 而不重试。
 * 这里从一开始就拿写锁，失败早而明确。
 */

import type { AgentdDb } from '@/infrastructure/db'
import { childLogger } from '@/infrastructure/observability/logger'

const logger = childLogger({ module: 'db.transaction' })

/**
 * 在事务里跑 `work`，内部**不允许**再嵌套 `withTransaction`（SQLite 不支持嵌套 BEGIN）。
 * 需要复用写逻辑时把「多语句写」提成私有方法，由外层事务统一包。
 */
function withTransaction<T>(db: AgentdDb, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      // 回滚都失败 = 连接已经不可用。留痕，但把**原始错误**抛给调用方
      // （它才是「为什么进事务」的答案，回滚失败只是后果）。
      logger.error({ err: rollbackError }, '事务回滚失败')
    }
    throw error
  }
}

export { withTransaction }
