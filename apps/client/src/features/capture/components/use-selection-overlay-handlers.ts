import type Konva from 'konva'
import { useEffect, useImperativeHandle, useRef, type Ref, type RefObject } from 'react'

import type { SelectionOverlayHandle } from '@/features/capture/components/selection-overlay.tsx'

interface Point {
  x: number
  y: number
}
interface Size {
  w: number
  h: number
}

function useSelectionOverlayHandlers(options: {
  ref: Ref<SelectionOverlayHandle>
  selection: (Point & Size) | null
  width: number
  height: number
  onSelectionChange: (selection: Point & Size) => void
  borderGroupRef: RefObject<Konva.Group | null>
}) {
  const borderDragRef = useRef<{ startX: number; startY: number } | null>(null)
  const selectionRef = useRef(options.selection)

  useEffect(
    function () {
      selectionRef.current = options.selection
    },
    [options.selection]
  )

  useImperativeHandle(
    options.ref,
    function () {
      return {
        handleStageMouseMove(stagePos: { x: number; y: number }) {
          const drag = borderDragRef.current
          const sel = selectionRef.current
          if (drag && options.borderGroupRef.current && sel) {
            const group = options.borderGroupRef.current
            const curX = group.x()
            const curY = group.y()
            const dx = stagePos.x - drag.startX
            const dy = stagePos.y - drag.startY
            const newX = Math.max(0, Math.min(curX + dx, options.width - sel.w))
            const newY = Math.max(0, Math.min(curY + dy, options.height - sel.h))
            group.position({ x: newX, y: newY })
            drag.startX = stagePos.x
            drag.startY = stagePos.y
          }
        },
        handleStageMouseUp() {
          const drag = borderDragRef.current
          const sel = selectionRef.current
          if (drag && options.borderGroupRef.current && sel) {
            const finalX = options.borderGroupRef.current.x()
            const finalY = options.borderGroupRef.current.y()
            options.onSelectionChange({ x: finalX, y: finalY, w: sel.w, h: sel.h })
          }
          borderDragRef.current = null
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [options.width, options.height, options.onSelectionChange]
  )

  function onBorderMouseDown(e: Konva.KonvaEventObject<MouseEvent>) {
    e.cancelBubble = true
    const stage = e.target.getStage()
    const pt = stage?.getPointerPosition()
    if (!pt) return
    borderDragRef.current = {
      startX: pt.x,
      startY: pt.y
    }
  }

  return { onBorderMouseDown }
}

export { useSelectionOverlayHandlers }
