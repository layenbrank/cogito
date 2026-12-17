import { Icon } from '@iconify/react/offline'
import {
  Dialog,
  DialogContent,
  DialogTitle
} from '@cogito/design/components/dialog'
import { Input } from '@cogito/design/components/input'
import { cn } from 'cn'
import Fuse from 'fuse.js'
import { useEffect, useMemo, useRef, useState } from 'react'

import { useKnowledgeStore } from '@/stores/knowledge'
import { useSpacesStore } from '@/stores/spaces'
import { toNoteDisplayPath, isNoteSourcePath } from '@/views/knowledge/lib/note-scope.ts'
import { findFileName, joinPath, normalizeSeparators } from '@/views/knowledge/lib/path.ts'
import { createNoteInSource } from '@/views/knowledge/lib/session.ts'
import { openSpaceDoc } from '@/views/knowledge/lib/open-space-doc.ts'
import { openEditorPath } from '@/views/knowledge/workspace/editor-context.ts'

interface QuickItem {
  absolute: string
  title: string
  relPath: string
  subtitle: string
  isRecent: boolean
}

interface QuickSwitcherProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

function QuickSwitcher(props: QuickSwitcherProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const docs = useSpacesStore(function (state) {
    return state.docs
  })
  const spaces = useSpacesStore(function (state) {
    return state.spaces
  })
  const activeSpaceID = useSpacesStore(function (state) {
    return state.activeSpaceID
  })
  const recentPaths = useKnowledgeStore(function (state) {
    return state.recentPaths
  })
  const showAllFolders = useKnowledgeStore(function (state) {
    return state.showAllFolders
  })

  const activeSpace = spaces.find(function (space) {
    return space.id === activeSpaceID
  })

  const items = useMemo(
    function () {
      const list: QuickItem[] = []
      const seen = new Set<string>()
      for (const path of recentPaths) {
        const key = normalizeSeparators(path).toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        const title = findFileName(path).replace(/\.md$/i, '')
        list.push({
          absolute: path,
          title,
          relPath: '',
          subtitle: path,
          isRecent: true
        })
      }
      if (activeSpace) {
        for (const doc of docs) {
          if (!showAllFolders && !isNoteSourcePath(doc.relPath)) continue
          const absolute = joinPath(activeSpace.rootPath, doc.relPath)
          const key = normalizeSeparators(absolute).toLowerCase()
          if (seen.has(key)) {
            const existing = list.find(function (item) {
              return normalizeSeparators(item.absolute).toLowerCase() === key
            })
            if (existing) {
              existing.title = doc.title || existing.title
              existing.relPath = doc.relPath
              existing.subtitle = toNoteDisplayPath(doc.relPath) || doc.relPath
            }
            continue
          }
          seen.add(key)
          list.push({
            absolute,
            title: doc.title || findFileName(doc.relPath).replace(/\.md$/i, ''),
            relPath: doc.relPath,
            subtitle: toNoteDisplayPath(doc.relPath) || doc.relPath,
            isRecent: false
          })
        }
      }
      return list
    },
    [activeSpace, docs, recentPaths, showAllFolders]
  )

  const fuse = useMemo(
    function () {
      return new Fuse(items, {
        keys: ['title', 'subtitle'],
        threshold: 0.42,
        ignoreLocation: true,
        shouldSort: true
      })
    },
    [items]
  )

  const results = useMemo(
    function () {
      const trimmed = query.trim()
      if (!trimmed) return items.slice(0, 12)
      return fuse
        .search(trimmed)
        .slice(0, 12)
        .map(function (result) {
          return result.item
        })
    },
    [fuse, items, query]
  )

  useEffect(
    function () {
      if (!props.open) return
      setQuery('')
      setActiveIndex(0)
      const frame = window.requestAnimationFrame(function () {
        inputRef.current?.focus()
      })
      return function () {
        window.cancelAnimationFrame(frame)
      }
    },
    [props.open]
  )

  useEffect(
    function () {
      setActiveIndex(0)
    },
    [query]
  )

  function select(item: QuickItem) {
    props.onOpenChange(false)
    if (item.relPath) {
      openSpaceDoc(item.relPath)
      return
    }
    openEditorPath(item.absolute)
  }

  async function createFromQuery() {
    const title = query.trim()
    if (!title) return
    props.onOpenChange(false)
    await createNoteInSource({ title })
  }

  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}>
      <DialogContent className="top-[18%] flex max-h-[60vh] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-[560px]">
        <DialogTitle className="sr-only">快速切换笔记</DialogTitle>
        <div className="border-border/60 flex items-center gap-2 border-b px-3">
          <Icon
            icon="lucide:search"
            className="text-muted-foreground size-4 shrink-0"
          />
          <Input
            ref={inputRef}
            value={query}
            placeholder="按标题或路径快速切换（无匹配按 Enter 新建）"
            className="h-11 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
            onChange={function (event) {
              setQuery(event.target.value)
            }}
            onKeyDown={function (event) {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape') {
                event.preventDefault()
                props.onOpenChange(false)
                return
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setActiveIndex(function (index) {
                  return results.length ? (index + 1) % results.length : 0
                })
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setActiveIndex(function (index) {
                  return results.length ? (index - 1 + results.length) % results.length : 0
                })
                return
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                const hit = results[activeIndex]
                if (hit) select(hit)
                else void createFromQuery()
              }
            }}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {results.length === 0 ? (
            <button
              type="button"
              className="hover:bg-muted/60 text-foreground flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm"
              onClick={function () {
                void createFromQuery()
              }}>
              <Icon
                icon="lucide:file-plus-2"
                className="text-muted-foreground size-4"
              />
              新建笔记「{query.trim()}」
            </button>
          ) : (
            <ul className="space-y-0.5">
              {results.map(function (item, index) {
                const isActive = index === activeIndex
                return (
                  <li key={item.absolute}>
                    <button
                      type="button"
                      className={cn(
                        'hover:bg-muted/60 flex w-full flex-col rounded-md px-2.5 py-1.5 text-left transition-colors',
                        isActive && 'bg-muted/70'
                      )}
                      onMouseEnter={function () {
                        setActiveIndex(index)
                      }}
                      onClick={function () {
                        select(item)
                      }}>
                      <span className="text-foreground flex w-full items-center gap-1.5 truncate text-sm font-medium">
                        <Icon
                          icon="lucide:file-text"
                          className="text-muted-foreground size-3.5 shrink-0"
                        />
                        <span className="truncate">{item.title}</span>
                        {item.isRecent ? (
                          <span className="text-muted-foreground ml-auto shrink-0 text-xs">
                            最近
                          </span>
                        ) : null}
                      </span>
                      <span className="text-muted-foreground mt-0.5 truncate pl-5 text-xs">
                        {item.subtitle}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
        <div className="text-muted-foreground border-border/50 flex shrink-0 items-center gap-3 border-t px-3 py-1.5 text-xs">
          <span>↑↓ 选择</span>
          <span>Enter 打开</span>
          <span>Esc 关闭</span>
          <span className="ml-auto">Ctrl/⌘+P</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export { QuickSwitcher }
