import { describe, expect, it } from 'vitest'

import { ASIDE_TABS, findAsideTabs, isAsideModeAvailable } from './aside-tabs'

describe('右栏页签注册表', function () {
  it('页签 id 不重复，桌面能力项自己声明 embedded: false', function () {
    const ids = ASIDE_TABS.map(function (tab) {
      return tab.id
    })
    expect(new Set(ids).size).toBe(ids.length)

    const hidden = ASIDE_TABS.filter(function (tab) {
      return tab.embedded === false
    }).map(function (tab) {
      return tab.id
    })
    expect(hidden).toEqual(['tasks', 'browser', 'terminal'])
  })

  it('嵌套壳里只保留不依赖桌面 IPC 的页签', function () {
    const embedded = findAsideTabs(true).map(function (tab) {
      return tab.id
    })
    expect(embedded).not.toContain('browser')
    expect(embedded).not.toContain('terminal')
    expect(embedded).not.toContain('tasks')
    expect(embedded).toContain('home')
    expect(findAsideTabs(false)).toHaveLength(ASIDE_TABS.length)
  })

  it('边界回退判定与可见集合一致', function () {
    expect(isAsideModeAvailable('browser', true)).toBe(false)
    expect(isAsideModeAvailable('browser', false)).toBe(true)
    expect(isAsideModeAvailable('plan', true)).toBe(true)
  })
})
