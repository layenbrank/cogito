import { clsx } from 'clsx'
import { useState, type CSSProperties, type RefObject } from 'react'

import { copyText } from '@/features/capture/clipboard'
import { CaptureErrorSurface, CaptureLoadingMask } from '@/features/capture/capture-status'
import { Annotation, type AnnotationHandle } from '@/features/capture/components/annotation'
import type { GraphicsEnum, GraphicsProps } from '@/features/capture/components/graphics'
import Magnifier from '@/features/capture/components/magnifier'
import { OcrSurface } from '@/features/capture/components/ocr-surface'
import { OcrTextOverlay } from '@/features/capture/components/ocr-text-overlay'
import { LongCaptureBar } from '@/features/capture/components/long-capture-bar'
import { SelectionHandles } from '@/features/capture/components/selection-handles'
import Utility from '@/features/capture/components/utility'
import type { useCaptureActions } from '@/features/capture/use-capture-actions'
import type { Phase } from '@/features/capture/use-capture-stage'
import type { LongState } from '@/features/capture/use-capture-long'
import type { CaptureRect, OcrBlock } from '@/apis/capture'

import styles from '@/features/capture/capture.module.scss'

type CaptureActions = ReturnType<typeof useCaptureActions>

/**
 * 把可用区（扣掉任务栏）写成 CSS 变量挂在根节点上。
 *
 * 为什么要变量：浮层铺满**整屏**（含任务栏那条），静态贴边的面板（取字结果、加载角标）
 * 用 `var(--work-*)` 避让，跟随选区的工具栏走 `useUtilityPosition` 的数字 —— 同一份数据，
 * 两个消费方，不再各自拿 `innerWidth/innerHeight` 算一套。
 */
function workAreaVars(work: CaptureRect | null): CSSProperties {
  if (!work) return {}
  return {
    '--work-top': `${work.y}px`,
    '--work-left': `${work.x}px`,
    '--work-right': `${window.innerWidth - (work.x + work.w)}px`,
    '--work-bottom': `${window.innerHeight - (work.y + work.h)}px`
  }
}

interface CaptureStageViewProps {
  captureStatus: 'loading' | 'ready' | 'error'
  captureError: string | null
  onBootstrapCapture: (forceFresh?: boolean) => void
  onExit?: () => void
  onClose?: () => void
  annotationRef: RefObject<AnnotationHandle | null>
  handleMove: NonNullable<React.ComponentProps<typeof Annotation>['onMove']>
  handleWheel: (deltaY: number, shiftKey: boolean) => boolean
  handlePress: NonNullable<React.ComponentProps<typeof Annotation>['onPress']>
  handleRelease: NonNullable<React.ComponentProps<typeof Annotation>['onRelease']>
  selection: { x: number; y: number; w: number; h: number } | null
  selectedID: string | null
  selectedIDs: string[]
  annotations: GraphicsProps[]
  sourceImage: HTMLImageElement | null
  /** 冻结帧磁盘路径：加载期用它铺底（`CaptureLoadingMask`） */
  sourcePath: string | null
  /** 可用矩形（扣掉任务栏）：贴边面板与工具栏都按它避让 */
  workArea: CaptureRect | null
  actions: CaptureActions
  onUpdateSelection: (selection: { x: number; y: number; w: number; h: number } | null) => void
  phase: Phase
  /** 框选拖拽中（用于隐藏放大镜） */
  stageDragging: boolean
  hoverLabel: string | undefined
  graphics: GraphicsEnum | null
  canRedo: boolean
  canUndo: boolean
  color: string
  filled: boolean
  opacity: number
  fontSize: number
  thickness: number
  ocrBusy: boolean
  ocrText: string | null
  ocrBlocks: OcrBlock[]
  ocrSelected: Set<number>
  onRunOcr: () => void
  onToggleBlock: (index: number) => void
  onCopySelectedText: () => string
  onCopyAllText: () => string
  onInsertOcrText: () => void
  onCloseOcr: () => void
  longCapture: {
    state: LongState
    frames: number
    error: string | null
    onGrab: () => void
    onFinish: () => void
    onCancel: () => void
    onCopy: () => void
    onSave: () => void
    onPin: () => void
  }
  onLongCapture: () => void
}

function CaptureStageView(props: CaptureStageViewProps) {
  const onClose = props.onClose ?? function () {}
  /** 正在拖手柄调选区（用于临时隐藏工具栏，避免压住手柄） */
  const [resizing, setResizing] = useState(false)

  // 长截屏采集/拼接/完成态：藏掉冻结帧与工具栏，只保留底部控制条（overlay 已穿透）
  if (props.longCapture.state !== 'idle') {
    return (
      <div
        className={styles.capture}
        style={workAreaVars(props.workArea)}>
        <LongCaptureBar
          state={props.longCapture.state}
          frames={props.longCapture.frames}
          error={props.longCapture.error}
          onGrab={props.longCapture.onGrab}
          onFinish={props.longCapture.onFinish}
          onCancel={props.longCapture.onCancel}
          onCopy={props.longCapture.onCopy}
          onSave={props.longCapture.onSave}
          onPin={props.longCapture.onPin}
        />
      </div>
    )
  }

  return (
    <div
      className={clsx(styles.capture)}
      style={workAreaVars(props.workArea)}>
      {props.captureStatus === 'error' ? (
        <CaptureErrorSurface
          message={props.captureError}
          onRetry={function () {
            props.onBootstrapCapture(true)
          }}
          onExit={props.onExit}
        />
      ) : (
        <>
          {props.captureStatus === 'loading' ? (
            <CaptureLoadingMask sourcePath={props.sourcePath} />
          ) : null}
          <div>
            <Annotation
              ref={props.annotationRef}
              onClose={onClose}
              onMove={props.handleMove}
              onWheel={function (event) {
                if (props.handleWheel(event.evt.deltaY, event.evt.shiftKey))
                  event.evt.preventDefault()
              }}
              clipRect={props.selection}
              onPress={props.handlePress}
              selectedID={props.selectedID}
              selectedIDs={props.selectedIDs}
              annotations={props.annotations}
              sourceImage={props.sourceImage}
              onRelease={props.handleRelease}
              onSelect={function (id, options) {
                props.actions.handleSelect(id, options)
                // 工具激活时轻点已有标注：选中它并退出工具，进入可编辑态
                if (id && props.graphics) props.actions.handleUpdateGraphics(null)
              }}
              onSelectMany={props.actions.handleSelectMany}
              interactive={props.captureStatus === 'ready'}
              onChange={props.actions.handleAnnotationChange}
              onBatchChange={props.actions.handleAnnotationsBatchChange}
              onContextMenuAnnotation={props.actions.handleContextMenuAnnotation}
              onEditStart={function () {
                props.actions.handleSelect(null)
              }}
              selection={props.selection}
              phase={props.phase}
              hoverLabel={props.hoverLabel}
              onSelectionChange={props.onUpdateSelection}
              graphicsActive={props.graphics !== null}
            />
          </div>

          <SelectionHandles
            selection={props.phase === 'selecting' ? null : props.selection}
            visible={props.captureStatus === 'ready'}
            onUpdateSelection={props.onUpdateSelection}
            onDraggingChange={setResizing}
          />

          <Magnifier
            sourceImage={props.sourceImage}
            visible={
              props.phase === 'selecting' && props.captureStatus === 'ready' && !props.stageDragging
            }
            onClose={onClose}
          />

          {props.captureStatus === 'ready' && (
            <Utility
              hidden={resizing}
              color={props.color}
              filled={props.filled}
              canRedo={props.canRedo}
              canUndo={props.canUndo}
              active={props.graphics}
              opacity={props.opacity}
              ocrBusy={props.ocrBusy}
              workArea={props.workArea}
              onOcr={props.onRunOcr}
              onCopy={props.actions.handleCopy}
              onPin={props.actions.handlePin}
              fontSize={props.fontSize}
              onRedo={props.actions.handleRedo}
              onUndo={props.actions.handleUndo}
              thickness={props.thickness}
              onClose={props.actions.handleClose}
              onRefresh={props.actions.handleRefresh}
              onSave={props.actions.handleSave}
              onLongCapture={props.onLongCapture}
              onUpdateColor={props.actions.handleUpdateColor}
              onUpdateUtility={props.actions.handleUpdateGraphics}
              onUpdateFilled={props.actions.handleUpdateFilled}
              onUpdateOpacity={props.actions.handleUpdateOpacity}
              onUpdateFontSize={props.actions.handleUpdateFontSize}
              onUpdateThickness={props.actions.handleUpdateThickness}
              selection={props.phase === 'selecting' ? null : props.selection}
            />
          )}

          {props.ocrText !== null ? (
            <>
              <OcrTextOverlay
                blocks={props.ocrBlocks}
                sourceImage={props.sourceImage}
                selected={props.ocrSelected}
                onToggleBlock={props.onToggleBlock}
                onCopySelected={function () {
                  void copyText(props.onCopySelectedText())
                }}
                onClose={props.onCloseOcr}
              />
              <OcrSurface
                text={props.ocrText}
                blocks={props.ocrBlocks}
                selected={props.ocrSelected}
                busy={props.ocrBusy}
                canInsert={Boolean(props.selection)}
                onCopyAll={function () {
                  void copyText(props.onCopyAllText())
                }}
                onCopySelected={function () {
                  void copyText(props.onCopySelectedText())
                }}
                onCopyBlock={function (index) {
                  const block = props.ocrBlocks[index]
                  if (block) void copyText(block.text)
                }}
                onToggleBlock={props.onToggleBlock}
                onInsert={props.onInsertOcrText}
                onClose={props.onCloseOcr}
              />
            </>
          ) : null}
        </>
      )}
    </div>
  )
}

export { CaptureStageView }
