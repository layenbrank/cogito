import { Badge } from '@cogito/design/components/badge'
import { Button } from '@cogito/design/components/button'
import { Kbd } from '@cogito/design/components/kbd'
import { Skeleton } from '@cogito/design/components/skeleton'
import { Spinner } from '@cogito/design/components/spinner'
import { Icon } from '@iconify/react/offline'

import type { WallpaperFrame } from '@/features/magnetic-tiles/wallpaper/catalog'
import type { WallpaperSource } from '@/features/magnetic-tiles/wallpaper/remote'

import { FrameImage } from './wallpaper-card'
import { WALLPAPER_SOURCE_BY_ID } from './wallpaper-meta'

interface WallpaperDetailProps {
  frame: WallpaperFrame | null
  source: WallpaperSource
  isLoading: boolean
  isApplied: boolean
  hasAppliedWallpaper: boolean
  mirrorTitle: string | null
  isApplying: boolean
  isRestoring: boolean
  onApply: () => void
  onRestore: () => void
}

function DetailSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="正在读取壁纸详情"
      className="mt-3 flex flex-col gap-4">
      <Skeleton className="aspect-[16/10] w-full rounded-xl" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
      <Skeleton className="h-8 w-full rounded-lg" />
      <Skeleton className="h-20 w-full rounded-xl" />
    </div>
  )
}

function WallpaperDetail(props: WallpaperDetailProps) {
  const sourceMeta = WALLPAPER_SOURCE_BY_ID[props.source]
  const frame = props.frame

  return (
    <aside className="hidden w-[18rem] shrink-0 flex-col overflow-y-auto border-l border-border/60 bg-card/40 p-4 min-[960px]:flex">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-tight">壁纸详情</h2>
        {frame ? (
          <Badge
            variant="secondary"
            className="font-normal">
            {sourceMeta.label}
          </Badge>
        ) : null}
      </div>

      {props.isLoading && !frame ? (
        <DetailSkeleton />
      ) : frame ? (
        <div className="mt-3 flex min-h-0 flex-1 flex-col gap-4">
          <div className="relative aspect-[16/10] w-full overflow-hidden rounded-xl bg-muted ring-1 ring-border/60">
            <FrameImage
              key={frame.src}
              frame={frame}
              preferThumb={false}
              alt={frame.title}
            />
          </div>

          <div className="min-w-0">
            <h3 className="line-clamp-2 text-base leading-snug font-semibold">{frame.title}</h3>
            <p className="mt-1 truncate text-xs text-muted-foreground">
              {frame.credit || '作者未知'}
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Button
              type="button"
              variant={props.isApplied ? 'secondary' : 'default'}
              className={props.isApplied ? 'w-full disabled:opacity-100' : 'w-full'}
              aria-label={props.isApplied ? '当前已应用此壁纸' : '设为当前镜像壁纸'}
              disabled={!props.mirrorTitle || props.isApplying || props.isApplied}
              title={props.mirrorTitle ? undefined : '请先选择镜像'}
              aria-busy={props.isApplying}
              onClick={props.onApply}>
              {props.isApplying ? (
                <Spinner className="size-3.5" />
              ) : (
                <Icon
                  icon={props.isApplied ? 'lucide:check' : 'lucide:monitor'}
                  className="size-4"
                />
              )}
              {props.isApplied ? '当前壁纸' : '设为壁纸'}
            </Button>
            {props.hasAppliedWallpaper ? (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                aria-label="恢复默认壁纸"
                disabled={props.isApplying || props.isRestoring}
                aria-busy={props.isRestoring}
                onClick={props.onRestore}>
                {props.isRestoring ? (
                  <Spinner className="size-3.5" />
                ) : (
                  <Icon
                    icon="lucide:rotate-ccw"
                    className="size-4"
                  />
                )}
                恢复默认壁纸
              </Button>
            ) : null}
          </div>

          <div className="rounded-xl border border-border/60 bg-muted/20 p-3">
            <dl className="flex flex-col gap-2 text-xs">
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">应用镜像</dt>
                <dd className="min-w-0 truncate text-right font-medium">
                  {props.mirrorTitle ?? '未选择'}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">图源</dt>
                <dd className="text-right">{sourceMeta.label}</dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">许可</dt>
                <dd className="text-right text-muted-foreground">{sourceMeta.short}</dd>
              </div>
            </dl>
          </div>

          <div className="mt-auto flex shrink-0 items-center justify-between gap-2 pt-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1">
              <Kbd>←</Kbd>
              <Kbd>→</Kbd>
              切换
            </span>
            <span className="flex items-center gap-1">
              <Kbd>Enter</Kbd>
              设为壁纸
            </span>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center">
          <Icon
            icon="lucide:image"
            className="size-5 text-muted-foreground/60"
          />
          <p className="text-xs text-muted-foreground">选择一张壁纸查看详情</p>
        </div>
      )}
    </aside>
  )
}

export { WallpaperDetail }
export type { WallpaperDetailProps }
