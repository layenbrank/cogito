import { Button } from '@cogito/design/components/button'
import { Spinner } from '@cogito/design/components/spinner'
import { Icon } from '@iconify/react/offline'
import { cn } from 'cn'

import type { WallpaperFrame } from '@/features/magnetic-tiles/wallpaper/catalog'
import type { WallpaperSource } from '@/features/magnetic-tiles/wallpaper/remote'

import { FrameImage } from './wallpaper-card'
import { WALLPAPER_SOURCE_BY_ID, WALLPAPER_SOURCES } from './wallpaper-meta'

interface WallpaperSidebarProps {
  source: WallpaperSource
  counts: Partial<Record<WallpaperSource, number>>
  appliedFrame: WallpaperFrame | null
  mirrorTitle: string | null
  isRestoring: boolean
  onSelectSource: (source: WallpaperSource) => void
  onRestore: () => void
}

function WallpaperSidebar(props: WallpaperSidebarProps) {
  const activeMeta = WALLPAPER_SOURCE_BY_ID[props.source]

  return (
    <aside className="hidden w-52 shrink-0 flex-col border-r border-sidebar-border/70 bg-sidebar text-sidebar-foreground min-[900px]:flex">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-sidebar-border/70 px-3">
        <Icon
          icon="lucide:image"
          className="size-4 text-primary"
        />
        <span className="text-sm font-semibold tracking-tight">发现壁纸</span>
        <span className="ml-auto text-xs text-muted-foreground">{WALLPAPER_SOURCES.length} 图源</span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <div className="flex flex-col gap-0.5 pt-4">
          <div className="px-2.5 pb-1 text-xs font-medium tracking-wide text-muted-foreground/80">
            图源
          </div>
          {WALLPAPER_SOURCES.map(function (meta) {
            const isActive = meta.id === props.source
            const count = props.counts[meta.id]
            return (
              <Button
                key={meta.id}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={isActive}
                className={cn(
                  'h-auto min-h-12 justify-start gap-2 rounded-lg px-2.5 py-1.5 text-sm font-normal',
                  isActive
                    ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground hover:bg-sidebar-accent'
                    : 'text-foreground/80 hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground'
                )}
                onClick={function () {
                  props.onSelectSource(meta.id)
                }}>
                <Icon
                  icon={meta.icon}
                  className={cn(
                    'size-4 shrink-0',
                    isActive ? 'text-primary opacity-100' : 'opacity-65'
                  )}
                />
                <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                  <span className="max-w-full truncate">{meta.label}</span>
                  <span className="max-w-full truncate text-xs font-normal text-muted-foreground">
                    {meta.description}
                  </span>
                </span>
                {count !== undefined ? (
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-1.5 py-0.5 text-xs leading-none tabular-nums',
                      isActive ? 'bg-primary/15 text-primary' : 'bg-muted/70 text-muted-foreground'
                    )}>
                    {count}
                  </span>
                ) : null}
              </Button>
            )
          })}
        </div>

        <div className="mt-5 flex flex-col gap-2">
          <div className="px-2.5 text-xs font-medium tracking-wide text-muted-foreground/80">
            当前壁纸
          </div>
          <div className="rounded-xl border border-sidebar-border/70 bg-sidebar-accent/40 p-2">
            {props.appliedFrame ? (
              <>
                <div className="relative aspect-[16/10] w-full overflow-hidden rounded-lg bg-muted">
                  <FrameImage
                    frame={props.appliedFrame}
                    preferThumb={false}
                  />
                </div>
                <div className="mt-2 min-w-0">
                  <p className="truncate text-xs font-medium">{props.appliedFrame.title}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {props.mirrorTitle ? `镜像 · ${props.mirrorTitle}` : '未选择镜像'}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={props.isRestoring}
                  className="mt-2 h-7 w-full text-xs"
                  onClick={props.onRestore}>
                  {props.isRestoring ? (
                    <Spinner className="size-3" />
                  ) : (
                    <Icon
                      icon="lucide:rotate-ccw"
                      className="size-3.5"
                    />
                  )}
                  恢复默认
                </Button>
              </>
            ) : (
              <div className="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-sidebar-border px-3 py-5 text-center">
                <Icon
                  icon="lucide:monitor"
                  className="size-5 text-muted-foreground/70"
                />
                <p className="text-xs text-muted-foreground">正在使用默认背景</p>
                <p className="text-xs leading-relaxed text-muted-foreground/70">
                  从图库选择一张即可设为壁纸
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="shrink-0 border-t border-sidebar-border/70 p-3">
        <div className="flex gap-2 text-xs leading-relaxed text-muted-foreground">
          <Icon
            icon="lucide:info"
            className="mt-0.5 size-3.5 shrink-0"
          />
          <span>{activeMeta.note}</span>
        </div>
      </div>
    </aside>
  )
}

export { WallpaperSidebar }
export type { WallpaperSidebarProps }
