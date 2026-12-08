import type Konva from 'konva'

/** 四角手柄（白色圆角小方块，hover 描边高亮） */
type CornerKind = 'nw' | 'ne' | 'se' | 'sw'

/** Transformer 锚点圆点半径 */
const CORNER_DOT_RADIUS = 4.5
/**
 * Transformer 锚点命中区。
 * Konva 默认 offset = size/2，节点 position 落在角点上。
 */
const ANCHOR_SIZE = 32
/** 选区四角手柄命中区（远大于视觉，降低拖拽误触成本） */
const CORNER_HIT = 40
/** 旋转手柄视觉直径（小于四角 L，避免抢视觉） */
const ROTATE_ANCHOR_SIZE = 12
/** 旋转手柄命中区（略大于视觉，好拖） */
const ROTATE_HIT = 18
/** 旋转手柄相对顶边的偏移 */
const ROTATE_OFFSET = 18

const GLASS_BODY = 'rgba(255, 255, 255, 0.72)'
const GLASS_EDGE = 'rgba(255, 255, 255, 0.95)'
const GLASS_SHADOW = 'rgba(0, 0, 0, 0.32)'

/** 锚点主体：白色 + 柔和描边，深浅背景下都清晰 */
const HANDLE_BODY = 'rgba(255, 255, 255, 0.98)'
const HANDLE_EDGE = 'rgba(0, 0, 0, 0.4)'

/** 选区 / Transformer 边框 */
const BORDER_STROKE = 'rgba(255, 255, 255, 0.85)'
const BORDER_WIDTH = 1.5

/** 边中点短条 */
const EDGE_LEN = 20
const EDGE_THICK = 5
/** 边中点手柄命中区（比视觉大，好抓） */
const EDGE_HIT_W = 36
const EDGE_HIT_H = 20

interface CornerDotOptions {
  radius?: number
  edgeWidth?: number
  body?: string
  edge?: string
}

/**
 * 白色圆点手柄：白底 + 深色描边 + 投影，中心落在选区角点 / 锚点上。
 * hover 外圈提示环由调用方另行绘制。
 */
function paintCornerDot(ctx: Konva.Context, opts: CornerDotOptions = {}) {
  const radius = opts.radius ?? CORNER_DOT_RADIUS
  const edgeWidth = opts.edgeWidth ?? 1.5
  const body = opts.body ?? HANDLE_BODY
  const edge = opts.edge ?? HANDLE_EDGE

  ctx.save()
  ctx.shadowColor = GLASS_SHADOW
  ctx.shadowBlur = 4
  ctx.shadowOffsetY = 1
  ctx.beginPath()
  ctx.arc(0, 0, radius, 0, Math.PI * 2)
  ctx.closePath()
  ctx.fillStyle = body
  ctx.fill()

  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetY = 0
  ctx.lineWidth = edgeWidth
  ctx.strokeStyle = edge
  ctx.stroke()
  ctx.restore()
}

function parseAnchorCorner(name: string): CornerKind | null {
  if (name.includes('top-left')) return 'nw'
  if (name.includes('top-right')) return 'ne'
  if (name.includes('bottom-left')) return 'sw'
  if (name.includes('bottom-right')) return 'se'
  return null
}

function isRotateAnchor(name: string) {
  return name.includes('rotater') || name.includes('rotate')
}

/** 小圆形玻璃旋转钮 */
function paintGlassRotateKnob(ctx: Konva.Context, radius: number) {
  ctx.save()
  ctx.shadowColor = GLASS_SHADOW
  ctx.shadowBlur = 4
  ctx.shadowOffsetY = 1

  ctx.beginPath()
  ctx.arc(0, 0, radius, 0, Math.PI * 2)
  ctx.closePath()
  ctx.fillStyle = GLASS_BODY
  ctx.fill()

  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.lineWidth = 1
  ctx.strokeStyle = GLASS_EDGE
  ctx.stroke()

  // 中心小点，暗示可旋转
  ctx.beginPath()
  ctx.arc(0, 0, Math.max(1.2, radius * 0.22), 0, Math.PI * 2)
  ctx.closePath()
  ctx.fillStyle = 'rgba(255, 255, 255, 0.95)'
  ctx.fill()

  ctx.restore()
}

function rotateAnchor(anchor: Konva.Rect) {
  const hit = ROTATE_HIT
  const visualR = ROTATE_ANCHOR_SIZE / 2
  anchor.width(hit)
  anchor.height(hit)
  anchor.offsetX(hit / 2)
  anchor.offsetY(hit / 2)
  anchor.listening(true)
  anchor.draggable(true)
  anchor.fillEnabled(true)
  anchor.fill('rgba(255, 255, 255, 0.01)')
  anchor.strokeEnabled(false)
  anchor.shadowEnabled(false)
  anchor.cornerRadius(hit / 2)

  anchor.sceneFunc(function (ctx) {
    ctx.save()
    ctx.translate(hit / 2, hit / 2)
    paintGlassRotateKnob(ctx, visualR)
    ctx.restore()
  })

  anchor.hitFunc(function (ctx, shape) {
    ctx.beginPath()
    ctx.arc(hit / 2, hit / 2, hit / 2, 0, Math.PI * 2)
    ctx.closePath()
    ctx.fillStrokeShape(shape)
  })
}

/**
 * Transformer `anchorStyleFunc`：四角白色圆点，旋转为小号圆钮。
 * 须 fillEnabled，否则 hit 画布无写入、无法拖拽。
 */
function cornerAnchor(anchor: Konva.Rect) {
  const name = anchor.name()
  if (isRotateAnchor(name)) {
    rotateAnchor(anchor)
    return
  }

  const corner = parseAnchorCorner(name)
  if (!corner) return

  const size = ANCHOR_SIZE
  anchor.width(size)
  anchor.height(size)
  // 与 Transformer 内置逻辑一致：注册点在几何中心 = 选区角点
  anchor.offsetX(size / 2)
  anchor.offsetY(size / 2)
  anchor.listening(true)
  anchor.draggable(true)
  // 近乎透明填充：场景几乎看不见，但 hit 画布可拾取
  anchor.fillEnabled(true)
  anchor.fill('rgba(255, 255, 255, 0.01)')
  anchor.strokeEnabled(false)
  anchor.shadowEnabled(false)
  anchor.cornerRadius(0)

  anchor.sceneFunc(function (ctx) {
    ctx.save()
    ctx.translate(size / 2, size / 2)
    paintCornerDot(ctx)
    ctx.restore()
  })

  anchor.hitFunc(function (ctx, shape) {
    ctx.beginPath()
    ctx.rect(0, 0, size, size)
    ctx.closePath()
    ctx.fillStrokeShape(shape)
  })
}

function findCornerOrigin(corner: CornerKind, w: number, h: number) {
  switch (corner) {
    case 'nw':
      return { x: 0, y: 0 }
    case 'ne':
      return { x: w, y: 0 }
    case 'se':
      return { x: w, y: h }
    case 'sw':
      return { x: 0, y: h }
  }
}

function findEdgeHandleBox(type: 'n' | 'e' | 's' | 'w', w: number, h: number) {
  switch (type) {
    case 'n':
      return {
        x: w / 2 - EDGE_LEN / 2,
        y: -EDGE_THICK / 2,
        width: EDGE_LEN,
        height: EDGE_THICK
      }
    case 's':
      return {
        x: w / 2 - EDGE_LEN / 2,
        y: h - EDGE_THICK / 2,
        width: EDGE_LEN,
        height: EDGE_THICK
      }
    case 'w':
      return {
        x: -EDGE_THICK / 2,
        y: h / 2 - EDGE_LEN / 2,
        width: EDGE_THICK,
        height: EDGE_LEN
      }
    case 'e':
      return {
        x: w - EDGE_THICK / 2,
        y: h / 2 - EDGE_LEN / 2,
        width: EDGE_THICK,
        height: EDGE_LEN
      }
  }
}

export {
  ANCHOR_SIZE,
  BORDER_STROKE,
  BORDER_WIDTH,
  CORNER_DOT_RADIUS,
  CORNER_HIT,
  EDGE_HIT_H,
  EDGE_HIT_W,
  EDGE_LEN,
  EDGE_THICK,
  GLASS_BODY,
  GLASS_EDGE,
  HANDLE_BODY,
  HANDLE_EDGE,
  ROTATE_OFFSET,
  findCornerOrigin,
  findEdgeHandleBox,
  paintCornerDot,
  cornerAnchor
}

export type { CornerDotOptions, CornerKind }
