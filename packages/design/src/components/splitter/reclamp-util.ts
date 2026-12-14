/**
 * Splitter 的尺寸重算（纯函数）：组件只决定「何时算」，怎么算都在这里。
 *
 * 三个概念必须分开，混在一起就会「压扁一次、永久 0 宽」：
 * - **折叠意图**（`collapsed`）：只由命令（collapse / expand / setLayout）决定，不从当前尺寸推断
 * - **用户像素宽**（`preservePixel` 快照）：用户拖出来的宽度，被挤窄时不覆盖
 * - **挤压**：容器装不下时按份额等比缩小，恢复后原样弹回
 */

import { autoPtgSizes, fitPtgSizes, limitPtgSizes, sizeToPtg } from './size-util'
import type { PaneItem } from './types'

const COLLAPSED_EPS_PX = 0.5

interface ReclampInput {
  panes: readonly PaneItem[]
  prevPtgs: number[]
  prevPx: number
  nextPx: number
  /** 折叠意图，按 pane 顺序；true 表示「调用方要它宽 0」，不是「它现在刚好宽 0」 */
  collapsed: readonly boolean[]
  snapshots: Readonly<Record<string, number>>
}

interface ReclampResult {
  ptgs: number[]
  snapshots: Record<string, number>
}

interface BootstrapInput {
  panes: readonly PaneItem[]
  /** id → 0..100 百分比 */
  layout?: Record<string, number>
  containerPx: number
}

interface BootstrapResult {
  ptgs: number[]
  /** 由首屏布局推断的折叠意图（存的是 0 就是收起） */
  collapsed: boolean[]
}

function findMinMaxPtg(pane: PaneItem, px: number) {
  const min = sizeToPtg(pane.min, px) ?? 0
  const max = sizeToPtg(pane.max, px) ?? 1
  return { min, max }
}

/** 首屏比例：显式布局 → pane.defaultSize → 余量均分 */
function bootstrapPtgSizes(input: BootstrapInput): BootstrapResult {
  const { panes, layout, containerPx: px } = input
  if (panes.length === 0 || px <= 0) {
    return {
      ptgs: [],
      collapsed: panes.map(function () {
        return false
      })
    }
  }

  const fromLayout: (number | undefined)[] = panes.map(function (pane) {
    const stored = layout?.[pane.id]
    if (typeof stored === 'number' && Number.isFinite(stored)) return stored / 100
    return sizeToPtg(pane.defaultSize, px)
  })
  const mins = panes.map(function (pane) {
    return findMinMaxPtg(pane, px).min
  })
  const maxes = panes.map(function (pane) {
    return findMinMaxPtg(pane, px).max
  })

  const collapsed = fromLayout.map(function (size, index) {
    if (size === undefined) return false
    return size * px <= panes[index]!.collapsedSize + COLLAPSED_EPS_PX
  })

  let next = autoPtgSizes(fromLayout, mins, maxes)
  next = limitPtgSizes(next, mins, collapsed)
  // 夹完 min 后总和可能超过 1（窄窗下三栏 min 就装不下），再按 min/max 拟合回 100%：
  // pane 是 shrink-0，不拟合的话超出部分会被裁在右/下边缘。
  next = fitPtgSizes(next, mins, maxes)
  next = next.map(function (size, index) {
    if (!collapsed[index]) return size
    return panes[index]!.collapsedSize / px
  })
  return { ptgs: next, collapsed }
}

/** 显式栏已经占了多少比例；返回值 < 0 表示这一屏装不下 */
function findFreePtg(explicit: readonly (number | undefined)[]) {
  let fixed = 0
  for (const value of explicit) {
    if (value !== undefined) fixed += value
  }
  return 1 - fixed
}

/** 装不下：折叠栏保持 collapsedSize，其余栏按上一帧像素宽等比压缩 */
function squeezePtgSizes(
  input: ReclampInput,
  explicit: readonly (number | undefined)[],
  basePx: number
): number[] {
  const { panes, prevPtgs, nextPx, collapsed } = input
  const collapsedPx = panes.reduce(function (sum, pane, index) {
    return collapsed[index] ? sum + pane.collapsedSize : sum
  }, 0)
  const budget = Math.max(0, nextPx - collapsedPx)

  const wantPx = panes.map(function (_pane, index) {
    if (collapsed[index]) return 0
    const value = explicit[index]
    if (value !== undefined) return value * nextPx
    return (prevPtgs[index] ?? 0) * (basePx > 0 ? basePx : nextPx)
  })
  const total = wantPx.reduce(function (sum, size) {
    return sum + size
  }, 0)
  if (total <= Number.EPSILON) {
    const openCount = collapsed.filter(function (flag) {
      return !flag
    }).length
    const openPtg = openCount > 0 ? budget / nextPx / openCount : 0
    return panes.map(function (pane, index) {
      return collapsed[index] ? pane.collapsedSize / nextPx : openPtg
    })
  }
  const scale = total > budget ? budget / total : 1

  return panes.map(function (pane, index) {
    if (collapsed[index]) return pane.collapsedSize / nextPx
    return ((wantPx[index] ?? 0) * scale) / nextPx
  })
}

function reclampPtgSizes(input: ReclampInput): ReclampResult {
  const { panes, prevPtgs, prevPx, nextPx, collapsed } = input
  const snapshots = { ...input.snapshots }
  if (panes.length === 0 || nextPx <= 0 || prevPtgs.length !== panes.length) {
    return { ptgs: prevPtgs, snapshots }
  }

  const basePx = prevPx > 0 ? prevPx : nextPx
  const mins = panes.map(function (pane, index) {
    return collapsed[index] ? 0 : findMinMaxPtg(pane, nextPx).min
  })
  const maxes = panes.map(function (pane, index) {
    return collapsed[index] ? 0 : findMinMaxPtg(pane, nextPx).max
  })

  // 保像素的栏用快照，其余栏留空吃余量
  const explicit: (number | undefined)[] = panes.map(function (pane, index) {
    if (collapsed[index]) return pane.collapsedSize / nextPx
    if (!pane.preservePixel) return undefined
    const snapshot = snapshots[pane.id]
    const px = typeof snapshot === 'number' ? snapshot : (prevPtgs[index] ?? 0) * basePx
    return px / nextPx
  })

  let next: number[]
  if (findFreePtg(explicit) < 0) {
    // 挤压帧不算「用户宽度」：快照一律不动，窗口恢复后按原像素宽弹回
    return { ptgs: squeezePtgSizes(input, explicit, basePx), snapshots }
  }

  next = autoPtgSizes(explicit, mins, maxes)
  next = fitPtgSizes(next, mins, maxes)
  next = next.map(function (size, index) {
    if (!collapsed[index]) return size
    return panes[index]!.collapsedSize / nextPx
  })

  panes.forEach(function (pane, index) {
    if (!pane.preservePixel || collapsed[index]) return
    const fittedPx = (next[index] ?? 0) * nextPx
    const snapshot = snapshots[pane.id]
    // 被挤窄时别覆盖快照：窗口再放大才回得到原来的像素宽
    if (typeof snapshot !== 'number' || fittedPx >= snapshot - 0.5) {
      snapshots[pane.id] = fittedPx
    }
  })

  return { ptgs: next, snapshots }
}

export { bootstrapPtgSizes, reclampPtgSizes }
export type { BootstrapInput, BootstrapResult, ReclampInput, ReclampResult }
