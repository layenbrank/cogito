/**
 * `runInBackground`：已经回过响应的工作失败时只记一次 warn，绝不外抛。
 *
 * 探针是 `unhandledRejection`：如果实现漏了 catch，这里会真的把测试进程打穿。
 */
import { describe, expect, it, vi } from 'vitest'

import { runInBackground } from '@/http/middleware/background'

function toLogger() {
  return { error: vi.fn(), warn: vi.fn() }
}

/** `runInBackground` 是 fire-and-forget，只能等宏任务落地后断言 */
function flush(): Promise<void> {
  return new Promise(function (resolve) {
    setTimeout(resolve, 0)
  })
}

describe('runInBackground', function () {
  it('失败时记一次 warn，带上任务名与错误', async function () {
    const logger = toLogger()
    const failure = new Error('goose 已经退出')

    runInBackground(logger as never, 'runs.cancel', async function () {
      throw failure
    })
    await flush()

    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith(
      { err: failure, task: 'runs.cancel' },
      '后台任务失败'
    )
  })

  it('成功时不打日志', async function () {
    const logger = toLogger()
    const work = vi.fn(async function () {})

    runInBackground(logger as never, 'runs.cancel', work)
    await flush()

    expect(work).toHaveBeenCalledTimes(1)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('同步抛出也走同一条 catch', async function () {
    const logger = toLogger()

    runInBackground(logger as never, 'runs.abort', (function () {
      throw new Error('sync')
    }) as unknown as () => Promise<unknown>)
    await flush()

    expect(logger.warn).toHaveBeenCalledTimes(1)
  })
})
