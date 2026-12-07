import { useRef } from 'react'
import { Button } from '@cogito/design/components/button'
import { useThrough } from '@/hooks/use-through'
import type { LongState } from '@/features/capture/use-capture-long'
import styles from '@/features/capture/capture.module.scss'

interface LongCaptureBarProps {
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

/** 长截屏控制条：采集态下 overlay 已穿透，只有这块命中矩形保持可点 */
function LongCaptureBar(props: LongCaptureBarProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  useThrough('capture-long', { rootRef, enabled: true })

  const collecting = props.state === 'collecting'
  const stitching = props.state === 'stitching'
  const done = props.state === 'done'

  return (
    <div ref={rootRef} data-region="false" className={styles.longBar}>
      <span className={styles.longBarTitle}>
        {stitching
          ? '拼接中…'
          : done
            ? '长截屏完成'
            : `已抓 ${props.frames} 帧${props.error ? ' · 出错' : ''}`}
      </span>

      {collecting ? (
        <>
          <Button type="button" variant="default" size="sm" onClick={props.onGrab}>
            抓一帧
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={props.frames < 2}
            onClick={props.onFinish}>
            完成
          </Button>
        </>
      ) : null}

      {done ? (
        <>
          <Button type="button" variant="default" size="sm" onClick={props.onCopy}>
            复制
          </Button>
          <Button type="button" variant="default" size="sm" onClick={props.onSave}>
            保存
          </Button>
          <Button type="button" variant="default" size="sm" onClick={props.onPin}>
            贴图
          </Button>
        </>
      ) : null}

      {!stitching ? (
        <Button type="button" variant="ghost" size="sm" onClick={props.onCancel}>
          {done ? '关闭' : '取消'}
        </Button>
      ) : null}
    </div>
  )
}

export { LongCaptureBar }
export type { LongCaptureBarProps }
