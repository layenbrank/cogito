import { Button } from '@cogito/design/components/button'
import { clsx } from 'clsx'

import type { OcrBlock } from '@/apis/capture'
import styles from '@/features/capture/capture.module.scss'

interface OcrTextOverlayProps {
  blocks: OcrBlock[]
  sourceImage: HTMLImageElement | null
  selected: Set<number>
  onToggleBlock: (index: number) => void
  onCopySelected: () => void
  onClose: () => void
}

/** 冻结帧上的可点选文本块层：点击块选中/取消，底部条复制已选（PixPin 划选的简化版） */
function OcrTextOverlay(props: OcrTextOverlayProps) {
  if (props.blocks.length === 0) return null
  const scale = props.sourceImage
    ? props.sourceImage.naturalWidth / Math.max(window.innerWidth, 1)
    : 1
  const count = props.selected.size

  return (
    <div className={styles.ocrOverlay}>
      {props.blocks.map(function (block, index) {
        const active = props.selected.has(index)
        return (
          <button
            key={index}
            type="button"
            className={clsx(styles.ocrOverlayBlock, active && styles.ocrOverlayBlockActive)}
            style={{
              left: block.x / scale,
              top: block.y / scale,
              width: Math.max(10, block.width / scale),
              height: Math.max(10, block.height / scale)
            }}
            aria-label={`选中文本块 ${index + 1}`}
            onClick={function () {
              props.onToggleBlock(index)
            }}>
            {block.text}
          </button>
        )
      })}
      <div className={styles.ocrOverlayBar}>
        <span className={styles.ocrOverlayHint}>
          {count > 0 ? `已选 ${count} 块` : '点击图片上的文字块选中'}
        </span>
        <Button
          type="button"
          variant="default"
          size="sm"
          disabled={count === 0}
          onClick={props.onCopySelected}>
          复制已选
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={props.onClose}>
          完成
        </Button>
      </div>
    </div>
  )
}

export type { OcrTextOverlayProps }
export { OcrTextOverlay }
