import { useEffect, useRef, useState } from 'react'

import {
  clampSelectionRect,
  type HandleType
} from '@/features/capture/components/selection-clamp'

import styles from './selection-handles.module.scss'

interface SelectionRect {
  x: number
  y: number
  w: number
  h: number
}

interface SelectionHandlesProps {
  selection: SelectionRect | null
  visible: boolean
  onUpdateSelection: (selection: SelectionRect) => void
  /** 拖拽开始/结束（用于拖拽时隐藏工具栏等浮层） */
  onDraggingChange?: (dragging: boolean) => void
}

/** fx/fy 为 0 / 0.5 / 1，表示手柄在选区上的相对位置 */
interface HandleSpec {
  type: HandleType
  fx: number
  fy: number
}

const HANDLES: HandleSpec[] = [
  { type: 'nw', fx: 0, fy: 0 },
  { type: 'n', fx: 0.5, fy: 0 },
  { type: 'ne', fx: 1, fy: 0 },
  { type: 'e', fx: 1, fy: 0.5 },
  { type: 'se', fx: 1, fy: 1 },
  { type: 's', fx: 0.5, fy: 1 },
  { type: 'sw', fx: 0, fy: 1 },
  { type: 'w', fx: 0, fy: 0.5 }
]

/**
 * 选区缩放手柄（DOM 覆盖层）。
 *
 * 为什么不用 Konva 绘制：overlay 是透明窗口 + WebView2，Konva 的自动 cursor
 * 落不到容器上（hover 时鼠标形状不跟着手柄变）。改用原生 DOM + CSS `cursor`
 * 后一定生效，样式也能用 CSS 精细控制。
 */
function SelectionHandles(props: SelectionHandlesProps) {
  const dragRef = useRef<{ type: HandleType; sx: number; sy: number; sw: number; sh: number } | null>(
    null
  )
  const [dragging, setDragging] = useState<HandleType | null>(null)

  // 用 ref 承接回调，避免每帧 selection 变化都重挂全局监听
  const updateRef = useRef(props.onUpdateSelection)
  useEffect(
    function () {
      updateRef.current = props.onUpdateSelection
    },
    [props.onUpdateSelection]
  )

  const onDraggingRef = useRef(props.onDraggingChange)
  useEffect(
    function () {
      onDraggingRef.current = props.onDraggingChange
    },
    [props.onDraggingChange]
  )

  useEffect(function () {
    function onMove(event: MouseEvent) {
      const drag = dragRef.current
      if (!drag) return
      updateRef.current(
        clampSelectionRect({
          type: drag.type,
          px: event.clientX,
          py: event.clientY,
          dragStart: { sx: drag.sx, sy: drag.sy, sw: drag.sw, sh: drag.sh },
          width: window.innerWidth,
          height: window.innerHeight
        })
      )
    }
    function onUp() {
      if (!dragRef.current) return
      dragRef.current = null
      setDragging(null)
      onDraggingRef.current?.(false)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return function () {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [])

  const sel = props.selection
  if (!props.visible || !sel || sel.w <= 0 || sel.h <= 0) return null

  return (
    <div className={styles.layer}>
      {HANDLES.map(function (handle) {
        const left = sel.x + sel.w * handle.fx
        const top = sel.y + sel.h * handle.fy
        const isCorner = handle.fx !== 0.5 && handle.fy !== 0.5
        return (
          <div
            key={handle.type}
            className={styles.handle}
            data-corner={isCorner ? 'true' : 'false'}
            data-type={handle.type}
            data-dragging={dragging === handle.type ? 'true' : 'false'}
            style={{ left, top }}
            onMouseDown={function (event) {
              event.preventDefault()
              event.stopPropagation()
              dragRef.current = { type: handle.type, sx: sel.x, sy: sel.y, sw: sel.w, sh: sel.h }
              setDragging(handle.type)
              props.onDraggingChange?.(true)
            }}
          />
        )
      })}
    </div>
  )
}

export { SelectionHandles }
