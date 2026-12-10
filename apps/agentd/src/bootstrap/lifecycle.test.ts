/**
 * 关停：严格逆序、单个失败不阻断。
 */
import { describe, expect, it, vi } from 'vitest'

import { Lifecycle } from '@/bootstrap/lifecycle'

describe('Lifecycle', function () {
  it('按登记顺序的逆序释放', async function () {
    const lifecycle = new Lifecycle()
    const order: string[] = []
    lifecycle.register('db', function () {
      order.push('db')
    })
    lifecycle.register('graph', function () {
      order.push('graph')
    })
    lifecycle.register('http', function () {
      order.push('http')
    })

    await lifecycle.disposeAll()

    // 后登记的依赖先登记的 → 逆序
    expect(order).toEqual(['http', 'graph', 'db'])
  })

  it('单个资源抛错不影响后续（返回失败标签）', async function () {
    const lifecycle = new Lifecycle()
    const closed: string[] = []
    lifecycle.register('db', function () {
      closed.push('db')
    })
    lifecycle.register('broken', function () {
      throw new Error('socket already closed')
    })
    lifecycle.register('http', function () {
      closed.push('http')
    })

    const failures = await lifecycle.disposeAll()

    expect(failures).toEqual(['broken'])
    // 失败的是中间那个，两边的都要关掉
    expect(closed).toEqual(['http', 'db'])
  })

  it('支持异步释放，并且关完清表', async function () {
    const lifecycle = new Lifecycle()
    const stop = vi.fn(async function () {})
    lifecycle.register('supervisor', stop)

    await lifecycle.disposeAll()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(lifecycle.labels()).toEqual([])
  })
})
