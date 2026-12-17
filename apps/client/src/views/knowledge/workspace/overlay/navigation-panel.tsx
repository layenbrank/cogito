import { Button } from '@cogito/design/components/button'
import { Input } from '@cogito/design/components/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@cogito/design/components/tooltip'
import { Icon } from '@iconify/react/offline'
import { cn } from 'cn'
import { useEffect, useRef, type KeyboardEvent } from 'react'

import { ContextMenu } from '@/components/contextmenu'
import { useKnowledgeStore } from '@/stores/knowledge'
import { splitHighlightSegments } from '@/views/knowledge/lib/highlight-text.ts'
import { toNoteDisplayPath } from '@/views/knowledge/lib/note-scope.ts'
import { findFileName } from '@/views/knowledge/lib/path.ts'
import { t } from '@/views/knowledge/locale.ts'
import { FileTreeItem } from '@/views/workspace/overlay/file-tree-item.tsx'
import { ROOT_KEY } from '@/views/knowledge/workspace/overlay/use-navigation-tree.ts'
import type { useNavigationTree } from '@/views/knowledge/workspace/overlay/use-navigation-tree.ts'
import type { useNavigationMutations } from '@/views/knowledge/workspace/overlay/use-navigation-mutations.tsx'
import {
  useNavigationSearch,
  type KnowledgeHit
} from '@/views/knowledge/workspace/overlay/use-navigation-search.ts'

function HighlightedText(props: { text: string; query: string }) {
  return (
    <>
      {splitHighlightSegments(props.text, props.query).map(function (segment, index) {
        return segment.isMatch ? (
          <mark
            key={index}
            className="bg-yellow-300/50 text-foreground rounded-[2px] dark:bg-yellow-400/30">
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        )
      })}
    </>
  )
}

type NavigationTree = ReturnType<typeof useNavigationTree>
type NavigationMutations = ReturnType<typeof useNavigationMutations>

interface NavigationPanelProps {
  tree: NavigationTree
  mutations: NavigationMutations
  embedded?: boolean
}

function InlineRenameBar(props: {
  tree: NavigationTree
  mutations: NavigationMutations
}) {
  const target = props.mutations.renameTarget
  const inputRef = useRef<HTMLInputElement | null>(null)
  const targetKey = target?.absolute ?? null

  useEffect(
    function () {
      if (!targetKey) return
      const frame = window.requestAnimationFrame(function () {
        inputRef.current?.focus()
        inputRef.current?.select()
      })
      return function () {
        window.cancelAnimationFrame(frame)
      }
    },
    [targetKey]
  )

  if (!target) return null

  return (
    <div className="border-border/50 bg-muted/25 flex shrink-0 items-center gap-1.5 border-b px-2 py-1.5">
      <span className="text-muted-foreground shrink-0 text-xs">重命名</span>
      <Input
        ref={inputRef}
        value={target.name}
        aria-label={`重命名 ${findFileName(target.absolute)}`}
        className="h-7 min-w-0 flex-1 text-xs"
        onChange={function (event) {
          props.mutations.setRenameTarget(function (prev) {
            if (!prev) return prev
            return { ...prev, name: event.target.value }
          })
        }}
        onKeyDown={function (event) {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') {
            event.preventDefault()
            void props.mutations.onConfirmRename(props.tree.clearAbsolutePathCache)
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            props.mutations.setRenameTarget(null)
          }
        }}
      />
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 shrink-0 px-2 text-xs"
        onClick={function () {
          void props.mutations.onConfirmRename(props.tree.clearAbsolutePathCache)
        }}>
        确定
      </Button>
    </div>
  )
}

function NavigationPanel(props: NavigationPanelProps) {
  const tree = props.tree
  const embedded = Boolean(props.embedded)
  const fileQuery = useKnowledgeStore(function (state) {
    return state.fileQuery
  })
  const toSetFileQuery = useKnowledgeStore(function (state) {
    return state.toSetFileQuery
  })
  const selectedDir = useKnowledgeStore(function (state) {
    return state.selectedDir
  })
  const showAllFolders = useKnowledgeStore(function (state) {
    return state.showAllFolders
  })
  const draggingKeyRef = useRef<string | null>(null)
  const dropRowRef = useRef<Element | null>(null)

  function clearDropTarget() {
    if (dropRowRef.current) dropRowRef.current.removeAttribute('data-drop-target')
    dropRowRef.current = null
  }
  const noteTargetLabel = (function () {
    const raw = selectedDir || 'raw/sources'
    const display = toNoteDisplayPath(raw)
    return display || 'raw/sources'
  })()
  const search = useNavigationSearch(fileQuery)
  const isSearchingMode = Boolean(fileQuery.trim())

  useEffect(
    function () {
      function focusSearch() {
        const input = document.querySelector<HTMLInputElement>(
          'input[data-knowledge-search]'
        )
        input?.focus()
        input?.select()
      }
      window.addEventListener('knowledge:focus-search', focusSearch)
      return function () {
        window.removeEventListener('knowledge:focus-search', focusSearch)
      }
    },
    []
  )

  function selectHit(hit: KnowledgeHit) {
    search.selectHit(hit)
    toSetFileQuery('')
  }

  async function createFromQuery() {
    const created = await search.createFromQuery()
    if (created) toSetFileQuery('')
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      toSetFileQuery('')
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (search.hits.length > 0) {
        search.setActiveIndex(function (index) {
          return (index + 1) % search.hits.length
        })
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (search.hits.length > 0) {
        search.setActiveIndex(function (index) {
          return (index - 1 + search.hits.length) % search.hits.length
        })
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const hit = search.hits[search.activeIndex]
      if (hit) selectHit(hit)
      else if (fileQuery.trim()) void createFromQuery()
    }
  }

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col overflow-hidden',
        embedded
          ? 'bg-transparent'
          : 'border-r border-border/50 bg-background/65 backdrop-blur-md'
      )}>
      {embedded ? (
        <div className="flex shrink-0 items-center gap-1 border-b border-border/40 px-2 py-1.5">
          <div className="relative min-w-0 flex-1">
            <Icon
              icon="lucide:search"
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2"
            />
            <Input
              data-knowledge-search
              value={fileQuery}
              placeholder={t('DOC_SEARCH')}
              className="border-border/70 bg-muted/40 h-8 rounded-md pl-8 text-[13px]"
              onChange={function (event) {
                toSetFileQuery(event.target.value)
              }}
              onKeyDown={handleSearchKeyDown}
            />
          </div>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-8 shrink-0 rounded-md"
                  aria-label={t('NEW_FILE')}
                  onClick={function () {
                    void props.mutations.onCreateAtRoot()
                  }}
                />
              }>
              <Icon
                icon="lucide:file-plus-2"
                className="size-4"
              />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t('NEW_FILE')}
              {showAllFolders ? '' : ` → ${noteTargetLabel}`}
            </TooltipContent>
          </Tooltip>
        </div>
      ) : (
        <form
          className="flex shrink-0 items-center gap-2 border-b border-border/50 px-3 py-2.5"
          onSubmit={function (event) {
            event.preventDefault()
          }}>
          <div className="relative min-w-0 flex-1">
            <Icon
              icon="lucide:search"
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
            />
            <Input
              data-knowledge-search
              value={fileQuery}
              placeholder={t('DOC_SEARCH')}
              className="h-9 pl-8 text-sm"
              onChange={function (event) {
                toSetFileQuery(event.target.value)
              }}
              onKeyDown={handleSearchKeyDown}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            className="h-9 px-3"
            disabled={!fileQuery.trim()}>
            搜索
          </Button>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="size-9 shrink-0"
                  aria-label={t('NEW_FILE')}
                  onClick={function () {
                    void props.mutations.onCreateAtRoot()
                  }}
                />
              }>
              <Icon
                icon="lucide:file-plus-2"
                className="size-3.5"
              />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {t('NEW_FILE')}
              {showAllFolders ? '' : ` → ${noteTargetLabel}`}
            </TooltipContent>
          </Tooltip>
        </form>
      )}
      <InlineRenameBar
        tree={tree}
        mutations={props.mutations}
      />
      {isSearchingMode ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-1 text-sm">
          {search.isSearching && search.hits.length === 0 ? (
            <p className="text-muted-foreground flex items-center gap-1.5 px-2 py-3 text-xs">
              <Icon
                icon="lucide:loader-circle"
                className="size-3.5 animate-spin"
              />
              正在搜索…
            </p>
          ) : null}
          {!search.isSearching && search.hits.length === 0 ? (
            <div className="px-2 py-3">
              <p className="text-muted-foreground text-xs">没有匹配的笔记</p>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="mt-2 h-8 w-full gap-1.5 text-xs"
                onClick={function () {
                  void createFromQuery()
                }}>
                <Icon
                  icon="lucide:file-plus-2"
                  className="size-3.5"
                />
                新建笔记「{fileQuery.trim()}」
              </Button>
            </div>
          ) : null}
          {search.hits.length > 0 ? (
            <ul className="space-y-0.5">
              {search.hits.map(function (hit, index) {
                const rel = toNoteDisplayPath(hit.relPath || hit.docId)
                const isActive = index === search.activeIndex
                return (
                  <li key={`${hit.relPath}-${hit.docId}`}>
                    <button
                      type="button"
                      className={cn(
                        'hover:bg-muted/60 focus-visible:bg-muted/60 w-full rounded-md px-2 py-1.5 text-left outline-none transition-colors',
                        isActive && 'bg-muted/70'
                      )}
                      onClick={function () {
                        selectHit(hit)
                      }}>
                      <span className="text-foreground block truncate text-sm font-medium">
                        <HighlightedText
                          text={hit.title || findFileName(hit.relPath)}
                          query={fileQuery}
                        />
                      </span>
                      {rel ? (
                        <span className="text-muted-foreground block truncate text-xs">
                          {rel}
                        </span>
                      ) : null}
                      {hit.snippet ? (
                        <span className="text-muted-foreground mt-0.5 line-clamp-2 block text-xs leading-relaxed">
                          <HighlightedText
                            text={hit.snippet}
                            query={fileQuery}
                          />
                        </span>
                      ) : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
      ) : (
        <ContextMenu
          trigger="[data-tree-key]"
          findItems={props.mutations.findTreeMenuItems}>
          <ul
            data-tree-key={ROOT_KEY}
            data-tree-kind="directory"
            className="min-h-0 flex-1 list-none overflow-x-hidden overflow-y-auto overscroll-y-contain p-1 text-sm"
            onDragStart={function (event) {
              const target = event.target as HTMLElement | null
              const row = target?.closest('[data-tree-key]')
              const treeKey = row?.getAttribute('data-tree-key')
              if (!row || !treeKey || treeKey === ROOT_KEY) {
                event.preventDefault()
                return
              }
              draggingKeyRef.current = treeKey
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', treeKey)
            }}
            onDragOver={function (event) {
              const dragged = draggingKeyRef.current
              if (!dragged) return
              const target = event.target as HTMLElement | null
              const row = target?.closest('[data-tree-key]')
              if (!row || row.getAttribute('data-tree-kind') !== 'directory') {
                clearDropTarget()
                return
              }
              const key = row.getAttribute('data-tree-key') ?? ''
              if (!key || key === ROOT_KEY || key === dragged) {
                clearDropTarget()
                return
              }
              if (dragged.indexOf('/') >= 0 && key.startsWith(`${dragged}/`)) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              if (dropRowRef.current !== row) {
                clearDropTarget()
                row.setAttribute('data-drop-target', 'true')
                dropRowRef.current = row
              }
            }}
            onDragLeave={function (event) {
              const ul = event.currentTarget
              const related = event.relatedTarget as Node | null
              if (!related || !ul.contains(related)) clearDropTarget()
            }}
            onDrop={function (event) {
              event.preventDefault()
              const target = event.target as HTMLElement | null
              const row = target?.closest('[data-tree-key]')
              const targetKey = row?.getAttribute('data-tree-key')
              const dragged = draggingKeyRef.current || event.dataTransfer.getData('text/plain')
              clearDropTarget()
              draggingKeyRef.current = null
              if (
                !dragged ||
                !targetKey ||
                targetKey === ROOT_KEY ||
                dragged === targetKey ||
                row?.getAttribute('data-tree-kind') !== 'directory'
              ) {
                return
              }
              void props.mutations.movePathByKey(
                dragged,
                targetKey,
                tree.clearAbsolutePathCache
              )
            }}
            onDragEnd={function () {
              clearDropTarget()
              draggingKeyRef.current = null
            }}
            onKeyDown={function (event) {
              if (event.nativeEvent.isComposing) return
              const target = event.target as HTMLElement | null
              const row = target?.closest('[data-tree-key]')
              const treeKey = row?.getAttribute('data-tree-key')
              if (!treeKey || treeKey === ROOT_KEY) return
              const isDirectory = row?.getAttribute('data-tree-kind') === 'directory'
              if (event.key === 'F2') {
                event.preventDefault()
                void props.mutations.beginRenameByKey(treeKey, isDirectory)
              }
              if (event.key === 'Delete') {
                event.preventDefault()
                void props.mutations.requestDeleteByKey(treeKey, isDirectory)
              }
            }}>
            {tree.nodes.map(function (node) {
              const showRowActions = node.key !== ROOT_KEY
              return (
                <FileTreeItem
                  key={node.key}
                  node={node}
                  activeKey={tree.activeKey}
                  expandedKeys={tree.expandedKeys}
                  selectedDirKey={selectedDir}
                  emptyHint={t('TREE_EMPTY')}
                  rowActions={showRowActions}
                  onQuickCreate={showRowActions ? props.mutations.onCreateNoteAt : undefined}
                  onFetch={tree.fetchChildren}
                  onSelect={tree.onSelect}
                  onExpandChange={tree.onExpandChange}
                />
              )
            })}
          </ul>
        </ContextMenu>
      )}
    </div>
  )
}

export { NavigationPanel }
