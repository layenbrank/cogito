import { Badge } from '@cogito/design/components/badge'
import { Button } from '@cogito/design/components/button'
import { Input } from '@cogito/design/components/input'
import { ToggleGroup, ToggleGroupItem } from '@cogito/design/components/toggle-group'
import { Icon } from '@iconify/react/offline'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'

import {
  WALLPAPER_FRAMES,
  parseWallpaperFrame,
  type WallpaperFrame
} from '@/features/magnetic-tiles/wallpaper/catalog'
import {
  applyMirrorWallpaper,
  findMirrorWallpaper
} from '@/features/magnetic-tiles/wallpaper/mirror'
import {
  clearWallpaperShelfCache,
  fetchWallpaperShelf,
  findCachedWallpaperShelf,
  findWallpaperSourceByUrl,
  type WallpaperSource
} from '@/features/magnetic-tiles/wallpaper/remote'
import { useShellSurface } from '@/features/window-shell/slots'
import { useMirrorStore } from '@/stores/mirror'

import { WallpaperCard, WallpaperGridSkeleton } from './wallpaper-card'
import { WallpaperDetail } from './wallpaper-detail'
import { WALLPAPER_SOURCE_BY_ID, WALLPAPER_SOURCES } from './wallpaper-meta'
import { WallpaperSidebar } from './wallpaper-sidebar'
import { WallpaperState } from './wallpaper-states'

interface ShelfState {
  source: WallpaperSource
  status: 'loading' | 'ready' | 'error'
  frames: readonly WallpaperFrame[]
  /** 在线图源失败时退到内置 NASA 目录 */
  isFallback?: boolean
}

type ApplyingAction = { kind: 'apply'; src: string } | { kind: 'restore' } | null

function buildInitialSource(paramUrl: string, appliedImage: string | null): WallpaperSource {
  return findWallpaperSourceByUrl(paramUrl || appliedImage) ?? 'commons'
}

function buildInitialShelf(source: WallpaperSource): ShelfState {
  const cached = findCachedWallpaperShelf(source)
  if (cached) return { source, status: 'ready', frames: cached }
  return { source, status: 'loading', frames: [] }
}

function findFallbackTitle(url: string) {
  try {
    const segment = new URL(url).pathname.split('/').filter(Boolean).pop() ?? ''
    const name = decodeURIComponent(segment)
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/~[a-z]+$/i, '')
      .replace(/^\d+px-/i, '')
      .replace(/[_-]+/g, ' ')
      .trim()
    return name || '已应用的壁纸'
  } catch (error) {
    console.debug('[wallpaper] 解析壁纸标题失败', url, error)
    return '已应用的壁纸'
  }
}

function WallpaperPage() {
  const [params, setParams] = useSearchParams()
  const activeMirror = useMirrorStore(function (state) {
    return state.active.mirror
  })
  const appliedImage = findMirrorWallpaper(activeMirror)
  const paramUrl = params.get('url')?.trim() ?? ''
  const paramTitle = params.get('title')?.trim() ?? ''

  const [source, updateSource] = useState<WallpaperSource>(function () {
    return buildInitialSource(paramUrl, appliedImage)
  })
  const [query, updateQuery] = useState('')
  const [shelf, setShelf] = useState<ShelfState>(function () {
    return buildInitialShelf(source)
  })
  const [reloadToken, setReloadToken] = useState(0)
  const [applyingAction, setApplyingAction] = useState<ApplyingAction>(null)
  const applyingRef = useRef(false)

  useShellSurface({
    summary: '壁纸库',
    scrollable: false
  })

  // 只在 URL 本身变化时跟随到对应图源：依赖 source 会在「切完图源、URL 还没清掉」的那一帧被旧 URL 弹回去
  useEffect(
    function () {
      const urlSource = findWallpaperSourceByUrl(paramUrl)
      if (!urlSource) return
      updateSource(urlSource)
    },
    [paramUrl]
  )

  useEffect(
    function () {
      const cached = findCachedWallpaperShelf(source)
      if (cached) {
        setShelf(function (prev) {
          if (prev.source === source && prev.status === 'ready' && prev.frames === cached) return prev
          return { source, status: 'ready', frames: cached }
        })
        return
      }

      let cancelled = false
      setShelf(function (prev) {
        if (prev.source === source && prev.status === 'loading' && prev.frames.length === 0) return prev
        return { source, status: 'loading', frames: [] }
      })
      fetchWallpaperShelf(source)
        .then(function (loaded) {
          if (cancelled) return
          if (!loaded.length) console.warn('[wallpaper] 图库为空', source)
          if (loaded.length) {
            setShelf({ source, status: 'ready', frames: loaded })
            return
          }
          if (source === 'nasa') {
            setShelf({ source, status: 'ready', frames: WALLPAPER_FRAMES, isFallback: true })
            return
          }
          setShelf({ source, status: 'ready', frames: [] })
        })
        .catch(function (error: unknown) {
          console.warn('[wallpaper] 图库加载失败', error)
          if (cancelled) return
          if (source === 'nasa') {
            setShelf({ source, status: 'ready', frames: WALLPAPER_FRAMES, isFallback: true })
            return
          }
          setShelf({ source, status: 'error', frames: [] })
        })

      return function () {
        cancelled = true
      }
    },
    [source, reloadToken]
  )

  const currentShelf = useMemo(function () {
    if (shelf.source === source) return shelf
    return { source, status: 'loading' as const, frames: [] as readonly WallpaperFrame[] }
  }, [shelf, source])

  const frames = currentShelf.frames
  const status = currentShelf.status
  const isLoading = status === 'loading'

  const selected = useMemo(
    function () {
      const preferred = paramUrl || appliedImage || ''
      if (preferred) {
        const urlSource = findWallpaperSourceByUrl(preferred)
        if (!urlSource || urlSource === source) {
          const matched = frames.find(function (frame) {
            return frame.src === preferred
          })
          return matched ?? parseWallpaperFrame(preferred, paramTitle || findFallbackTitle(preferred))
        }
      }
      return frames[0] ?? null
    },
    [appliedImage, frames, paramTitle, paramUrl, source]
  )

  // 旧壁纸 / 已下架的远程壁纸仍留在列表首格，不让选中项凭空消失
  const libraryFrames = useMemo(
    function () {
      if (!selected) return frames
      const exists = frames.some(function (frame) {
        return frame.src === selected.src
      })
      return exists ? frames : [selected, ...frames]
    },
    [frames, selected]
  )

  const visibleFrames = useMemo(
    function () {
      const keyword = query.trim().toLowerCase()
      if (!keyword) return libraryFrames
      return libraryFrames.filter(function (frame) {
        return (
          frame.title.toLowerCase().includes(keyword) ||
          frame.credit.toLowerCase().includes(keyword)
        )
      })
    },
    [libraryFrames, query]
  )

  const appliedFrame = useMemo(
    function () {
      if (!appliedImage) return null
      const fromCurrent = libraryFrames.find(function (frame) {
        return frame.src === appliedImage
      })
      if (fromCurrent) return fromCurrent
      for (const meta of WALLPAPER_SOURCES) {
        const hit = findCachedWallpaperShelf(meta.id)?.find(function (frame) {
          return frame.src === appliedImage
        })
        if (hit) return hit
      }
      return parseWallpaperFrame(appliedImage, findFallbackTitle(appliedImage))
    },
    [appliedImage, libraryFrames]
  )

  const counts = useMemo(
    function () {
      const map: Partial<Record<WallpaperSource, number>> = {}
      for (const meta of WALLPAPER_SOURCES) {
        const cached = findCachedWallpaperShelf(meta.id)
        if (cached) map[meta.id] = cached.length
      }
      if (status === 'ready') map[source] = libraryFrames.length
      return map
    },
    [libraryFrames, source, status]
  )

  useEffect(
    function () {
      if (!selected) return
      if (params.get('url') === selected.src && params.get('title') === selected.title) return
      setParams({ url: selected.src, title: selected.title }, { replace: true })
    },
    [params, selected, setParams]
  )

  const onPick = useCallback(
    function (frame: WallpaperFrame) {
      setParams({ url: frame.src, title: frame.title }, { replace: true })
    },
    [setParams]
  )

  const onApplyWallpaper = useCallback(async function (frame: WallpaperFrame) {
    if (applyingRef.current) return
    const mirror = useMirrorStore.getState().active.mirror
    if (!mirror) {
      toast.error('请先选择镜像')
      return
    }
    applyingRef.current = true
    setApplyingAction({ kind: 'apply', src: frame.src })
    try {
      await applyMirrorWallpaper(mirror, frame.src)
      toast.success(`已设为「${mirror.title}」的壁纸`)
    } catch (error) {
      console.error('[wallpaper] 设置壁纸失败', error)
      toast.error('设置壁纸失败')
    } finally {
      applyingRef.current = false
      setApplyingAction(null)
    }
  }, [])

  const onRestoreWallpaper = useCallback(async function () {
    if (applyingRef.current) return
    const mirror = useMirrorStore.getState().active.mirror
    if (!mirror) {
      toast.error('请先选择镜像')
      return
    }
    applyingRef.current = true
    setApplyingAction({ kind: 'restore' })
    try {
      await applyMirrorWallpaper(mirror, null)
      toast.success('已恢复默认壁纸')
    } catch (error) {
      console.error('[wallpaper] 恢复默认壁纸失败', error)
      toast.error('恢复默认壁纸失败')
    } finally {
      applyingRef.current = false
      setApplyingAction(null)
    }
  }, [])

  useEffect(
    function () {
      function onKey(event: KeyboardEvent) {
        if (event.defaultPrevented) return
        const target = event.target
        if (
          target instanceof HTMLElement &&
          target.closest('input, textarea, select, [contenteditable="true"]')
        ) {
          return
        }
        if (event.key === 'Escape' && query) {
          updateQuery('')
          return
        }
        if (!selected) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          if (!visibleFrames.length) return
          const index = visibleFrames.findIndex(function (frame) {
            return frame.src === selected.src
          })
          const step = event.key === 'ArrowRight' ? 1 : -1
          const nextIndex =
            index < 0
              ? step > 0
                ? 0
                : visibleFrames.length - 1
              : index + step
          if (nextIndex < 0 || nextIndex >= visibleFrames.length) return
          const next = visibleFrames[nextIndex]
          if (!next) return
          event.preventDefault()
          onPick(next)
          return
        }
        if (event.key === 'Enter') {
          if (target instanceof HTMLElement && target.closest('button, a')) return
          event.preventDefault()
          void onApplyWallpaper(selected)
        }
      }

      window.addEventListener('keydown', onKey)
      return function () {
        window.removeEventListener('keydown', onKey)
      }
    },
    [onApplyWallpaper, onPick, query, selected, visibleFrames]
  )

  function reloadCurrent() {
    clearWallpaperShelfCache(source)
    setShelf({ source, status: 'loading', frames: [] })
    setReloadToken(function (value) {
      return value + 1
    })
  }

  function onSelectSource(next: WallpaperSource) {
    if (next === source) return
    updateSource(next)
    updateQuery('')
    setParams({}, { replace: true })
  }

  function onPickSourceToggle(value: string[]) {
    const next = value[0]
    if (next === 'commons' || next === 'nasa' || next === 'bing') onSelectSource(next)
  }

  const meta = WALLPAPER_SOURCE_BY_ID[source]
  const isApplyingAny = applyingAction !== null
  const isApplyingSelected =
    applyingAction?.kind === 'apply' && applyingAction.src === selected?.src
  const isRestoring = applyingAction?.kind === 'restore'
  const isSelectedApplied = Boolean(selected && appliedImage === selected.src)
  const mirrorTitle = activeMirror?.title ?? null
  const keyword = query.trim()

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-background text-foreground">
      <WallpaperSidebar
        source={source}
        counts={counts}
        appliedFrame={appliedFrame}
        mirrorTitle={mirrorTitle}
        isRestoring={isRestoring}
        onSelectSource={onSelectSource}
        onRestore={function () {
          void onRestoreWallpaper()
        }}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/60 bg-background/80 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-sm font-semibold tracking-tight">{meta.label}</h1>
                <Badge
                  variant="secondary"
                  className="shrink-0 font-normal tabular-nums">
                  {isLoading
                    ? '读取中…'
                    : status === 'error'
                      ? '加载失败'
                      : keyword
                        ? `${visibleFrames.length} / ${libraryFrames.length}`
                        : `${libraryFrames.length} 张`}
                </Badge>
                {currentShelf.isFallback ? (
                  <Badge
                    variant="outline"
                    className="shrink-0 gap-1 border-amber-500/40 text-amber-600 dark:text-amber-400">
                    <Icon
                      icon="lucide:wifi-off"
                      className="size-3"
                    />
                    离线
                  </Badge>
                ) : null}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {meta.description} · {meta.short}
                {mirrorTitle ? ` · 应用至 ${mirrorTitle}` : ' · 未选择镜像'}
              </p>
            </div>
          </div>

          <div className="flex min-w-0 shrink-0 items-center gap-2">
            <div className="relative w-44 min-w-0 max-w-full">
              <Icon
                icon="lucide:search"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                value={query}
                placeholder="搜索标题或作者"
                aria-label="搜索壁纸"
                className="h-8 pr-7 pl-8 text-xs"
                onChange={function (event) {
                  updateQuery(event.target.value)
                }}
              />
              {query ? (
                <button
                  type="button"
                  aria-label="清空搜索输入"
                  className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                  onClick={function () {
                    updateQuery('')
                  }}>
                  <Icon
                    icon="lucide:x"
                    className="size-3"
                  />
                </button>
              ) : null}
            </div>
            {appliedImage ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label="恢复默认壁纸"
                disabled={isApplyingAny}
                className="h-8 min-[960px]:hidden"
                onClick={function () {
                  void onRestoreWallpaper()
                }}>
                <Icon
                  icon="lucide:rotate-ccw"
                  className="size-3.5"
                />
                恢复默认
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              title="刷新当前图源"
              aria-label="刷新当前图源"
              disabled={isLoading}
              className="rounded-lg"
              onClick={reloadCurrent}>
              <Icon
                icon={isLoading ? 'lucide:loader' : 'lucide:refresh-cw'}
                className={isLoading ? 'size-3.5 animate-spin' : 'size-3.5'}
              />
            </Button>
          </div>

          <div className="flex w-full items-center gap-2 min-[900px]:hidden">
            <ToggleGroup
              variant="outline"
              size="sm"
              spacing={0}
              value={[source]}
              onValueChange={onPickSourceToggle}>
              {WALLPAPER_SOURCES.map(function (item) {
                return (
                  <ToggleGroupItem
                    key={item.id}
                    type="button"
                    value={item.id}>
                    {item.label}
                  </ToggleGroupItem>
                )
              })}
            </ToggleGroup>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <main
            data-wallpaper-scroll
            className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain p-4">
            {currentShelf.isFallback && status === 'ready' ? (
              <div className="mb-3 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                <Icon
                  icon="lucide:wifi-off"
                  className="size-3.5 shrink-0"
                />
                网络不可用，当前显示内置 NASA 壁纸目录。
              </div>
            ) : null}

            {isLoading ? (
              <WallpaperGridSkeleton />
            ) : status === 'error' ? (
              <WallpaperState
                icon="lucide:cloud-off"
                title="图库加载失败"
                description="网络不可用或图源暂时没有响应。检查网络后重试，或换一个图源。"
                actionLabel="重试"
                onAction={reloadCurrent}
              />
            ) : libraryFrames.length === 0 ? (
              <WallpaperState
                icon="lucide:inbox"
                title="这一组暂时没有壁纸"
                description="稍后再试，或从左侧切换其他图源。"
                actionLabel="重试"
                onAction={reloadCurrent}
              />
            ) : visibleFrames.length === 0 ? (
              <WallpaperState
                icon="lucide:image-off"
                title={`没有匹配「${keyword}」的壁纸`}
                description="换个关键词试试，或清空搜索查看全部壁纸。"
                actionLabel="清空搜索"
                onAction={function () {
                  updateQuery('')
                }}
              />
            ) : (
              <div
                role="list"
                aria-label={`${meta.label}壁纸`}
                className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(12rem,1fr))]">
                {visibleFrames.map(function (frame) {
                  return (
                    <WallpaperCard
                      key={frame.src}
                      frame={frame}
                      isSelected={frame.src === selected?.src}
                      isApplied={frame.src === appliedImage}
                      isApplying={
                        applyingAction?.kind === 'apply' && applyingAction.src === frame.src
                      }
                      isApplyingAny={isApplyingAny}
                      canApply={Boolean(activeMirror)}
                      onSelect={function () {
                        onPick(frame)
                      }}
                      onApply={function () {
                        onPick(frame)
                        void onApplyWallpaper(frame)
                      }}
                    />
                  )
                })}
              </div>
            )}
          </main>

          <WallpaperDetail
            frame={selected}
            source={source}
            isLoading={isLoading}
            isApplied={isSelectedApplied}
            hasAppliedWallpaper={Boolean(appliedImage)}
            mirrorTitle={mirrorTitle}
            isApplying={isApplyingSelected}
            isRestoring={isRestoring}
            onApply={function () {
              if (selected) void onApplyWallpaper(selected)
            }}
            onRestore={function () {
              void onRestoreWallpaper()
            }}
          />
        </div>
      </div>
    </div>
  )
}

export default WallpaperPage
export { WallpaperPage }
