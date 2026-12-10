/**
 * 右栏「浏览器」面板。
 *
 * 页面本身不是 HTML —— 是窗口级原生子 webview，由 Rust `set_bounds` 精确盖在
 * 下面这个占位 div 上。所以：
 * - 占位 div 只负责**量尺寸**；浮层让位时再叠一层变暗截图（VS Code Simple Browser）；
 * - 顶部 tab 行与地址栏都在占位区之外，因此可以正常点击；
 * - 切走页签 / 卸载本组件时必须 `visible(false)`，否则 webview 会一直悬在其他
 *   面板上面。
 */
import { Icon } from '@iconify/react/offline'
import { useAui } from '@assistant-ui/react'
import { Button } from '@cogito/design/components/button'
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent
} from '@dnd-kit/core'
import { restrictToHorizontalAxis, restrictToParentElement } from '@dnd-kit/modifiers'
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates
} from '@dnd-kit/sortable'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { clsx } from 'clsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

import { attachImageData } from '@/features/agent/attachment'
import {
  PUT_BROWSER_URL,
  POST_BROWSER_DEVTOOLS,
  GET_BROWSER_PROBE,
  GET_BROWSER_PAGE,
  POST_BROWSER_RELOAD,
  POST_BROWSER_SCREENSHOT,
  PUT_BROWSER_DEVICE,
  POST_BROWSER_PICKER,
  DELETE_BROWSER_PICKER,
  PUT_BROWSER_VISIBLE,
} from '@/apis/browser'
import { formatAddress, formatTabTitle } from '@/features/browser/address'
import { describeDevice, fitFor, isUsableDevice } from '@/features/browser/device'
import type { BoxSize, DeviceProfile } from '@/features/browser/device'
import {
  findInstantOmniboxSuggestions,
  findLocalOmniboxSuggestions,
  findRemoteOmniboxSuggestions,
  findSessionOmniboxSuggestions,
  mergeOmniboxSuggestions,
  resolveAddressCommit,
  type OmniboxSuggestion
} from '@/features/browser/omnibox'
import { useBrowserRect } from '@/features/browser/rect'
import { useBrowserStore } from '@/features/browser/store'
import { useBrowserEvents } from '@/features/browser/use-browser-events'
import { recordBrowserVisit } from '@/features/browser/visit-history'
import { findSelfDebugUrl } from '@/features/window/shell-mode'
import { OMNIBAR_UI } from '@/features/command-bar/constants'
import { useHorizontalWheelScroll } from '@/hooks/use-horizontal-wheel-scroll'

import { AsideBrowserAddress } from './aside-browser-address'
import { AsideBrowserPage } from './aside-browser-page'
import { AsideBrowserDevice } from './aside-browser-device'
import { AsideBrowserNetwork } from './aside-browser-network'
import { AsideBrowserTab, AsideBrowserTabOverlay } from './aside-browser-tab'

function reportError(error: unknown) {
  toast.error(error instanceof Error ? error.message : String(error))
}

/**
 * 面板内的两个视图。
 *
 * 只有 `page` 让原生 webview 可见 —— `network` 是纯 HTML，
 * 不 `visible(false)` 的话整块区域会被 webview 盖住（原生图层永远在上）。
 */
type BrowserView = 'page' | 'network'

/** 切回页面视图到重新截图之间等合成，否则截到空白 */
const SHOW_SETTLE_MS = 250

function AsideBrowser() {
  const aui = useAui()
  const tabs = useBrowserStore(function (state) {
    return state.tabs
  })
  const activeLabel = useBrowserStore(function (state) {
    return state.activeLabel
  })
  const duplicateTab = useBrowserStore(function (state) {
    return state.duplicateTab
  })
  const closeOthers = useBrowserStore(function (state) {
    return state.closeOthers
  })
  const toSortable = useBrowserStore(function (state) {
    return state.toSortable
  })
  const [draft, updateDraft] = useState('')
  const [view, updateView] = useState<BrowserView>('page')
  /** 标签栏容器：滚轮横滚 + dnd-kit 的 autoScroll 都作用在它身上 */
  const tabTrackRef = useRef<HTMLDivElement>(null)
  useHorizontalWheelScroll(tabTrackRef)
  /** 哪个标签页的「更多操作」菜单开着（右键或 ⋮ 触发） */
  const [menuLabel, updateMenuLabel] = useState<string | null>(null)

  /** 拖动中的标签：用于渲染 `DragOverlay` 里那个跟着指针走的副本 */
  const [draggingLabel, updateDraggingLabel] = useState<string | null>(null)

  /** 拖拽排序的传感器：指针要真移动 6px 才算拖，否则「点一下标签」和
   * 「右键开菜单」都可能被当成拖拽的开头。
   */
  const tabSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )
  /**
   * 拖完 pointerup 之后还会跟一下 click（dnd-kit 不替我们吞），
   * 那一下不能当成「激活这个标签」—— 否则拖走 A 反倒把 A 选中了。
   */
  const suppressTabClickRef = useRef(false)
  const readTabClickSuppressed = useCallback(function () {
    return suppressTabClickRef.current
  }, [])
  /** `SortableContext` 的 items：只在 tabs 变化时才重算引用 */
  const tabLabels = useMemo(
    function () {
      return tabs.map(function (tab) {
        return tab.label
      })
    },
    [tabs]
  )
  /** 拖动中的标签（overlay 的内容）；拖拽途中被关掉就自然变回 undefined */
  const draggingTab = tabs.find(function (tab) {
    return tab.label === draggingLabel
  })
  const [isPicking, updatePicking] = useState(false)
  const pickingLabelRef = useRef<string | null>(null)
  /** 对齐 Chrome：聚焦编辑地址栏时不被页面导航覆盖 */
  const isEditingAddressRef = useRef(false)
  const [omniboxRows, updateOmniboxRows] = useState<OmniboxSuggestion[]>([])
  const [omniboxOpen, updateOmniboxOpen] = useState(false)
  const [omniboxIndex, updateOmniboxIndex] = useState(0)
  const omniboxAbortRef = useRef<AbortController | null>(null)
  const omitBlurCloseRef = useRef(false)
  /** Esc / 刚提交过的那一次失焦不得把输入回落掉（VS Code `_suppressBlurRevert` 同款） */
  const suppressBlurRevertRef = useRef(false)
  /** 用户是否真的动过建议列表：没动过就不让「默认高亮行」劫持回车 */
  const omniboxTouchedRef = useRef(false)
  /** 从 network 视图切回页面后延后截图的那一次定时器：卸载 / 再次截图时都要清掉 */
  const captureTimerRef = useRef<number | null>(null)

  const activeTab = tabs.find(function (tab) {
    return tab.label === activeLabel
  })

  /** 每个 tab 各自的设备（Rust 快照回灌，agent 改了也会跟着变） */
  const deviceByLabel = useBrowserStore(function (state) {
    return state.deviceByLabel
  })
  const activeDevice = activeLabel ? (deviceByLabel[activeLabel] ?? null) : null
  /** 面板（去掉内边距）的可用尺寸：fit 与盒子尺寸都由它算 */
  const [panelBox, updatePanelBox] = useState<BoxSize>({ width: 0, height: 0 })
  const panelRef = useRef<HTMLDivElement | null>(null)
  /** 上一次真正下发过的「设备 + fit」，避免每帧 ResizeObserver 都打一次 IPC */
  const appliedRef = useRef('')
  /** 统一 apply 的代数：过期应答不得回写 store / 清掉 key */
  const applyGenerationRef = useRef(0)
  // 只有 page 视图才量尺寸：其他视图时占位 div 不存在，webview 也应该是隐藏的
  const {
    ref: surfaceRef,
    isPaused,
    pauseSrc
  } = useBrowserRect(
    activeTab !== undefined && view === 'page',
    activeLabel,
    activeTab?.url ?? null
  )

  function deviceApplyKey(label: string, device: DeviceProfile, nextFit: number): string {
    return [
      label,
      `${device.width}x${device.height}`,
      String(device.dpr),
      String(device.mobile),
      device.userAgent ?? '',
      nextFit.toFixed(3)
    ].join('|')
  }

  /** 盒子四周留白：不留位置会被面板边缘裁掉 */
  const DEVICE_GUTTER = 12

  // 面板尺寸：设备盒子按它算 fit。拉宽 / 拉窄右栏时只有 fit 和角标变，视口不变。
  useEffect(
    function () {
      const node = panelRef.current
      if (view !== 'page' || !node) return
      function measure() {
        if (!node) return
        const rect = node.getBoundingClientRect()
        updatePanelBox({ width: rect.width, height: rect.height })
      }
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(node)
      return function () {
        observer.disconnect()
      }
    },
    [view]
  )

  const usableBox: BoxSize = {
    width: Math.max(0, panelBox.width - DEVICE_GUTTER * 2),
    height: Math.max(0, panelBox.height - DEVICE_GUTTER * 2)
  }
  const fit = isUsableDevice(activeDevice) ? fitFor(activeDevice, usableBox) : 1
  const deviceBox = isUsableDevice(activeDevice)
    ? {
        width: Math.max(1, Math.round(activeDevice.width * fit)),
        height: Math.max(1, Math.round(activeDevice.height * fit))
      }
    : null

  // 面板尺寸变化 / 切到有设备的 tab → 重算 fit 并下发。
  // 用 120ms 防抖：拖动 splitter 会连续触发，逐帧打 IPC 会把 CDP 队列堵住。
  useEffect(
    function () {
      if (!activeLabel || !isUsableDevice(activeDevice)) return
      const key = deviceApplyKey(activeLabel, activeDevice, fit)
      if (appliedRef.current === key) return
      const timer = window.setTimeout(function () {
        const generation = (applyGenerationRef.current += 1)
        appliedRef.current = key
        void PUT_BROWSER_DEVICE(activeLabel, activeDevice, fit)
          .then(function (result) {
            if (generation !== applyGenerationRef.current) return
            // 以 Rust 回传的档案为准（它会夹 fit、并记录缩放通道）
            useBrowserStore.getState().setDevice(activeLabel, result.device ?? activeDevice)
          })
          .catch(function (error: unknown) {
            if (generation !== applyGenerationRef.current) return
            appliedRef.current = ''
            console.warn('browser: 应用设备模拟失败', error)
          })
      }, 120)
      return function () {
        window.clearTimeout(timer)
      }
    },
    [activeLabel, activeDevice, fit]
  )

  function haltPicker(label: string | null | undefined) {
    if (!label) return
    pickingLabelRef.current = null
    updatePicking(false)
    void DELETE_BROWSER_PICKER(label).catch(function (error: unknown) {
      console.warn('browser: 结束元素拾取失败', error)
    })
  }

  const { canGoBack, canGoForward, sessionHistoryRef } = useBrowserEvents({
    activeLabel,
    omniboxOpen,
    aui,
    pickingLabelRef,
    haltPicker,
    updatePicking
  })

  // 卸载（切页签 / 收起右栏）时让位 + 结束拾取
  useEffect(function () {
    return function () {
      if (captureTimerRef.current !== null) {
        window.clearTimeout(captureTimerRef.current)
        captureTimerRef.current = null
      }
      haltPicker(pickingLabelRef.current)
      void PUT_BROWSER_VISIBLE(false).catch(reportError)
    }
  }, [])

  // 视图切换：离开页面视图必须立刻让位。
  // 切**回** page 时不由这里放出来 —— 交给 `useBrowserRect`，它会先看有没有浮层压着，
  // 否则「下拉菜单开着 → 切回页面」会把 webview 顶到菜单上面。
  useEffect(
    function () {
      if (view !== 'page') {
        haltPicker(pickingLabelRef.current ?? activeLabel)
        void PUT_BROWSER_VISIBLE(false).catch(reportError)
      }
    },
    [view, activeLabel]
  )

  // 切 tab：停掉上一个 tab 的拾取
  useEffect(
    function () {
      const previous = pickingLabelRef.current
      if (previous && previous !== activeLabel) {
        haltPicker(previous)
      }
    },
    [activeLabel]
  )

  // 切 tab 或页面跳转后，地址栏跟上真实地址（聚焦编辑时除外，对齐 Chrome）
  const activeUrl = activeTab?.url ?? ''
  useEffect(
    function () {
      if (isEditingAddressRef.current) return
      updateDraft(formatAddress(activeUrl))
    },
    [activeUrl]
  )

  // omnibox：即时 → 本地历史 → 会话 → 远程 AS
  useEffect(
    function () {
      if (!omniboxOpen) return
      const instant = findInstantOmniboxSuggestions(draft)
      const local = findLocalOmniboxSuggestions(draft)
      updateOmniboxRows(mergeOmniboxSuggestions(instant, local, [], []))
      updateOmniboxIndex(0)

      omniboxAbortRef.current?.abort()
      const controller = new AbortController()
      omniboxAbortRef.current = controller
      const timer = window.setTimeout(function () {
        void (async function () {
          const session = findSessionOmniboxSuggestions(draft, sessionHistoryRef.current)
          if (controller.signal.aborted) return
          const remote = draft.trim()
            ? await findRemoteOmniboxSuggestions(draft, controller.signal)
            : []
          if (controller.signal.aborted) return
          updateOmniboxRows(mergeOmniboxSuggestions(instant, local, session, remote))
        })()
      }, OMNIBAR_UI.DEBOUNCE_MS)

      return function () {
        window.clearTimeout(timer)
        controller.abort()
      }
    },
    [draft, omniboxOpen, sessionHistoryRef]
  )

  // Esc 取消拾取
  useEffect(
    function () {
      if (!isPicking) return
      function onKeyDown(event: KeyboardEvent) {
        if (event.key !== 'Escape') return
        event.preventDefault()
        haltPicker(pickingLabelRef.current ?? activeLabel)
      }
      window.addEventListener('keydown', onKeyDown)
      return function () {
        window.removeEventListener('keydown', onKeyDown)
      }
    },
    [isPicking, activeLabel]
  )

  /**
   * 切换 / 退出设备模拟。
   *
   * 前端只出尺寸与 fit，覆盖由 Rust 下发；返回值里带页面**自报**的视口，
   * 拿它做 toast 才有验证意义（否则只是把参数念一遍）。
   */
  function changeDevice(next: DeviceProfile | null) {
    const label = activeLabel
    if (!label) return
    const nextFit = isUsableDevice(next) ? fitFor(next, usableBox) : 1
    const generation = (applyGenerationRef.current += 1)
    appliedRef.current = isUsableDevice(next) ? deviceApplyKey(label, next, nextFit) : ''
    void PUT_BROWSER_DEVICE(label, next, nextFit)
      .then(function (result) {
        if (generation !== applyGenerationRef.current) return
        useBrowserStore.getState().setDevice(label, result.device ?? next)
        if (!next) {
          toast.success('已退出设备模拟')
          return
        }
        const readback = result.readback
        toast.success(`已切到 ${describeDevice(result.device ?? next, result.fit ?? nextFit)}`, {
          description: readback
            ? `页面实际视口 ${readback.innerWidth}×${readback.innerHeight} · DPR ${readback.dpr}${
                readback.pointerCoarse ? ' · pointer: coarse' : ''
              }`
            : undefined
        })
      })
      .catch(function (error: unknown) {
        if (generation !== applyGenerationRef.current) return
        appliedRef.current = ''
        reportError(error)
      })
  }

  function toggleElementPicker() {
    if (!activeLabel) return
    if (view !== 'page') {
      updateView('page')
    }
    if (isPicking || pickingLabelRef.current === activeLabel) {
      haltPicker(activeLabel)
      return
    }
    pickingLabelRef.current = activeLabel
    updatePicking(true)
    void POST_BROWSER_PICKER(activeLabel)
      .then(function () {
        toast.message('在页面上点击要选的元素，Esc 取消')
      })
      .catch(function (error: unknown) {
        pickingLabelRef.current = null
        updatePicking(false)
        reportError(error)
      })
  }

  function closeOmnibox() {
    omniboxTouchedRef.current = false
    updateOmniboxOpen(false)
    updateOmniboxRows([])
    updateOmniboxIndex(0)
  }

  function navigateOmnibox(targetUrl: string) {
    closeOmnibox()
    isEditingAddressRef.current = false
    updateDraft(formatAddress(targetUrl))
    const store = useBrowserStore.getState()
    if (view !== 'page') updateView('page')
    void recordBrowserVisit(targetUrl, null)
    const label = store.activeLabel
    if (!label) {
      void store.openTab(targetUrl).catch(reportError)
      return
    }
    void PUT_BROWSER_URL(label, targetUrl)
      .then(function () {
        store.writeTabUrl(label, targetUrl)
      })
      .catch(reportError)
  }

  /**
   * 地址栏提交：同一个地址 → 刷新，其余 → 导航（Chrome 行为）。
   *
   * 这一条曾经是「改了地址毫无反应」的现场：老实现只靠 form 的隐式提交 +
   * `omniboxRows[0]`（默认高亮行），两者都不保证「用户敲的地址真的被拿去导航」。
   */
  function submitAddress(event?: React.FormEvent) {
    event?.preventDefault()
    // 只有用户真的动过建议列表，才让高亮行接管回车
    const highlighted =
      omniboxOpen && omniboxTouchedRef.current ? omniboxRows[omniboxIndex]?.target.url : undefined
    const commit = resolveAddressCommit({
      text: draft,
      currentUrl: activeUrl,
      highlightedUrl: highlighted
    })
    if (!commit) return

    suppressBlurRevertRef.current = true
    closeOmnibox()
    isEditingAddressRef.current = false

    if (commit.kind === 'reload') {
      // 地址没改动 = 刷新当前页；老实现这里会直接 return，用户只看到「什么都没发生」
      updateDraft(formatAddress(activeUrl))
      const label = useBrowserStore.getState().activeLabel
      if (label) void POST_BROWSER_RELOAD(label).catch(reportError)
      return
    }
    navigateOmnibox(commit.url)
  }

  function pickOmniboxRow(row: OmniboxSuggestion) {
    navigateOmnibox(row.target.url)
  }

  function openBlankTab() {
    // 新 tab 必须在 page 视图，否则占位未挂、rect/visible 不上报，webview 建了也看不见
    if (view !== 'page') updateView('page')
    void useBrowserStore.getState().openTab().catch(reportError)
  }

  /** 自载本应用（embedded 降级壳），供 agent 在右栏调试前端 */
  function openSelfApp() {
    if (view !== 'page') updateView('page')
    const url = findSelfDebugUrl('/agent/chat')
    void useBrowserStore
      .getState()
      .openTab(url)
      .then(function () {
        toast.success('已打开本应用（嵌入调试）')
      })
      .catch(reportError)
  }

  function closeTab(label: string) {
    void useBrowserStore.getState().closeTab(label).catch(reportError)
  }

  function activateTab(label: string) {
    void useBrowserStore.getState().activateTab(label).catch(reportError)
  }

  /**
   * 截图并**直接加进会话输入框**（不另开预览层）。
   *
   * 两个坑：
   * 1. 控件被隐藏时合成器不出帧，截到的是空白 —— 所以会保证页面视图下才截；
   * 2. 从 network 视图切回页面后 webview 需要重新合成，立刻截也是空白，
   *    所以等一个 `SHOW_SETTLE_MS`。
   */
  function captureIntoComposer() {
    if (!activeLabel) return
    const name = `浏览器截图-${formatTabTitle(activeTab?.url ?? '', activeTab?.title)}.png`

    function shoot() {
      void POST_BROWSER_SCREENSHOT(activeLabel as string)
        .then(function (result) {
          return attachImageData(aui, `data:${result.mimeType};base64,${result.base64}`, name)
        })
        .then(function () {
          toast.success('已把当前页面截图加到输入框')
        })
        .catch(reportError)
    }

    if (view === 'page') {
      shoot()
      return
    }
    updateView('page')
    if (captureTimerRef.current !== null) window.clearTimeout(captureTimerRef.current)
    captureTimerRef.current = window.setTimeout(function () {
      captureTimerRef.current = null
      shoot()
    }, SHOW_SETTLE_MS)
  }

  /**
   * 关闭全部标签页。
   *
   * 顺序关而不是 `Promise.all`：每个 `close` 都会改 Rust 状态并广播快照，
   * 并发关会让后一次快照覆盖前一次，UI 出现「关了一半又回来」的抖动。
   */
  async function closeAllTabs() {
    const labels = useBrowserStore.getState().tabs.map(function (tab) {
      return tab.label
    })
    for (const label of labels) {
      try {
        await useBrowserStore.getState().closeTab(label)
      } catch (error) {
        reportError(error)
      }
    }
  }

  /** 自检：agent 的四项能力（读 / 网络 / 拦截 / 截图）加真实读取结果 */
  function probeChannel() {
    if (!activeLabel) return
    const label = activeLabel
    void Promise.all([GET_BROWSER_PROBE(label), GET_BROWSER_PAGE(label, 'outline', 20)])
      .then(function ([probe, read]) {
        const canRead = probe.evaluate.ok
        const network = probe.network.ok
        const intercept = probe.intercept.ok
        const shot = probe.screenshot.ok
        const shotKb = probe.screenshot.base64Length
          ? ` ${Math.round(probe.screenshot.base64Length / 1024)}KB`
          : ''
        // 设备模拟单独一项：能不能覆盖 / 走哪条缩放通道，只有实测才知道
        const emulation = probe.emulation.ok
        const channel = probe.emulation.scaleChannel
        const emuText =
          channel && channel !== 'none'
            ? `模拟 ${emulation ? '✓' : '✗'}(${channel})`
            : `模拟 ${emulation ? '✓' : '✗'}`
        const summary = [
          `读 ${canRead ? '✓' : '✗'}`,
          `网络 ${network ? '✓' : '✗'}`,
          `拦截 ${intercept ? '✓' : '✗'}`,
          `截图 ${shot ? '✓' : '✗'}${shotKb}`,
          emuText
        ].join(' · ')

        if (canRead && network && intercept && shot && emulation) {
          toast.success(`agent 通道就绪：${summary}`, {
            description: `当前页「${read.title || '无标题'}」识别到 ${read.items?.length ?? 0} 个可交互元素`
          })
          return
        }
        if (canRead && network && intercept && shot && !emulation) {
          toast.warning(`agent 通道受限：${summary}`, {
            description: '设备模拟不可用（Emulation 域被拒）：H5 移动端预览会退化成只能改窗口宽度'
          })
          console.warn('browser: 设备模拟探测明细', probe.emulation)
          return
        }
        toast.warning(`agent 通道受限：${summary}`, {
          description:
            probe.intercept.echo === '__timeout__'
              ? '拦截请求超时：当前页面可能不是真实站点（about:blank 之类），换个地址再试'
              : undefined
        })
        console.warn('browser: 通道探测明细', probe, read)
      })
      .catch(reportError)
  }

  function handleTabDragStart(event: DragStartEvent) {
    suppressTabClickRef.current = true
    updateDraggingLabel(String(event.active.id))
  }

  function handleTabDragCancel() {
    suppressTabClickRef.current = false
    updateDraggingLabel(null)
  }

  /**
   * 拖完把新顺序交给 store。
   *
   * 只在这里算一次「从哪挪到哪」，具体排序与落盘都在 `toSortable` 里：
   * 本地先排（不等 IPC）、Rust 再落盘，两边一致。
   */
  function handleTabDragEnd(event: DragEndEvent) {
    // overlay 先收，它不该参与落位之后的任何一帧
    updateDraggingLabel(null)
    // click 紧跟在 pointerup 之后派发：等这一轮事件走完再解除抑制
    window.setTimeout(function () {
      suppressTabClickRef.current = false
    }, 0)
    const over = event.over
    if (over === null || event.active.id === over.id) return
    const labels = tabLabels.slice()
    const from = labels.indexOf(String(event.active.id))
    const to = labels.indexOf(String(over.id))
    if (from < 0 || to < 0) return
    const [moved] = labels.splice(from, 1)
    if (moved === undefined) return
    labels.splice(to, 0, moved)
    void toSortable(labels)
  }

  function handleTabMenuOpenChange(label: string, open: boolean) {
    updateMenuLabel(open ? label : null)
  }

  function handleDuplicateTab(label: string) {
    void duplicateTab(label).catch(reportError)
  }

  function handleCloseOthersTab(label: string) {
    void closeOthers(label).catch(reportError)
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/*****
       * 标签页：可拖拽排序（dnd-kit）。
       *
       * 这里不再用 `Glide.X`：它在内层套了 `rotate(90deg)`，dnd-kit 下发的
       * `translate` 会被那个旋转带偏 90°（拖动时标签往上下跑）；而且
       * `.xInner > * { flex-shrink: 0 }` 让 tab 永远只有内容宽、右边全是死空间。
       *****/}
      <div className="flex shrink-0 items-center gap-1 border-b px-1.5 py-1">
        <DndContext
          sensors={tabSensors}
          collisionDetection={closestCenter}
          // 只许左右拖，且不许拖出标签栏（父元素 = 那排 grid 容器）
          modifiers={[restrictToHorizontalAxis, restrictToParentElement]}
          onDragStart={handleTabDragStart}
          onDragEnd={handleTabDragEnd}
          onDragCancel={handleTabDragCancel}>
          <SortableContext
            items={tabLabels}
            strategy={horizontalListSortingStrategy}>
            {/*****
             * 宽度约束写在**容器**上：`auto-cols-[minmax(104px,240px)]` = clamp(104, 均分, 240)。
             * `grid-flow-col` 保证永远是单行（tab 条不能换行成两排）；
             * 轨道总宽超过容器时由 overflow-x 滚动，而不是把标签压到 104 以下。
             *****/}
            <div
              ref={tabTrackRef}
              className="grid min-w-0 flex-1 auto-cols-[minmax(104px,240px)] grid-flow-col items-center gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain">
              {tabs.map(function (tab) {
                return (
                  <AsideBrowserTab
                    key={tab.label}
                    tab={tab}
                    active={tab.label === activeLabel}
                    menuOpen={menuLabel === tab.label}
                    canCloseOthers={tabs.length > 1}
                    onActivate={activateTab}
                    onClose={closeTab}
                    onDuplicate={handleDuplicateTab}
                    onCloseOthers={handleCloseOthersTab}
                    onCloseAll={closeAllTabs}
                    onMenuOpenChange={handleTabMenuOpenChange}
                    isClickSuppressed={readTabClickSuppressed}
                  />
                )
              })}
            </div>
          </SortableContext>
          {/*****
           * `dropAnimation` 关掉：放下时源节点已瞬间落到新位置，
           * 再让 overlay 飞回去会出现两个标签同时闪一下。
           *****/}
          <DragOverlay dropAnimation={null}>
            {draggingTab === undefined ? null : <AsideBrowserTabOverlay tab={draggingTab} />}
          </DragOverlay>
        </DndContext>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="新建标签页"
          title="新建标签页"
          className="text-muted-foreground hover:text-foreground shrink-0"
          onClick={openBlankTab}>
          <Icon icon="lucide:plus" />
        </Button>

        {/*****
         * 工具与标签同排：只有左边的 Glide 会横向滚动，这一组永远固定。
         * 只把高频的留在外面（网络视图 / 设备 / 截图），其余收进「更多」，
         * 否则窄面板里标签区会被挤到只剩几十像素。
         *****/}
        <div className="bg-border mx-0.5 h-4 w-px shrink-0" />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="切换网络列表"
          title="网络请求列表（可屏蔽某条请求）"
          disabled={activeTab === undefined}
          className={clsx(
            'shrink-0',
            view === 'network'
              ? 'bg-primary/10 text-primary'
              : 'text-muted-foreground hover:text-foreground'
          )}
          onClick={function () {
            updateView(view === 'network' ? 'page' : 'network')
          }}>
          <Icon icon="lucide:activity" />
        </Button>
        <AsideBrowserDevice
          device={activeDevice}
          disabled={activeTab === undefined}
          onSelect={changeDevice}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="截图并加入输入框"
          title="截图并加入输入框"
          disabled={activeTab === undefined}
          className="text-muted-foreground hover:text-foreground shrink-0"
          onClick={captureIntoComposer}>
          <Icon icon="lucide:camera" />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="更多浏览器工具"
                title="更多工具"
                className={clsx(
                  'shrink-0',
                  isPicking
                    ? 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              />
            }>
            <Icon icon="lucide:ellipsis" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-52">
            <DropdownMenuItem
              disabled={activeTab === undefined}
              onClick={toggleElementPicker}>
              <Icon icon="lucide:mouse-pointer-2" />
              <span>{isPicking ? '取消选择元素' : '选择页面元素'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={activeTab === undefined}
              onClick={function () {
                if (!activeLabel) return
                void POST_BROWSER_DEVTOOLS(activeLabel).catch(reportError)
              }}>
              <Icon icon="lucide:bug" />
              <span>打开开发者工具</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={activeTab === undefined}
              onClick={probeChannel}>
              <Icon icon="lucide:zap" />
              <span>自检 agent 通道</span>
            </DropdownMenuItem>
            {/* 只在 dev：正式包的右栏是浏览器，不自载本应用的样子 */}
            {import.meta.env.DEV ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={openSelfApp}>
                  <Icon icon="lucide:app-window" />
                  <span>在本面板打开本应用</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <AsideBrowserAddress
        draft={draft}
        activeUrl={activeUrl}
        activeLabel={activeLabel}
        activeTab={activeTab}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        omniboxOpen={omniboxOpen}
        omniboxRows={omniboxRows}
        omniboxIndex={omniboxIndex}
        isEditingAddressRef={isEditingAddressRef}
        omniboxTouchedRef={omniboxTouchedRef}
        suppressBlurRevertRef={suppressBlurRevertRef}
        omitBlurCloseRef={omitBlurCloseRef}
        updateDraft={updateDraft}
        updateOmniboxOpen={updateOmniboxOpen}
        updateOmniboxIndex={updateOmniboxIndex}
        closeOmnibox={closeOmnibox}
        submitAddress={submitAddress}
        pickOmniboxRow={pickOmniboxRow}
      />

      <AsideBrowserPage
        view={view}
        panelRef={panelRef}
        surfaceRef={surfaceRef}
        deviceBox={deviceBox}
        activeDevice={activeDevice}
        fit={fit}
        isPaused={isPaused}
        pauseSrc={pauseSrc}
        activeTab={activeTab}
      />

      {/***** 网络视图：纯 HTML，webview 已让位 *****/}
      {view === 'network' ? (
        activeLabel ? (
          <AsideBrowserNetwork label={activeLabel} />
        ) : (
          <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center text-xs">
            先打开一个标签页
          </div>
        )
      ) : null}
    </div>
  )
}

export { AsideBrowser }
