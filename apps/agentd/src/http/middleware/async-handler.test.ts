/**
 * `asyncHandler`：async 路由的 rejection 必须进 Express 错误链路。
 *
 * 反面用例就是原来的写法 `void handleX(req, res)` —— 没人接 rejection，
 * Node 24 会把它升级成进程退出。
 */
import type { NextFunction, Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'

import { asyncHandler } from '@/http/middleware/async-handler'

const req = {} as Request
const res = {} as Response

/** Express 5 的 `NextFunction` 带重载，`vi.fn<T>()` 对不上；统一从裸 mock 转换 */
function toNext() {
  const next = vi.fn()
  return { next, pass: next as unknown as NextFunction }
}

describe('asyncHandler', function () {
  it('reject 交给 next，而不是变成 unhandledRejection', async function () {
    const failure = new Error('boom')
    const { next, pass } = toNext()
    const handler = asyncHandler(async function () {
      throw failure
    })

    handler(req, res, pass)
    // catch 在微任务里落地，等一拍再断言
    await Promise.resolve()

    expect(next).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledWith(failure)
  })

  it('同步抛出同样进 next（handler 在第一个 await 之前就炸）', async function () {
    const failure = new Error('sync boom')
    const { next, pass } = toNext()
    const handler = asyncHandler((function () {
      throw failure
    }) as unknown as () => Promise<unknown>)

    handler(req, res, pass)
    await Promise.resolve()

    expect(next).toHaveBeenCalledWith(failure)
  })

  it('成功时不动 next', async function () {
    const { next, pass } = toNext()
    const handler = asyncHandler(async function () {})

    handler(req, res, pass)
    await Promise.resolve()

    expect(next).not.toHaveBeenCalled()
  })
})
