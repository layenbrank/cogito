/**
 * 兜底错误中间件：**唯一**把异常翻译成 HTTP 回包的出口。
 *
 * 三个必须在这里做的判断：
 * 1. 已经是 5xx 的才打 error 日志（4xx 是调用方的错，打 error 会淹没真故障）；
 * 2. 响应头已发出（SSE 已经开始推、202 已经回过）时不能再写状态码，
 *    只能 `end()` 收尾 —— 否则 Express 会抛 `ERR_HTTP_HEADERS_SENT` 盖掉原始错误；
 * 3. 错误体一律走 `toErrorResponse`，内部信息的 message 不会漏给客户端。
 */

import type { NextFunction, Request, Response } from 'express'
import type { Logger } from 'pino'

import { toErrorResponse } from '@/http/errors'

type ErrorHandler = (error: unknown, req: Request, res: Response, next: NextFunction) => void

function errorHandler(logger: Logger): ErrorHandler {
  return function errorHandler(
    error: unknown,
    req: Request,
    res: Response,
    _next: NextFunction
  ): void {
    const { status, body } = toErrorResponse(error)
    if (status >= 500) {
      logger.error(
        { err: error, method: req.method, path: req.originalUrl, code: body.error.code },
        'http 请求失败'
      )
    }
    if (res.headersSent) {
      // 已经开始回包：原始错误已经没机会变成状态码了，收尾即可，别让连接悬着
      res.end()
      return
    }
    res.status(status).json(body)
  }
}

export { errorHandler }
export type { ErrorHandler }
