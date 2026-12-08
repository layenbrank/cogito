import { Group, Layer, Rect, Shape, Text } from 'react-konva'
import type Konva from 'konva'
import type { RefObject } from 'react'

import {
  BORDER_STROKE,
  BORDER_WIDTH
} from '@/features/capture/components/corner-handle'

interface SelectionOverlayViewProps {
  embedded: boolean
  isSelecting: boolean
  width: number
  height: number
  dimFill: string
  selection: { x: number; y: number; w: number; h: number }
  rectInteractive: boolean
  badgeText: string
  badgeWidth: number
  borderCursor: string
  borderGroupRef: RefObject<Konva.Group | null>
  onBorderMouseDown: (e: Konva.KonvaEventObject<MouseEvent>) => void
}

function SelectionDimOnly(props: {
  embedded: boolean
  width: number
  height: number
  dimFill: string
}) {
  const Shell = props.embedded ? Group : Layer
  return (
    <Shell listening={false} name="selection-overlay-layer">
      <Rect
        x={0}
        y={0}
        width={props.width}
        height={props.height}
        fill={props.dimFill}
        listening={false}
      />
    </Shell>
  )
}

function SelectionOverlayView(props: SelectionOverlayViewProps) {
  const Shell = props.embedded ? Group : Layer
  const { x, y, w, h } = props.selection

  return (
    <Shell listening={!props.isSelecting} name="selection-overlay-layer">
      <Shape
        listening={false}
        perfectDrawEnabled={false}
        fill={props.dimFill}
        fillRule="evenodd"
        sceneFunc={function (context, shape) {
          context.beginPath()
          context.rect(0, 0, props.width, props.height)
          context.rect(x, y, w, h)
          context.fillStrokeShape(shape)
        }}
      />

      <Group ref={props.borderGroupRef} x={x} y={y}>
        <Rect
          width={w}
          height={h}
          fill="rgba(255, 255, 255, 0.01)"
          stroke="rgba(255, 255, 255, 0.01)"
          strokeWidth={10}
          listening={props.rectInteractive}
          draggable={false}
          cursor={props.rectInteractive ? props.borderCursor : 'default'}
          onMouseDown={props.onBorderMouseDown}
        />
        <Rect
          width={w}
          height={h}
          stroke={BORDER_STROKE}
          strokeWidth={BORDER_WIDTH}
          shadowColor="rgba(0, 0, 0, 0.35)"
          shadowBlur={8}
          shadowOpacity={0.55}
          listening={false}
        />

        <Group y={y >= 24 ? -22 : 4} listening={false}>
          <Rect
            width={props.badgeWidth}
            height={20}
            fill="rgba(0, 0, 0, 0.72)"
            cornerRadius={3}
          />
          <Text
            x={6}
            y={3}
            text={props.badgeText}
            fontSize={12}
            fontFamily="ui-monospace, monospace"
            fill="#ffffff"
          />
        </Group>
      </Group>
    </Shell>
  )
}

export { SelectionDimOnly, SelectionOverlayView }
