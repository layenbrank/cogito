/**
 * 灵动岛的几何：吸附判定 / 贴边位置 / 相对坐标 / 展开锚点。
 *
 * 纯函数，便于覆盖「靠近哪条边」「贴边后露多少」「展开往哪边长」这类边界，不用起窗口。
 */

type IslandEdge = 'top' | 'bottom' | 'left' | 'right'

interface IslandSize {
  width: number
  height: number
}

interface IslandViewport {
  width: number
  height: number
}

interface IslandPoint {
  x: number
  y: number
}

/**
 * 展开后的整块定位 + 形变中心。
 *
 * `vertical` 只给一条边：展开后高度由内容（结果条数）决定，算不出 top，
 * 所以钉住岛所在的那条边 —— 向下长钉 `top`、向上长钉 `bottom`，高度靠 max-height 插值。
 *
 * `originX/originY` 是**岛所在的那条边**：面板从这条边往外长、也围绕它缩放，
 * 所以岛贴着右边时形变中心是 `right`，面板往左长。
 */
interface IslandExpansion {
  left: number
  vertical: { top: number } | { bottom: number }
  /** 展开后的高度上限（夹进屏幕后可能比 `surface.height` 小） */
  maxHeight: number
  originX: 'left' | 'right'
  originY: 'top' | 'bottom'
}

/** 松手时离边多近就吸附（像素） */
const SNAP_DISTANCE = 32
/** 贴边后仍露在屏内的一小截（相对岛尺寸） */
const DOCK_VISIBLE_RATIO = 0.45
/** 自由态与屏边的最小间距 */
const SCREEN_MARGIN = 8

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(Math.max(value, min), max)
}

/** 松手位置 → 最近的边；超过阈值返回 null（自由态） */
function findNearestEdge(
  point: IslandPoint,
  size: IslandSize,
  viewport: IslandViewport
): IslandEdge | null {
  const distances: { edge: IslandEdge; distance: number }[] = [
    { edge: 'top', distance: point.y },
    { edge: 'bottom', distance: viewport.height - (point.y + size.height) },
    { edge: 'left', distance: point.x },
    { edge: 'right', distance: viewport.width - (point.x + size.width) }
  ]
  let best = distances[0]
  for (const item of distances) {
    if (item.distance < best.distance) best = item
  }
  return best.distance <= SNAP_DISTANCE ? best.edge : null
}

/** 收进屏内（自由态） */
function clampIslandPoint(
  point: IslandPoint,
  size: IslandSize,
  viewport: IslandViewport
): IslandPoint {
  return {
    x: clamp(point.x, SCREEN_MARGIN, viewport.width - size.width - SCREEN_MARGIN),
    y: clamp(point.y, SCREEN_MARGIN, viewport.height - size.height - SCREEN_MARGIN)
  }
}

/**
 * 贴边位置：沿边方向跟随指针（夹在屏内），垂直方向偏出屏幕只留一截。
 * 只露 45% 是刻意的 —— 看起来像「从屏幕边上探出半个圆」。
 */
function resolveDockPoint(
  edge: IslandEdge,
  point: IslandPoint,
  size: IslandSize,
  viewport: IslandViewport
): IslandPoint {
  const visibleY = Math.round(size.height * DOCK_VISIBLE_RATIO)
  const visibleX = Math.round(size.width * DOCK_VISIBLE_RATIO)
  const slideX = clamp(point.x, SCREEN_MARGIN, viewport.width - size.width - SCREEN_MARGIN)
  const slideY = clamp(point.y, SCREEN_MARGIN, viewport.height - size.height - SCREEN_MARGIN)

  switch (edge) {
    case 'top':
      return { x: slideX, y: -(size.height - visibleY) }
    case 'bottom':
      return { x: slideX, y: viewport.height - visibleY }
    case 'left':
      return { x: -(size.width - visibleX), y: slideY }
    case 'right':
      return { x: viewport.width - visibleX, y: slideY }
  }
}

/** 展开朝向：左右边纵向、上下边与自由态横向 */
function findIslandOrientation(edge: IslandEdge | null): 'horizontal' | 'vertical' {
  return edge === 'left' || edge === 'right' ? 'vertical' : 'horizontal'
}

/** 安全间距 + 「贴边就贴齐屏边」：自由态位置本来就 ≥ SCREEN_MARGIN，所以下界用 0 只会影响贴边态 */
const FLUSH = 0

/**
 * 横向：宽度是给定值，直接算 left。
 * 岛右方装得下就向右长；否则翻到反方向（右边缘仍贴在岛上）；两边都装不下就夹进屏内，
 * 形变中心取离岛更近的那条边，动画才不会从远端「飞」过来。
 */
function resolveHorizontal(
  point: IslandPoint,
  bubble: IslandSize,
  surface: IslandSize,
  viewport: IslandViewport
): { left: number; originX: 'left' | 'right' } {
  const limit = viewport.width - surface.width - SCREEN_MARGIN
  if (point.x + surface.width <= viewport.width - SCREEN_MARGIN) {
    return { left: clamp(point.x, FLUSH, limit), originX: 'left' }
  }
  const flipped = point.x + bubble.width - surface.width
  if (flipped >= FLUSH) {
    return { left: clamp(flipped, FLUSH, limit), originX: 'right' }
  }
  const left = clamp(point.x, FLUSH, limit)
  return { left, originX: point.x + bubble.width / 2 <= left + surface.width / 2 ? 'left' : 'right' }
}

/**
 * 纵向：向下装得下就向下长（钉 top），否则向上长（钉住岛的下沿）。
 * 贴底边时岛有一截在屏外，`bottom` 会是负的 —— 夹到安全间距，靠 `bottom` 插值滑过去；
 * 两边都装不下（极矮窗口）就取空间大的一侧，并把高度上限压到那侧剩余空间。
 */
function resolveVertical(
  point: IslandPoint,
  bubble: IslandSize,
  surface: IslandSize,
  viewport: IslandViewport
): Pick<IslandExpansion, 'vertical' | 'maxHeight' | 'originY'> {
  const spaceBelow = viewport.height - SCREEN_MARGIN - point.y
  const spaceAbove = point.y + bubble.height - SCREEN_MARGIN
  if (spaceBelow >= surface.height || spaceBelow >= spaceAbove) {
    const top = clamp(point.y, FLUSH, viewport.height - surface.height - SCREEN_MARGIN)
    return {
      vertical: { top },
      maxHeight: Math.min(surface.height, viewport.height - top - SCREEN_MARGIN),
      originY: 'top'
    }
  }
  const bottom = clamp(
    viewport.height - (point.y + bubble.height),
    FLUSH,
    viewport.height - bubble.height - SCREEN_MARGIN
  )
  return {
    vertical: { bottom },
    maxHeight: Math.min(surface.height, viewport.height - bottom - SCREEN_MARGIN),
    originY: 'bottom'
  }
}

/**
 * 展开锚点：岛本身**不动**，按两侧剩余空间决定面板往哪边长、形变中心在哪条边。
 *
 * 以前是「先把岛夹进屏内再往右下长」，贴边或靠角时岛会被推走一截，展开/收起都有肉眼可见的位移。
 */
function resolveExpansionAnchor(
  point: IslandPoint,
  bubble: IslandSize,
  surface: IslandSize,
  viewport: IslandViewport
): IslandExpansion {
  return {
    ...resolveHorizontal(point, bubble, surface, viewport),
    ...resolveVertical(point, bubble, surface, viewport)
  }
}

/** 收起态悬停放大 / 按下的形变中心：压在贴着屏幕的那条边上，圆只往屏内涨 */
function findCollapseOrigin(
  edge: IslandEdge | null
): 'left center' | 'right center' | 'top center' | 'bottom center' | 'center' {
  switch (edge) {
    case 'left':
      return 'left center'
    case 'right':
      return 'right center'
    case 'top':
      return 'top center'
    case 'bottom':
      return 'bottom center'
    default:
      return 'center'
  }
}

function toRatio(point: IslandPoint, viewport: IslandViewport): { ratioX: number; ratioY: number } {
  return {
    ratioX: clamp(point.x / Math.max(viewport.width, 1), 0, 1),
    ratioY: clamp(point.y / Math.max(viewport.height, 1), 0, 1)
  }
}

function fromRatio(ratioX: number, ratioY: number, viewport: IslandViewport): IslandPoint {
  return { x: ratioX * viewport.width, y: ratioY * viewport.height }
}

export {
  clamp,
  clampIslandPoint,
  DOCK_VISIBLE_RATIO,
  findCollapseOrigin,
  findIslandOrientation,
  findNearestEdge,
  fromRatio,
  resolveDockPoint,
  resolveExpansionAnchor,
  SCREEN_MARGIN,
  SNAP_DISTANCE,
  toRatio
}
export type { IslandEdge, IslandExpansion, IslandPoint, IslandSize, IslandViewport }
