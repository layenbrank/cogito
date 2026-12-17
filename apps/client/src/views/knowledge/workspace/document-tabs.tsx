import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { cn } from 'cn'

import { useKnowledgeStore } from '@/stores/knowledge'
import { useSpacesStore } from '@/stores/spaces'
import { findFileName, isSamePath, joinPath, normalizeSeparators } from '@/views/knowledge/lib/path.ts'
import { findDocTitle } from '@/views/knowledge/lib/title.ts'

interface DocumentTabsProps {
  onSelect: (path: string) => void
  onClose: (path: string) => void
  onNew: () => void
  onHistory: (direction: 'back' | 'forward') => void
}

function DocumentTabs(props: DocumentTabsProps) {
  const openTabPaths = useKnowledgeStore(function (state) {
    return state.openTabPaths
  })
  const activePath = useKnowledgeStore(function (state) {
    return state.activePath
  })
  const markdown = useKnowledgeStore(function (state) {
    return state.markdown
  })
  const isDirty = useKnowledgeStore(function (state) {
    return state.isDirty
  })
  const isSaving = useKnowledgeStore(function (state) {
    return state.isSaving
  })
  const canBack = useKnowledgeStore(function (state) {
    return state.historyBack.length > 0
  })
  const canForward = useKnowledgeStore(function (state) {
    return state.historyForward.length > 0
  })
  const docs = useSpacesStore(function (state) {
    return state.docs
  })
  const spaces = useSpacesStore(function (state) {
    return state.spaces
  })
  const activeSpaceID = useSpacesStore(function (state) {
    return state.activeSpaceID
  })
  const activeSpace = spaces.find(function (space) {
    return space.id === activeSpaceID
  })

  function titleOf(path: string): string {
    if (isSamePath(path, activePath)) return findDocTitle(markdown, activePath)
    if (activeSpace) {
      const normalized = normalizeSeparators(path).toLowerCase()
      const hit = docs.find(function (doc) {
        return (
          normalizeSeparators(joinPath(activeSpace.rootPath, doc.relPath)).toLowerCase() ===
          normalized
        )
      })
      if (hit?.title) return hit.title
    }
    return findFileName(path).replace(/\.md$/i, '') || '未命名笔记'
  }

  if (openTabPaths.length === 0 && !activePath) return null

  const paths = activePath && !openTabPaths.some(function (path) {
    return isSamePath(path, activePath)
  })
    ? [...openTabPaths, activePath]
    : openTabPaths

  return (
    <div className="border-border/60 bg-background/75 flex h-8 shrink-0 items-center gap-1 border-b px-2 backdrop-blur-md">
      {canBack || canForward ? (
        <div className="flex shrink-0 items-center">
          {canBack ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-foreground size-7 rounded-md"
              aria-label="后退"
              title="后退（Alt+←）"
              onClick={function () {
                props.onHistory('back')
              }}>
              <Icon
                icon="lucide:arrow-left"
                className="size-3.5"
              />
            </Button>
          ) : null}
          {canForward ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground hover:text-foreground size-7 rounded-md"
              aria-label="前进"
              title="前进（Alt+→）"
              onClick={function () {
                props.onHistory('forward')
              }}>
              <Icon
                icon="lucide:arrow-right"
                className="size-3.5"
              />
            </Button>
          ) : null}
        </div>
      ) : null}
      <div
        role="tablist"
        aria-label="打开的笔记"
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
        {paths.map(function (path) {
          const isActive = isSamePath(path, activePath)
          const title = titleOf(path)
          return (
            <div
              key={path}
              role="tab"
              tabIndex={0}
              aria-selected={isActive}
              title={path}
              className={cn(
                'group flex h-7 min-w-0 max-w-48 shrink-0 cursor-default items-center gap-1 rounded-md pr-1 pl-2 text-xs transition-colors',
                isActive
                  ? 'bg-muted/80 text-foreground font-medium'
                  : 'text-muted-foreground hover:bg-muted/45 hover:text-foreground',
                'focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none'
              )}
              onClick={function () {
                props.onSelect(path)
              }}
              onMouseDown={function (event) {
                if (event.button === 1) {
                  event.preventDefault()
                  props.onClose(path)
                }
              }}
              onKeyDown={function (event) {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  props.onSelect(path)
                }
              }}>
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-left"
                title={title}
                onClick={function (event) {
                  event.stopPropagation()
                  props.onSelect(path)
                }}>
                {title}
              </button>
              {isActive && isDirty ? (
                <span
                  className={cn('size-1.5 shrink-0 rounded-full bg-amber-500', isSaving && 'animate-pulse')}
                  title="未保存"
                />
              ) : null}
              <button
                type="button"
                className="hover:bg-foreground/10 flex size-4 shrink-0 items-center justify-center rounded"
                aria-label={`关闭 ${title}`}
                onClick={function (event) {
                  event.stopPropagation()
                  props.onClose(path)
                }}>
                <Icon
                  icon="lucide:x"
                  className="size-3"
                />
              </button>
            </div>
          )
        })}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="text-muted-foreground hover:text-foreground size-7 shrink-0 rounded-md"
        aria-label="新建标签"
        title="新建笔记（Ctrl+T）"
        onClick={props.onNew}>
        <Icon
          icon="lucide:plus"
          className="size-3.5"
        />
      </Button>
    </div>
  )
}

export { DocumentTabs }
