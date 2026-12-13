import { describe, expect, it } from 'vitest'

import { createBindingRegistry } from './binding-registry'

function binding(acpSessionId: string) {
  return {
    acpSessionId,
    cwd: 'D:/w',
    lastSeq: 1,
    lastEpoch: null,
    routeTier: 'local'
  }
}

describe('BindingRegistry', function () {
  it('两个实例互不可见', function () {
    const first = createBindingRegistry()
    const second = createBindingRegistry()
    first.remember('t1', binding('a1'))

    expect(first.recall('t1')?.acpSessionId).toBe('a1')
    expect(second.recall('t1')).toBeNull()
  })

  it('forget 返回是否真的删过', function () {
    const registry = createBindingRegistry()
    registry.remember('t1', binding('a1'))

    expect(registry.forget('t1')).toBe(true)
    expect(registry.forget('t1')).toBe(false)
    expect(registry.size).toBe(0)
  })

  it('load 批量灌入并计数', function () {
    const registry = createBindingRegistry()
    const count = registry.load([
      ['t1', binding('a1')],
      ['t2', binding('a2')]
    ])

    expect(count).toBe(2)
    expect(registry.recall('t2')?.acpSessionId).toBe('a2')
  })
})
