import { describe, expect, it, vi } from 'vitest'

import {
  disposeAgentModules,
  mountAgentModules,
  type AgentModule
} from '@/application/module'

describe('agent module assembly', function () {
  it('按声明顺序挂载并按逆序释放', async function () {
    const calls: string[] = []
    const modules: AgentModule[] = [
      {
        name: 'first',
        mount() {
          calls.push('mount:first')
        },
        dispose() {
          calls.push('dispose:first')
        }
      },
      {
        name: 'second',
        requires: ['first'],
        mount() {
          calls.push('mount:second')
        },
        dispose() {
          calls.push('dispose:second')
        }
      }
    ]

    mountAgentModules({}, modules)
    await disposeAgentModules(modules)

    expect(calls).toEqual(['mount:first', 'mount:second', 'dispose:second', 'dispose:first'])
  })

  it('拒绝重复模块名与未装配依赖', function () {
    const mount = vi.fn()
    expect(function () {
      mountAgentModules({}, [
        { name: 'same', mount },
        { name: 'same', mount }
      ])
    }).toThrow(/重复/)

    expect(function () {
      mountAgentModules({}, [{ name: 'goal', requires: ['threads'], mount }])
    }).toThrow(/依赖未装配/)
    expect(mount).not.toHaveBeenCalled()
  })
})
