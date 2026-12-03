import { describe, expect, it } from 'vitest'

import {
  isGoalRunning,
  isGoalTerminal,
  toReadGoalSpec,
  toReadPersona,
  toReadRunApprovalMode
} from './index'

describe('agent-protocol/goal：人设与权限档解析', function () {
  it('认识四种人设，非法值回落', function () {
    expect(toReadPersona('plan')).toBe('plan')
    expect(toReadPersona('goal')).toBe('goal')
    expect(toReadPersona('bogus')).toBe('agent')
    expect(toReadPersona(undefined, 'ask')).toBe('ask')
  })

  it('认识四种权限档，非法值回落', function () {
    expect(toReadRunApprovalMode('plan')).toBe('plan')
    expect(toReadRunApprovalMode('readonly')).toBe('readonly')
    expect(toReadRunApprovalMode('bogus')).toBe('ask')
    // 旧的 client 值 `manual` 不在协议枚举里：必须显式回落，不能透传给 goose
    expect(toReadRunApprovalMode('manual')).toBe('ask')
  })
})

describe('agent-protocol/goal：目标规格解析', function () {
  it('非对象 / 空 objective 一律拒绝', function () {
    expect(toReadGoalSpec(null)).toBeNull()
    expect(toReadGoalSpec([])).toBeNull()
    expect(toReadGoalSpec('objective')).toBeNull()
    expect(toReadGoalSpec({})).toBeNull()
    expect(toReadGoalSpec({ objective: '   ' })).toBeNull()
  })

  it('预算只接受有限正数，小数向下取整', function () {
    const spec = toReadGoalSpec({ objective: '修完', turnBudget: 3.9, tokenBudget: 1200 })
    expect(spec).toEqual({ objective: '修完', turnBudget: 3, tokenBudget: 1200 })

    expect(toReadGoalSpec({ objective: '修完', turnBudget: -1 })).toEqual({ objective: '修完' })
    expect(toReadGoalSpec({ objective: '修完', turnBudget: Number.NaN })).toEqual({
      objective: '修完'
    })
  })

  it('任务缺 id / title 丢弃，状态非法回落 pending', function () {
    const spec = toReadGoalSpec({
      objective: '重构',
      tasks: [
        { id: 't1', title: '读现状', status: 'completed', dependsOn: ['t0', ' '] },
        { id: '', title: '没有 id' },
        { id: 't2', title: '  ' },
        { id: 't3', title: '写实现', status: 'bogus' },
        { id: 't4', title: '并行验证', parallelizable: true }
      ]
    })

    expect(spec?.tasks).toEqual([
      {
        id: 't1',
        title: '读现状',
        status: 'completed',
        dependsOn: ['t0']
      },
      { id: 't3', title: '写实现', status: 'pending' },
      { id: 't4', title: '并行验证', status: 'pending', parallelizable: true }
    ])
  })

  it('没有有效任务时不带 tasks 字段', function () {
    expect(toReadGoalSpec({ objective: '修完', tasks: [{ id: 't1' }] })).toEqual({
      objective: '修完'
    })
  })
})

describe('agent-protocol/goal：状态判定', function () {
  it('complete / blocked / 两种预算耗尽都算终态', function () {
    expect(isGoalTerminal('complete')).toBe(true)
    expect(isGoalTerminal('blocked')).toBe(true)
    expect(isGoalTerminal('usage_limited')).toBe(true)
    expect(isGoalTerminal('budget_limited')).toBe(true)
  })

  it('active / paused 不是终态', function () {
    expect(isGoalTerminal('active')).toBe(false)
    expect(isGoalTerminal('paused')).toBe(false)
  })

  it('只有 active 会自动推进', function () {
    expect(isGoalRunning('active')).toBe(true)
    expect(isGoalRunning('paused')).toBe(false)
    expect(isGoalRunning('blocked')).toBe(false)
  })
})
