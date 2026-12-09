import { beforeEach, describe, expect, it, vi } from 'vitest'

// store 在模块顶层就订阅 Rust 广播，测试里必须把 Tauri 的 IPC 挡掉
vi.mock('@tauri-apps/api/core', function () {
  return { invoke: vi.fn(async function () { return null }) }
})
vi.mock('@tauri-apps/api/event', function () {
  return { listen: vi.fn(async function () { return function () {} }) }
})

import type { DeviceProfile } from './device'
import { useBrowserStore } from './store'

const IPHONE: DeviceProfile = {
  width: 393,
  height: 852,
  dpr: 3,
  mobile: true,
  userAgent: 'Mozilla/5.0 (iPhone)'
}

function reset() {
  useBrowserStore.setState({ tabs: [], activeLabel: null, deviceByLabel: {} })
}

beforeEach(reset)

describe('adoptSnapshot', function () {
  it('设备状态跟着快照回灌', function () {
    useBrowserStore.getState().adoptSnapshot({
      tabs: [
        { label: 'browser-a', url: 'https://a.test', title: 'A', device: IPHONE },
        { label: 'browser-b', url: 'https://b.test', title: '', device: null }
      ],
      active: 'browser-a'
    })

    const state = useBrowserStore.getState()
    expect(state.activeLabel).toBe('browser-a')
    expect(state.tabs[0].title).toBe('A')
    expect(state.deviceByLabel['browser-a']).toEqual(IPHONE)
    // null 也要有键：否则 UI 分不清「桌面」与「还没回过灌」
    expect(state.deviceByLabel['browser-b']).toBeNull()
  })

  it('第二次快照会清掉已关闭 tab 的设备记录', function () {
    useBrowserStore.getState().adoptSnapshot({
      tabs: [{ label: 'browser-a', url: 'https://a.test', title: 'A', device: IPHONE }],
      active: 'browser-a'
    })
    expect(useBrowserStore.getState().deviceByLabel['browser-a']).toEqual(IPHONE)

    useBrowserStore.getState().adoptSnapshot({ tabs: [], active: null })
    expect(useBrowserStore.getState().deviceByLabel).toEqual({})
  })

  it('旧快照缺 device 字段时按桌面处理', function () {
    // 兼容「Rust 是旧版本 / 字段被省掉」的情形
    useBrowserStore.getState().adoptSnapshot({
      tabs: [{ label: 'browser-a', url: 'https://a.test' } as never],
      active: 'browser-a'
    })
    expect(useBrowserStore.getState().deviceByLabel['browser-a']).toBeNull()
  })
})

describe('setDevice', function () {
  it('同步 deviceByLabel 与 tabs[].device', function () {
    useBrowserStore.getState().adoptSnapshot({
      tabs: [{ label: 'browser-a', url: 'https://a.test', title: '', device: null }],
      active: 'browser-a'
    })
    useBrowserStore.getState().setDevice('browser-a', IPHONE)

    const state = useBrowserStore.getState()
    expect(state.deviceByLabel['browser-a']).toEqual(IPHONE)
    expect(state.tabs[0].device).toEqual(IPHONE)

    useBrowserStore.getState().setDevice('browser-a', null)
    expect(useBrowserStore.getState().deviceByLabel['browser-a']).toBeNull()
    expect(useBrowserStore.getState().tabs[0].device).toBeNull()
  })
})

describe('writeTabUrl', function () {
  it('硬导航清空 title，同文档 SPA 导航保留 title', function () {
    useBrowserStore.getState().adoptSnapshot({
      tabs: [{ label: 'browser-a', url: 'https://a.test/home', title: 'Home', device: null }],
      active: 'browser-a'
    })

    useBrowserStore.getState().writeTabUrl('browser-a', 'https://a.test/settings', true)
    expect(useBrowserStore.getState().tabs[0]).toMatchObject({
      url: 'https://a.test/settings',
      title: 'Home'
    })

    useBrowserStore.getState().writeTabUrl('browser-a', 'https://b.test/')
    expect(useBrowserStore.getState().tabs[0]).toMatchObject({
      url: 'https://b.test/',
      title: ''
    })
  })
})

describe('closeTab', function () {
  it('关掉的 tab 不再留在设备表里', async function () {
    useBrowserStore.getState().adoptSnapshot({
      tabs: [
        { label: 'browser-a', url: 'https://a.test', title: 'A', device: IPHONE },
        { label: 'browser-b', url: 'https://b.test', title: 'B', device: null }
      ],
      active: 'browser-a'
    })

    await useBrowserStore.getState().closeTab('browser-a')

    const state = useBrowserStore.getState()
    expect(Object.keys(state.deviceByLabel)).toEqual(['browser-b'])
    expect(state.activeLabel).toBe('browser-b')
  })
})

describe('reorderTabs', function () {
  function seed() {
    useBrowserStore.getState().adoptSnapshot({
      tabs: [
        { label: 'browser-a', url: 'https://a.test', title: 'A', device: null },
        { label: 'browser-b', url: 'https://b.test', title: 'B', device: null },
        { label: 'browser-c', url: 'https://c.test', title: 'C', device: null }
      ],
      active: 'browser-a'
    })
  }

  function labels() {
    return useBrowserStore.getState().tabs.map(function (tab) {
      return tab.label
    })
  }

  it('按给定顺序重排', async function () {
    seed()

    await useBrowserStore.getState().reorderTabs(['browser-c', 'browser-a', 'browser-b'])

    expect(labels()).toEqual(['browser-c', 'browser-a', 'browser-b'])
    // 重排不动活动标签：拖拽只改顺序，不该顺带切页
    expect(useBrowserStore.getState().activeLabel).toBe('browser-a')
  })

  it('labels 里没有的 tab 追加到末尾，不会丢', async function () {
    seed()

    // 拖拽途中 agent 新开了一个（它不在这次拖拽算出的 labels 里）
    await useBrowserStore.getState().reorderTabs(['browser-c', 'browser-a'])

    expect(labels()).toEqual(['browser-c', 'browser-a', 'browser-b'])
  })

  it('未知 label 直接忽略', async function () {
    seed()

    await useBrowserStore.getState().reorderTabs(['browser-x', 'browser-b'])

    expect(labels()).toEqual(['browser-b', 'browser-a', 'browser-c'])
  })
})
