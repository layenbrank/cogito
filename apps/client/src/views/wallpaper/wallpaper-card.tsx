import { Button } from '@cogito/design/components/button'
import { Skeleton } from '@cogito/design/components/skeleton'
import { Spinner } from '@cogito/design/components/spinner'
import { Icon } from '@iconify/react/offline'
import { cn } from 'cn'
import { useEffect, useRef, useState } from 'react'

import type { WallpaperFrame } from '@/features/magnetic-tiles/wallpaper/catalog'

interface FrameImageProps {
  frame: WallpaperFrame
  /** 网格卡优先用缩略图；详情预览直接用原图 */
  preferThumb?: boolean
  alt?: string
  className?: string
}

function FrameImage(props: FrameImageProps) {
  const initial = props.preferThumb === false ? props.frame.src : props.frame.thumb || props.frame.src
  const [src, updateSrc] = useState(initial)
  const [isBroken, updateBroken] = useState(false)

  useEffect(
    function () {
      updateSrc(initial)
      updateBroken(false)
    },
    [initial]
  )

  if (isBroken) {
    return (
      <div
        className={cn(
          'flex size-full items-center justify-center bg-muted text-muted-foreground/60',
          props.className
        )}>
        <Icon
          icon="lucide:image-off"
          className="size-5"
        />
      </div>
    )
  }

  return (
    <img
      src={src}
      alt={props.alt ?? ''}
      loading="lazy"
      decoding="async"
      className={cn('size-full object-cover', props.className)}
      onError={function () {
        console.warn('[wallpaper] image failed', src)
        if (src !== props.frame.src) {
          updateSrc(props.frame.src)
          return
        }
        updateBroken(true)
      }}
    />
  )
}

interface WallpaperCardProps {
  frame: WallpaperFrame
  isSelected: boolean
  isApplied: boolean
  isApplying: boolean
  isApplyingAny: boolean
  canApply: boolean
  onSelect: () => void
  onApply: () => void
}

function WallpaperCard(props: WallpaperCardProps) {
  const cardRef = useRef<HTMLElement>(null)

  useEffect(
    function () {
      if (!props.isSelected) return
      const node = cardRef.current
      const scroller = node?.closest('[data-wallpaper-scroll]')
      if (!node || !scroller) return
      const nodeRect = node.getBoundingClientRect()
      const scrollRect = scroller.getBoundingClientRect()
      if (nodeRect.top >= scrollRect.top && nodeRect.bottom <= scrollRect.bottom) return
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    },
    [props.isSelected]
  )

  const frame = props.frame

  return (
    <article
      ref={cardRef}
      data-wallpaper-card={frame.src}
      className={cn(
        'group relative min-w-0 overflow-hidden rounded-xl border bg-muted/30 transition-[border-color,box-shadow] duration-200 ease-out',
        props.isSelected
          ? 'border-primary shadow-[0_0_0_2px_color-mix(in_oklab,var(--primary)_22%,transparent)]'
          : 'border-border/60 hover:border-border hover:shadow-[0_6px_20px_color-mix(in_oklab,var(--foreground)_12%,transparent)]'
      )}>
      <button
        type="button"
        aria-pressed={props.isSelected}
        aria-label={`查看壁纸：${frame.title}`}
        className="relative block aspect-[16/10] w-full overflow-hidden text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={props.onSelect}
        onDoubleClick={function () {
          if (!props.isApplied && props.canApply && !props.isApplyingAny) props.onApply()
        }}>
        <FrameImage
          frame={frame}
          className="transition-transform duration-300 ease-out group-hover:scale-[1.04]"
        />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-linear-to-t from-black/75 via-black/30 to-transparent px-2.5 pb-2 pt-8">
          <p className="truncate text-xs font-medium text-white">{frame.title}</p>
          {frame.credit ? (
            <p className="truncate text-xs text-white/70">{frame.credit}</p>
          ) : null}
        </div>
      </button>

      {props.isApplied ? (
        <span className="pointer-events-none absolute top-2 left-2 flex h-5 items-center gap-1 rounded-full bg-primary px-2 text-xs leading-none font-medium text-primary-foreground shadow-sm">
          <Icon
            icon="lucide:check"
            className="size-3"
          />
          当前壁纸
        </span>
      ) : (
        <div className="absolute top-2 right-2 transition-opacity duration-150 min-[960px]:opacity-0 min-[960px]:group-focus-within:opacity-100 min-[960px]:group-hover:opacity-100">
          <Button
            type="button"
            size="sm"
            aria-label={`将「${frame.title}」设为壁纸`}
            disabled={!props.canApply || props.isApplyingAny}
            title={props.canApply ? '设为当前镜像的壁纸' : '请先选择镜像'}
            className="h-7 gap-1 rounded-full bg-background/92 px-2.5 text-xs text-foreground shadow-sm backdrop-blur hover:bg-background"
            onClick={props.onApply}>
            {props.isApplying ? (
              <Spinner className="size-3" />
            ) : (
              <Icon
                icon="lucide:monitor"
                className="size-3.5"
              />
            )}
            设为壁纸
          </Button>
        </div>
      )}
    </article>
  )
}

function WallpaperGridSkeleton(props: { count?: number }) {
  const count = props.count ?? 12
  return (
    <div
      aria-busy="true"
      aria-label="正在读取壁纸"
      className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(12rem,1fr))]">
      {Array.from({ length: count }).map(function (_, index) {
        return (
          <Skeleton
            key={index}
            className="aspect-[16/10] w-full rounded-xl"
          />
        )
      })}
    </div>
  )
}

export { FrameImage, WallpaperCard, WallpaperGridSkeleton }
export type { FrameImageProps, WallpaperCardProps }
