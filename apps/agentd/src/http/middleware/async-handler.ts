/**
 * async 路由 → Express 错误链路。
 *
 * Express 5 已经会接住 **handler 自己** 返回的 rejection，但本文件的价值在于
 * 让「手动调用」也享受同一套语义：`void handleX(req, res)` 这种写法没有调用者
 * 接 rejection，Node 24 会把 `unhandledRejection` 直接升级成进程退出 ——
 * 一条请求打进来就能把整个 agentd 打死。
 *
 * 用法：`app.get('/x', asyncHandler(handleX))`，**不要**再写 `void handleX(…)`。
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express'

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>

function asyncHandler(handler: AsyncHandler): RequestHandler {
  return function (req: Request, res: Response, next: NextFunction): void {
    try {
      // 注意：`handler(...)` 是**同步求值**的，它在第一个 `await` 之前抛出时
      // `Promise.resolve` 还来不及接住 —— 所以必须有这层 `try`。
      void Promise.resolve(handler(req, res, next)).catch(next)
    } catch (error) {
      next(error)
    }
  }
}

export { asyncHandler }
export type { AsyncHandler }
