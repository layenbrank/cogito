/**
 * Agent 三栏：栏宽 + 开合状态持久化。
 *
 * 两套尺寸不要混：
 * - **偏好宽度**（preferred）：拖拽记住的展开比例，折叠栏保持上次非 0，永不被 0 覆盖
 * - **应用布局**（applied = resolveSplitterLayout(open, preferred)）：真正 setLayout 的值
 *
 * 首屏默认值按**像素**给（260 / 520 / 340），再由 `findDefaultLayout(容器宽)` 换算成百分比：
 * 直接写死百分比会让两侧栏跟着窗口变宽，窄窗时又顶破 min 总和、把右侧栏裁掉一截。
 *
 * 最小化/恢复必须回放 applied，不能回放「偏好里的展开比例」再 collapse —— 否则先展开再收起。
 *
 * 假窄帧（最小化把客户区收成一百多 px）里**不判断 min**：那时 `usable` 连两侧 min 都不够，
 * 夹出来的「中栏 0 宽」不是真实意图，写回分栏会把中栏永久压死（见 `clampSplitterLayout`）。
 *
 * `LAYOUT_WIDTH_GUARD`：客户区假窄时冻结拖拽。
 */

import { findPref, patchPref, type AgentSplitterOpen } from '@/features/persist'

const SESSION_ID = 'agent-session'
const MAIN_ID = 'agent-main'
const PLAN_ID = 'agent-plan'

/**
 * 无存档时的像素默认（与主窗 1120 对齐）：
 * 260 / 520 / 340 ≈ 23% / 46% / 30%，中栏会话为主。
 */
const SESSION_SIZE = 260
const SESSION_MIN = 220
/** 硬上限：左栏只承载会话列表，避免吃掉中栏 */
const SESSION_MAX = 300

/**
 * 中栏（会话）吃窗口伸缩余量；占满模式会把中栏折叠到 0。
 */
const WORKBENCH_MIN = 400
const WORKBENCH_SIZE = 520

/** 右栏常看文件 / diff / browser；上限放宽以便拖满主区 */
const PLAN_SIZE = 340
/** 含纵向导航的 48px；再窄内容区就只剩两百出头了 */
const PLAN_MIN = 280
/** 足够盖住常见桌面宽度，拖满时不顶死在 900 */
const PLAN_MAX = 4800

/**
 * 低于此宽度视为「最小化假窄」：正常主窗 minWidth=900，
 * 只有最小化 / 异常壳会掉到一百多 px。
 */
const LAYOUT_WIDTH_GUARD = 400

type SplitterLayout = Record<string, number>
/** 运行时开关态：三项齐全；persist 的可选字段读入时会 Boolean 归一 */
type SplitterOpen = Required<AgentSplitterOpen>

const PANE_IDS = [SESSION_ID, MAIN_ID, PLAN_ID]

const OPEN_STATE: SplitterOpen = {
  isSidebarOpen: true,
  isAsideOpen: true,
  isAsideMaximized: false
}

/** 无存档时的百分比兜底（与上面像素默认同比例） */
const FALLBACK_LAYOUT: SplitterLayout = {
  [SESSION_ID]: 23.214,
  [MAIN_ID]: 46.429,
  [PLAN_ID]: 30.357
}

/** 栏宽低于此 % 视为已折叠（库浮点误差） */
const COLLAPSED_PCT = 0.5

/** 两条 1px 分隔条：百分比按整个容器算，扣掉它们各栏才正好铺满一屏 */
const HANDLE_TOTAL_PX = 2

function isSameSplitterLayout(left: SplitterLayout, right: SplitterLayout): boolean {
  for (const id of PANE_IDS) {
    const a = left[id]
    const b = right[id]
    if (typeof a !== 'number' || typeof b !== 'number') return false
    if (Math.abs(a - b) > 0.05) return false
  }
  return true
}

function findPanePreferred(raw: number | undefined, fallback: number): number {
  return typeof raw === 'number' && raw > COLLAPSED_PCT ? raw : fallback
}

/**
 * 从存档得到「偏好宽度」：各栏都是展开时应用的比例，0 / 脏值用 FALLBACK 补。
 */
function findPreferredLayout(
  stored?: SplitterLayout,
  fallback: SplitterLayout = FALLBACK_LAYOUT
): SplitterLayout {
  return {
    [SESSION_ID]: findPanePreferred(stored?.[SESSION_ID], fallback[SESSION_ID] ?? 0),
    [MAIN_ID]: findPanePreferred(stored?.[MAIN_ID], fallback[MAIN_ID] ?? 0),
    [PLAN_ID]: findPanePreferred(stored?.[PLAN_ID], fallback[PLAN_ID] ?? 0)
  }
}

/**
 * 拖拽结束后合并偏好：只吸收当前展开栏的新比例，折叠栏保留旧偏好。
 */
function mergePreferredLayout(
  preferred: SplitterLayout,
  dragged: SplitterLayout,
  open: SplitterOpen
): SplitterLayout {
  if (open.isAsideMaximized) return preferred

  let session = open.isSidebarOpen
    ? findPanePreferred(
        dragged[SESSION_ID],
        preferred[SESSION_ID] ?? FALLBACK_LAYOUT[SESSION_ID] ?? 0
      )
    : findPanePreferred(preferred[SESSION_ID], FALLBACK_LAYOUT[SESSION_ID] ?? 0)
  let plan = open.isAsideOpen
    ? findPanePreferred(dragged[PLAN_ID], preferred[PLAN_ID] ?? FALLBACK_LAYOUT[PLAN_ID] ?? 0)
    : findPanePreferred(preferred[PLAN_ID], FALLBACK_LAYOUT[PLAN_ID] ?? 0)
  const draggedMain = Math.max(0, 100 - session - plan)
  const main = draggedMain > COLLAPSED_PCT ? draggedMain : (FALLBACK_LAYOUT[MAIN_ID] ?? 0)

  // 两侧加起来吃超一屏（过期的「像素→比例」污染）：按比例让出中栏，别把 >100 的比例存进去
  if (draggedMain <= COLLAPSED_PCT) {
    const budget = 100 - main
    const sides = session + plan
    if (sides > budget && sides > 0) {
      const scale = budget / sides
      session *= scale
      plan *= scale
    }
  }

  return {
    [SESSION_ID]: session,
    [MAIN_ID]: main,
    [PLAN_ID]: plan
  }
}

function clampSize(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * 无存档时的首屏布局：把像素默认值换算成当前容器宽度下的百分比。
 *
 * 不能直接写死百分比 —— 260 / 520 / 340 只在 1120 宽时成立：
 * 窗口变宽两侧栏会跟着长（左栏甚至越过 SESSION_MAX，中栏拿不到多出来的宽度）；
 * 压到 minWidth=900 时三栏 min 加起来又超过一屏，右侧栏被裁掉一截。
 */
function findDefaultLayout(containerPx: number): SplitterLayout {
  const usable = containerPx - HANDLE_TOTAL_PX
  if (!(usable > 0)) return FALLBACK_LAYOUT

  let session = clampSize(SESSION_SIZE, SESSION_MIN, SESSION_MAX)
  let plan = clampSize(PLAN_SIZE, PLAN_MIN, PLAN_MAX)
  let main = usable - session - plan

  // 装不下：中栏先保 WORKBENCH_MIN，两侧按比例退让（各自不低于 min）
  if (main < WORKBENCH_MIN) {
    const sides = session + plan
    const budget = Math.max(SESSION_MIN + PLAN_MIN, usable - WORKBENCH_MIN)
    if (sides > budget && sides > 0) {
      const scale = budget / sides
      session = Math.max(SESSION_MIN, session * scale)
      plan = Math.max(PLAN_MIN, plan * scale)
      main = usable - session - plan
    }
  }

  const mainSize = Math.max(0, main)
  const total = session + mainSize + plan
  if (!(total > 0)) return FALLBACK_LAYOUT

  return {
    [SESSION_ID]: (session / total) * 100,
    [MAIN_ID]: (mainSize / total) * 100,
    [PLAN_ID]: (plan / total) * 100
  }
}

/**
 * 按各栏的像素 min/max 夹一遍「展开比例」。
 *
 * 偏好里存的是**比例**、记的却是在某个窗口宽度下拖出来的宽度：换到更窄的窗口后按比例还原，
 * 左栏会掉到 `SESSION_MIN` 以下（220 的栏只剩一百多 px）—— 工作区标题被挤成 0 宽、行尾按钮
 * 被裁掉、空态文案挤成三字一行，看起来就是文字和图标叠在一起。`Splitter.setLayout` 只认比例、
 * 不认 min，所以每次把 applied 写回去之前先在这里夹一次。
 *
 * 折叠栏（0）与专注态（中栏 0）保持原样；窄到三栏 min 都装不下时，退让顺序与
 * `findDefaultLayout` 一致：先保中栏 `WORKBENCH_MIN`，两侧按比例退到各自 min。
 */
function clampSplitterLayout(layout: SplitterLayout, containerPx: number): SplitterLayout {
  const usable = containerPx - HANDLE_TOTAL_PX
  if (!(usable > 0)) return layout
  // 窄到装不下两侧 min 时，「中栏必须为 0」不是可判断的信息：交给库等比压缩。
  // 硬夹会把一份退化布局写回分栏 —— 最小化那一帧就是这么把中栏永久压死的。
  if (usable <= SESSION_MIN + PLAN_MIN) return layout

  const sessionPct = layout[SESSION_ID] ?? 0
  const mainPct = layout[MAIN_ID] ?? 0
  const planPct = layout[PLAN_ID] ?? 0
  const isSessionOpen = sessionPct > COLLAPSED_PCT
  const isPlanOpen = planPct > COLLAPSED_PCT
  // 专注工作区（中栏 0）与全折叠：比例由开合状态决定，不夹
  if (!isSessionOpen && !isPlanOpen) return layout
  if (!(mainPct > COLLAPSED_PCT)) return layout

  const toPx = function (pct: number) {
    return (pct / 100) * containerPx
  }
  let session = isSessionOpen ? clampSize(toPx(sessionPct), SESSION_MIN, SESSION_MAX) : 0
  let plan = isPlanOpen ? clampSize(toPx(planPct), PLAN_MIN, PLAN_MAX) : 0
  let main = Math.max(0, usable - session - plan)

  if (main < WORKBENCH_MIN && session + plan > 0) {
    const minSides = (isSessionOpen ? SESSION_MIN : 0) + (isPlanOpen ? PLAN_MIN : 0)
    const budget = Math.max(minSides, usable - WORKBENCH_MIN)
    const sides = session + plan
    if (sides > budget) {
      const scale = budget / sides
      session = isSessionOpen ? Math.max(SESSION_MIN, session * scale) : 0
      plan = isPlanOpen ? Math.max(PLAN_MIN, plan * scale) : 0
      main = Math.max(0, usable - session - plan)
    }
  }

  const total = session + main + plan
  if (!(total > 0)) return layout

  return {
    [SESSION_ID]: (session / total) * 100,
    [MAIN_ID]: (main / total) * 100,
    [PLAN_ID]: (plan / total) * 100
  }
}

/**
 * 把存档比例与开合偏好合成首屏 layout。
 * 避免「先按三栏全开画一帧，再用 expand/collapse 过渡」的闪烁。
 */
function resolveSplitterLayout(open: SplitterOpen, stored?: SplitterLayout): SplitterLayout {
  if (open.isAsideMaximized) {
    return {
      [SESSION_ID]: 0,
      [MAIN_ID]: 0,
      [PLAN_ID]: 100
    }
  }

  const base = stored ?? FALLBACK_LAYOUT
  const sessionRaw = base[SESSION_ID] ?? FALLBACK_LAYOUT[SESSION_ID] ?? 0
  const planRaw = base[PLAN_ID] ?? FALLBACK_LAYOUT[PLAN_ID] ?? 0

  const sessionPct = open.isSidebarOpen
    ? sessionRaw > COLLAPSED_PCT
      ? sessionRaw
      : (FALLBACK_LAYOUT[SESSION_ID] ?? 0)
    : 0
  const planPct = open.isAsideOpen
    ? planRaw > COLLAPSED_PCT
      ? planRaw
      : (FALLBACK_LAYOUT[PLAN_ID] ?? 0)
    : 0

  const mainPct = 100 - sessionPct - planPct
  if (mainPct >= COLLAPSED_PCT) {
    return {
      [SESSION_ID]: sessionPct,
      [MAIN_ID]: mainPct,
      [PLAN_ID]: planPct
    }
  }

  // 存档被最小化污染时，按开着的栏用兜底比例重分
  const fallbackSession = open.isSidebarOpen ? (FALLBACK_LAYOUT[SESSION_ID] ?? 0) : 0
  const fallbackPlan = open.isAsideOpen ? (FALLBACK_LAYOUT[PLAN_ID] ?? 0) : 0
  const fallbackMain = FALLBACK_LAYOUT[MAIN_ID] ?? 0
  const total = fallbackSession + fallbackMain + fallbackPlan
  if (total <= 0) {
    return { [SESSION_ID]: 0, [MAIN_ID]: 100, [PLAN_ID]: 0 }
  }
  return {
    [SESSION_ID]: (fallbackSession / total) * 100,
    [MAIN_ID]: (fallbackMain / total) * 100,
    [PLAN_ID]: (fallbackPlan / total) * 100
  }
}

/**
 * 解析存档布局。库约定为百分比 0..100。
 * 旧版误把像素写入时（任一值 > 100），按总和折成百分比迁移。
 */
function parseSplitterLayout(raw: unknown): SplitterLayout | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined

  const record = raw as Record<string, unknown>
  const layout: SplitterLayout = {}
  let total = 0

  for (const id of PANE_IDS) {
    const value = record[id]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
    layout[id] = value
    total += value
  }

  if (total <= 0) return undefined

  const isPixelLayout = PANE_IDS.some(function (id) {
    return (layout[id] ?? 0) > 100
  })

  // 总和 ≠ 100 的表同样是脏的（像素存档、以及旧版把「展开偏好」与兜底中栏相加）：
  // 整表按比例归一回 100，否则 resolve 会走兜底、静默吃掉用户拖过的宽度。
  if (!isPixelLayout && Math.abs(total - 100) <= 0.5) return layout

  const next: SplitterLayout = {}
  for (const id of PANE_IDS) {
    next[id] = ((layout[id] ?? 0) / total) * 100
  }
  return next
}

function findSplitterLayout(): SplitterLayout | undefined {
  const layout = findPref('agent').splitterLayout
  return layout ? parseSplitterLayout(layout) : undefined
}

function writeSplitterLayout(layout: SplitterLayout): void {
  const next = parseSplitterLayout(layout)
  if (!next) return
  void patchPref('agent', { splitterLayout: next })
}

function findSplitterOpen(): SplitterOpen {
  const open = findPref('agent').splitterOpen
  return {
    isSidebarOpen: open.isSidebarOpen,
    isAsideOpen: open.isAsideOpen,
    isAsideMaximized: Boolean(open.isAsideMaximized)
  }
}

function writeSplitterOpen(open: SplitterOpen): void {
  void patchPref('agent', {
    splitterOpen: {
      isSidebarOpen: open.isSidebarOpen,
      isAsideOpen: open.isAsideOpen,
      isAsideMaximized: Boolean(open.isAsideMaximized)
    }
  })
}

export {
  clampSplitterLayout,
  COLLAPSED_PCT,
  FALLBACK_LAYOUT,
  findDefaultLayout,
  findPreferredLayout,
  findSplitterLayout,
  findSplitterOpen,
  isSameSplitterLayout,
  LAYOUT_WIDTH_GUARD,
  MAIN_ID,
  mergePreferredLayout,
  OPEN_STATE,
  parseSplitterLayout,
  PLAN_ID,
  PLAN_MAX,
  PLAN_MIN,
  PLAN_SIZE,
  resolveSplitterLayout,
  SESSION_ID,
  SESSION_MAX,
  SESSION_MIN,
  SESSION_SIZE,
  WORKBENCH_MIN,
  WORKBENCH_SIZE,
  writeSplitterLayout,
  writeSplitterOpen
}
export type { SplitterLayout, SplitterOpen }
