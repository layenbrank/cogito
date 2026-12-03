/**
 * 已经回过响应之后才跑的异步工作（202 之后的取消、断线清理、目标轮次的收尾）。
 *
 * 这类工作**没人能接错误**（响应已经发出，或根本没有响应），但也绝不能沉默：
 * 用 `void promise` 会让 rejection 变成 `unhandledRejection`，Node 24 默认直接
 * 退出进程。这里统一成「记一次 warn，不重试、不抛出」。
 */

import type { Logger } from 'pino'

function runInBackground(logger: Logger, task: string, work: () => Promise<unknown>): void {
  void Promise.resolve()
    .then(work)
    .catch(function (error: unknown) {
      logger.warn({ err: error, task }, '后台任务失败')
    })
}

export { runInBackground }
