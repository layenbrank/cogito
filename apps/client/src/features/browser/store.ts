/**
 * 浏览器面板状态。
 *
 * Rust 侧持有真实 webview；前端 tabs 与之对齐。关闭活动 tab 后活动位**顺延到最后一个**。
 * tab label 为 `browser-<uuid>`，由 Rust 分配。
 */
import { listen } from '@tauri-apps/api/event'
import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'

import {
  PUT_BROWSER_TAB_ACTIVE,
  DELETE_BROWSER_TAB,
  POST_BROWSER_DUPLICATE,
  POST_BROWSER_CLOSE_OTHERS,
  GET_BROWSER_TABS,
  PUT_BROWSER_TABS_ORDER,
  PUT_BROWSER_URL,
  POST_BROWSER_TAB,
  type BrowserSnapshot,
  type BrowserTab
} from '@/apis/browser'
import { parseAddress } from './address'
import type { DeviceProfile } from './device'

/** 新 tab 的空白页：不预置首页，避免内网环境卡在加载态 */
const BLANK = 'about:blank'

interface BrowserState {
  tabs: BrowserTab[]
  activeLabel: string | null
  /**
   * 每个 tab 当前的设备模拟档案（`null` = 桌面态）。
   *
   * 与 `tabs[i].device` 冗余是刻意的：菜单要按 label 直接取，而 `tabs` 里的
   * 档案来自 Rust 快照（页面刷新后才更新）；这份跟着同一份快照重建，
   * 所以两者不会长期不一致 —— 谁更新都走 `adoptSnapshot`。
   */
  deviceByLabel: Record<string, DeviceProfile | null>
  openTab: (url?: string) => Promise<BrowserTab | null>
  closeTab: (label: string) => Promise<void>
  /** 复制标签页：同一个地址开新 tab，插在原 tab 右边并激活 */
  duplicateTab: (label: string) => Promise<void>
  /** 关闭除这个 tab 之外的全部 */
  closeOthers: (label: string) => Promise<void>
  /** 拖拽排序：本地先重排（跟手），再让 Rust 落盘 */
  reorderTabs: (labels: string[]) => Promise<void>
  activateTab: (label: string) => Promise<void>
  navigateActive: (input: string) => Promise<void>
  /** `sameDocument`：SPA 同文档导航，保留 title */
  writeTabUrl: (label: string, url: string, sameDocument?: boolean) => void
  /** 记录某个 tab 的设备（本地先改，下一次快照会以 Rust 为准覆盖） */
  setDevice: (label: string, device: DeviceProfile | null) => void
  /** 用 Rust 快照覆盖本地（hydrate / tabs-changed） */
  adoptSnapshot: (snapshot: Pick<BrowserSnapshot, 'tabs' | 'active'>) => void
  /** 页面刷新后把 Rust 里还活着的 webview 挂回来（幂等，可重复调） */
  hydrate: () => Promise<void>
}

function findNextActive(tabs: BrowserTab[], closed: string, active: string | null): string | null {
  if (active !== closed) return active
  return tabs.length > 0 ? tabs[tabs.length - 1].label : null
}

/** label → 设备（含「没有」）。整表重建：关 tab 后不会留下幽灵 label。 */
function deviceMapOf(tabs: BrowserTab[]): Record<string, DeviceProfile | null> {
  const map: Record<string, DeviceProfile | null> = {}
  for (const tab of tabs) {
    map[tab.label] = tab.device ?? null
  }
  return map
}

/** 前端侧串行化 open，避免连点 + / agent 连开时叠在同一 await 链上把 UI 弄乱 */
let openChain: Promise<unknown> = Promise.resolve()

function enqueueOpen<T>(task: () => Promise<T>): Promise<T> {
  const run = openChain.then(task, task)
  openChain = run.then(
    function () {
      return undefined
    },
    function () {
      return undefined
    }
  )
  return run
}

const useBrowserStore = create<BrowserState>()(
  subscribeWithSelector(function (set, get) {
    return {
      tabs: [],
      activeLabel: null,
      deviceByLabel: {},

      adoptSnapshot: function (snapshot) {
        set({
          tabs: snapshot.tabs,
          activeLabel: snapshot.active,
          // 设备状态跟着 tab 一起回灌：页面刷新 / agent 改了设备后，
          // 工具栏不能还停在「桌面」而页面上其实是模拟态
          deviceByLabel: deviceMapOf(snapshot.tabs)
        })
      },

      setDevice: function (label, device) {
        set(function (state) {
          return {
            deviceByLabel: { ...state.deviceByLabel, [label]: device },
            // 与 tabs[].device 同步，避免只改 map 后快照字段仍是旧档案
            tabs: state.tabs.map(function (tab) {
              return tab.label === label ? { ...tab, device } : tab
            })
          }
        })
      },

      openTab: async function (url) {
        return enqueueOpen(async function () {
          const target = parseAddress(url ?? BLANK) || BLANK
          try {
            // 用户点 + / 地址栏开页：总是新建，同 host 复用只给 agent 工具面
            const tab = await POST_BROWSER_TAB(target, true)
            set(function (state) {
              // Rust 已 insert；若 tabs-changed 抢先 adopt 过，避免重复追加
              const device = tab.device ?? null
              if (
                state.tabs.some(function (item) {
                  return item.label === tab.label
                })
              ) {
                return {
                  activeLabel: tab.label,
                  deviceByLabel: { ...state.deviceByLabel, [tab.label]: device }
                }
              }
              return {
                tabs: [...state.tabs, tab],
                activeLabel: tab.label,
                deviceByLabel: { ...state.deviceByLabel, [tab.label]: device }
              }
            })
            return tab
          } catch (error) {
            console.warn('browser: 打开标签页失败', error)
            // 失败时拉一次快照，清掉可能的半残态
            try {
              const snapshot = await GET_BROWSER_TABS()
              get().adoptSnapshot({
                tabs: snapshot.tabs,
                active: snapshot.active
              })
            } catch (hydrateError) {
              console.warn('browser: 打开失败后回灌也失败', hydrateError)
            }
            throw error
          }
        })
      },

      closeTab: async function (label) {
        try {
          await DELETE_BROWSER_TAB(label)
        } catch (error) {
          await recoverMissingTab(error)
          throw error
        }
        set(function (state) {
          const tabs = state.tabs.filter(function (tab) {
            return tab.label !== label
          })
          return {
            tabs,
            activeLabel: findNextActive(tabs, label, state.activeLabel),
            deviceByLabel: deviceMapOf(tabs)
          }
        })
      },

      activateTab: async function (label) {
        if (get().activeLabel === label) return
        try {
          await PUT_BROWSER_TAB_ACTIVE(label)
        } catch (error) {
          await recoverMissingTab(error)
          throw error
        }
        set({ activeLabel: label })
      },

      duplicateTab: async function (label) {
        const tab = await POST_BROWSER_DUPLICATE(label)
        set(function (state) {
          // `tabs-changed` 可能抢先 adopt 过整表
          if (
            state.tabs.some(function (item) {
              return item.label === tab.label
            })
          ) {
            return { activeLabel: tab.label }
          }
          const index = state.tabs.findIndex(function (item) {
            return item.label === label
          })
          const tabs = state.tabs.slice()
          tabs.splice(index >= 0 ? index + 1 : tabs.length, 0, tab)
          return {
            tabs,
            activeLabel: tab.label,
            deviceByLabel: deviceMapOf(tabs)
          }
        })
      },

      closeOthers: async function (label) {
        await POST_BROWSER_CLOSE_OTHERS(label)
        set(function (state) {
          const tabs = state.tabs.filter(function (tab) {
            return tab.label === label
          })
          return {
            tabs,
            activeLabel: label,
            deviceByLabel: deviceMapOf(tabs)
          }
        })
      },

      /**
       * 拖拽排序。
       *
       * 先本地排（拖完立刻定住，不等 IPC 往返），再让 Rust 按同一顺序落盘 ——
       * Rust 随后广播的 `tabs-changed` 会带回同样的顺序，两边不会打架。
       * 失败就回灌快照，别让 UI 停在一个 Rust 不认的顺序上。
       */
      reorderTabs: async function (labels) {
        set(function (state) {
          const byLabel = new Map(
            state.tabs.map(function (tab) {
              return [tab.label, tab] as const
            })
          )
          const tabs: BrowserTab[] = []
          for (const label of labels) {
            const tab = byLabel.get(label)
            if (!tab) continue
            tabs.push(tab)
            byLabel.delete(label)
          }
          // 拖拽途中新开的 tab 不在 labels 里：留在末尾，别丢
          for (const tab of byLabel.values()) tabs.push(tab)
          return { tabs }
        })
        try {
          await PUT_BROWSER_TABS_ORDER(labels)
        } catch (error) {
          console.warn('browser: 标签排序失败，回灌快照', error)
          try {
            const snapshot = await GET_BROWSER_TABS()
            get().adoptSnapshot({ tabs: snapshot.tabs, active: snapshot.active })
          } catch (hydrateError) {
            console.warn('browser: 排序失败后回灌也失败', hydrateError)
          }
        }
      },

      navigateActive: async function (input) {
        const label = get().activeLabel
        const url = parseAddress(input)
        if (!label || !url) return
        try {
          await PUT_BROWSER_URL(label, url)
        } catch (error) {
          await recoverMissingTab(error)
          throw error
        }
        get().writeTabUrl(label, url)
      },

      writeTabUrl: function (label, url, sameDocument) {
        set(function (state) {
          return {
            tabs: state.tabs.map(function (tab) {
              if (tab.label !== label) return tab
              // 硬导航换文档：旧标题作废；SPA 同文档保留 title，避免闪成 host
              if (sameDocument) return { ...tab, url }
              return { ...tab, url, title: '' }
            })
          }
        })
      },

      hydrate: async function () {
        const snapshot = await GET_BROWSER_TABS()
        get().adoptSnapshot({ tabs: snapshot.tabs, active: snapshot.active })
      }
    }
  })
)

/**
 * 「没有这个 tab」= Rust 侧已经把这个标签清掉了（孤儿回收 / 别处关闭），
 * 前端还留着一条幽灵记录。这时必须回灌一次快照，否则后续每个操作（包括刷新、
 * 切标签）都会踩同一个错，看起来就是「整个面板坏了」。
 */
async function recoverMissingTab(error: unknown): Promise<void> {
  if (!(error instanceof Error) || !error.message.includes('没有这个 tab')) return
  try {
    const snapshot = await GET_BROWSER_TABS()
    useBrowserStore.getState().adoptSnapshot({ tabs: snapshot.tabs, active: snapshot.active })
  } catch (hydrateError) {
    console.warn('browser: 幽灵标签回收后回灌失败', hydrateError)
  }
}

/** 订阅 Rust 广播的 tab 变更（agent 开页 / 孤儿清理），只装一次 */
let tabsChangedBound = false
function bindBrowserTabsChanged() {
  if (tabsChangedBound) return
  tabsChangedBound = true
  void listen<BrowserSnapshot>('browser://tabs-changed', function (event) {
    useBrowserStore.getState().adoptSnapshot(event.payload)
  }).catch(function (error: unknown) {
    tabsChangedBound = false
    console.warn('browser: 订阅 tabs-changed 失败', error)
  })
}

bindBrowserTabsChanged()

export { useBrowserStore }
export type { BrowserState }
