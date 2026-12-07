import { Button } from '@cogito/design/components/button'
import { clsx } from 'clsx'

import type { OcrBlock } from '@/apis/capture'
import styles from '@/features/capture/capture.module.scss'

interface OcrSurfaceProps {
  text: string
  blocks: OcrBlock[]
  selected: Set<number>
  busy: boolean
  /** 有选区时才能插进标注 */
  canInsert: boolean
  onCopyAll: () => void
  onCopySelected: () => void
  onCopyBlock: (index: number) => void
  onToggleBlock: (index: number) => void
  onInsert: () => void
  onClose: () => void
}

/** 取字结果面板：块级可点选，逐块/选中/全部复制，也可整体插为标注 */
function OcrSurface(props: OcrSurfaceProps) {
  const hasBlocks = props.blocks.length > 0
  const selectedCount = props.selected.size
  return (
    <div
      className={styles.ocrPanel}
      onMouseDown={function (event) {
        event.stopPropagation()
      }}>
      <div className={styles.ocrHead}>
        <span className={styles.ocrTitle}>
          {props.busy
            ? '正在取字…'
            : hasBlocks
              ? `识别结果 · ${props.blocks.length} 块`
              : '识别结果'}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={styles.ocrClose}
          aria-label="关闭识别结果"
          onClick={props.onClose}>
          ×
        </Button>
      </div>

      {hasBlocks ? (
        <div className={styles.ocrList}>
          {props.blocks.map(function (block, index) {
            const active = props.selected.has(index)
            return (
              <div
                key={index}
                className={clsx(styles.ocrBlock, active && styles.ocrBlockActive)}
                onClick={function () {
                  props.onToggleBlock(index)
                }}>
                <span className={styles.ocrBlockText}>{block.text || ' '}</span>
                <button
                  type="button"
                  className={styles.ocrBlockCopy}
                  title="复制此块"
                  onClick={function (event) {
                    event.stopPropagation()
                    props.onCopyBlock(index)
                  }}>
                  复制
                </button>
              </div>
            )
          })}
        </div>
      ) : (
        <p className={styles.ocrText}>{props.text}</p>
      )}

      <div className={styles.ocrActions}>
        <Button
          type="button"
          variant="default"
          size="sm"
          className={clsx(styles.ocrButton, styles.ocrPrimary)}
          disabled={props.busy || props.text.length === 0}
          onClick={props.onCopyAll}>
          {hasBlocks ? '复制全部' : '复制'}
        </Button>
        {hasBlocks && selectedCount > 0 ? (
          <Button
            type="button"
            variant="default"
            size="sm"
            className={styles.ocrButton}
            disabled={props.busy}
            onClick={props.onCopySelected}>
            复制已选 {selectedCount}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className={styles.ocrButton}
          disabled={props.busy || !props.canInsert || props.text.length === 0}
          onClick={props.onInsert}>
          插入标注
        </Button>
      </div>
    </div>
  )
}

export type { OcrSurfaceProps }
export { OcrSurface }
