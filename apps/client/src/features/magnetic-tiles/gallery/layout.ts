/**
 * 图库磁贴的拼贴网格。
 *
 * 之前 marker 把 `props.size`（数字 1–4）直接当类名，而样式碎片叫
 * `mini / small / medium …` —— 一条选择器都命中不到，于是 60px 和 330px 用的是
 * 同一套 `grid-cols-2 grid-rows-2`：小档缩略图被压扁、大档右半边留白。
 *
 * 这里按「形状 × 档位」给出列/行，再按实际图片数收敛成不留空格的网格：
 * 容量 9 但只有 4 张时，用 2×2 铺满，而不是 3×3 里空 5 格。
 */
type GalleryVariant = 'square' | 'wide' | 'tall' | 'circle'

interface GalleryGrid {
  variant: GalleryVariant
  cols: number
  rows: number
  gap: number
  /** 本次真正能显示的格数（列 × 行），调用方据此切片 */
  capacity: number
}

/** 缝宽跟着档位走：1px 在 60px 磁贴上已是 1.7%，4px 在 330px 上才不显粗 */
const GAP_BY_SIZE: Record<MagneticTile.Size, number> = {
  1: 1,
  2: 2,
  3: 3,
  4: 4
}

/** 满铺时的拼贴方案：列 × 行 */
const GRID_PLANS: Record<
  Exclude<GalleryVariant, 'circle'>,
  Record<MagneticTile.Size, { cols: number; rows: number }>
> = {
  square: {
    1: { cols: 2, rows: 2 },
    2: { cols: 2, rows: 2 },
    3: { cols: 3, rows: 3 },
    4: { cols: 3, rows: 3 }
  },
  // 横矩：宽边优先，列多行少（150×60 → 3×1，690×330 → 5×2）
  wide: {
    1: { cols: 3, rows: 1 },
    2: { cols: 3, rows: 2 },
    3: { cols: 4, rows: 2 },
    4: { cols: 5, rows: 2 }
  },
  // 竖矩：窄边优先，行多列少（60×150 → 1×3，330×690 → 3×4）
  tall: {
    1: { cols: 1, rows: 3 },
    2: { cols: 2, rows: 3 },
    3: { cols: 2, rows: 4 },
    4: { cols: 3, rows: 4 }
  }
}

/** 在计划列数内找「能整除且不超过计划行数」的最大列，找不到再退化 */
function pickFilledCols(count: number, plan: { cols: number; rows: number }): number {
  for (let cols = Math.min(plan.cols, count); cols >= 1; cols -= 1) {
    const rows = Math.ceil(count / cols)
    if (count % cols === 0 && rows <= plan.rows) return cols
  }
  return Math.min(plan.cols, Math.max(1, Math.ceil(count / plan.rows)))
}

function findGalleryVariant(
  shape: MagneticTile.Shape,
  direction: MagneticTile.Direction
): GalleryVariant {
  if (shape === 'circle') return 'circle'
  if (shape !== 'rectangle') return 'square'
  return direction === 'horizontal' ? 'wide' : 'tall'
}

/**
 * @param count 已取到的缩略图数量；0 表示空态（网格仍按满铺方案给，供空态占位）
 */
function findGalleryGrid(
  size: MagneticTile.Size,
  shape: MagneticTile.Shape,
  direction: MagneticTile.Direction,
  count: number
): GalleryGrid {
  const variant = findGalleryVariant(shape, direction)
  const gap = GAP_BY_SIZE[size]

  // 圆形只放一张，留出圆内容器的呼吸空间
  if (variant === 'circle') {
    return { variant, cols: 1, rows: 1, gap, capacity: 1 }
  }

  const plan = GRID_PLANS[variant][size]
  const planned = plan.cols * plan.rows
  if (count <= 0 || count >= planned) {
    return { variant, cols: plan.cols, rows: plan.rows, gap, capacity: planned }
  }

  // 图片不足满铺：优先找能整除的列数，最后一行不留空
  const cols = pickFilledCols(count, plan)
  const rows = Math.ceil(count / cols)
  return { variant, cols, rows, gap, capacity: cols * rows }
}

export { GAP_BY_SIZE, GRID_PLANS, findGalleryGrid, findGalleryVariant }
export type { GalleryGrid, GalleryVariant }
