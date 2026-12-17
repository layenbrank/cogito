/**
 * 文档头：标题 + 元信息 + 右侧少量控件（模式 / 大纲抽屉 / 查找）。
 *
 * 编辑器优先之后这里只做「我现在写的是哪篇」：模式收进下拉，专注在标题栏菜单，
 * 不再让一排 32px 分段按钮霸占正文上方。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@cogito/design/components/tooltip'
import { cn } from 'cn'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { useKnowledgeStore } from '@/stores/knowledge'
import { toNoteDisplayPath } from '@/views/knowledge/lib/note-scope.ts'
import { renameActiveDocumentTitle } from '@/views/knowledge/lib/session.ts'
import { findDocTitle } from '@/views/knowledge/lib/title.ts'
import type { KnowledgeViewMode } from '@/views/knowledge/lib/types.ts'
import { t } from '@/views/knowledge/locale.ts'
import { useSurfaceStore } from '@/views/knowledge/surface/store.ts'

const MODES: readonly { mode: KnowledgeViewMode; label: string }[] = [
  { mode: 'live', label: t('MODE_LIVE') },
  { mode: 'source', label: t('MODE_SOURCE') },
  { mode: 'split', label: t('MODE_SPLIT') }
]

function findRelPath(path: string | null, rootDir: string | null): string {
  if (!path) return ''
  if (rootDir && path.toLowerCase().startsWith(rootDir.toLowerCase())) {
    return path
      .slice(rootDir.length)
      .replace(/^[\\/]/, '')
      .replace(/\\/g, '/')
  }
  return path.split(/[\\/]/).slice(-2).join('/')
}

function ModeButton(props: {
  mode: KnowledgeViewMode
  current: KnowledgeViewMode
  label: string
  onPick: (mode: KnowledgeViewMode) => void
}) {
  return (
    <DropdownMenuItem
      className="gap-2"
      onClick={function () {
        props.onPick(props.mode)
      }}>
      <Icon
        icon="lucide:check"
        className={cn('size-4', props.current === props.mode ? 'text-primary' : 'opacity-0')}
      />
      {props.label}
    </DropdownMenuItem>
  )
}

function DocumentHeader(props: { onToggleFind: () => void }) {
  const markdown = useKnowledgeStore(function (state) {
    return state.markdown
  })
  const activePath = useKnowledgeStore(function (state) {
    return state.activePath
  })
  const rootDir = useKnowledgeStore(function (state) {
    return state.rootDir
  })
  const stats = useKnowledgeStore(function (state) {
    return state.stats
  })
  const isSaving = useKnowledgeStore(function (state) {
    return state.isSaving
  })
  const lastSavedAt = useKnowledgeStore(function (state) {
    return state.lastSavedAt
  })
  const titleEditRequest = useKnowledgeStore(function (state) {
    return state.titleEditRequest
  })
  const viewMode = useKnowledgeStore(function (state) {
    return state.viewMode
  })
  const toSetViewMode = useKnowledgeStore(function (state) {
    return state.toSetViewMode
  })
  const isAsideOpen = useKnowledgeStore(function (state) {
    return state.isOutlineOpen
  })
  const asideTab = useSurfaceStore(function (state) {
    return state.asideTab
  })
  const toToggleAside = useSurfaceStore(function (state) {
    return state.toToggleAside
  })

  const title = findDocTitle(markdown, activePath)
  const relPath = toNoteDisplayPath(findRelPath(activePath, rootDir))
  const isOutlineOpen = isAsideOpen && asideTab === 'outline'
  const currentMode = MODES.find(function (item) {
    return item.mode === viewMode
  })

  const [isEditingTitle, setIsEditingTitle] = useState(false)
  const [draftTitle, setDraftTitle] = useState(title)
  const [showSaved, setShowSaved] = useState(false)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const skipBlurRef = useRef(false)
  const lastHandledRequestRef = useRef(titleEditRequest)

  useEffect(
    function () {
      if (!lastSavedAt) return
      setShowSaved(true)
      const timer = window.setTimeout(function () {
        setShowSaved(false)
      }, 1800)
      return function () {
        window.clearTimeout(timer)
      }
    },
    [lastSavedAt]
  )

  useEffect(
    function () {
      if (isEditingTitle) return
      setDraftTitle(title)
    },
    [title, isEditingTitle]
  )

  useEffect(
    function () {
      if (titleEditRequest === lastHandledRequestRef.current) return
      lastHandledRequestRef.current = titleEditRequest
      if (!activePath) return
      setDraftTitle(title)
      setIsEditingTitle(true)
      window.requestAnimationFrame(function () {
        titleInputRef.current?.focus()
        titleInputRef.current?.select()
      })
    },
    [titleEditRequest, activePath, title]
  )

  function beginTitleEdit() {
    if (!activePath || isEditingTitle) return
    setDraftTitle(title)
    setIsEditingTitle(true)
    window.requestAnimationFrame(function () {
      titleInputRef.current?.focus()
      titleInputRef.current?.select()
    })
  }

  async function commitTitleEdit() {
    if (!isEditingTitle) return
    const next = draftTitle.trim()
    setIsEditingTitle(false)
    if (!next || next === title) {
      setDraftTitle(title)
      return
    }
    try {
      const ok = await renameActiveDocumentTitle(next)
      if (!ok) setDraftTitle(title)
    } catch (error) {
      console.error('[knowledge] rename note failed', error)
      toast.error(t('RENAME'))
      setDraftTitle(title)
    }
  }

  function cancelTitleEdit() {
    skipBlurRef.current = true
    setIsEditingTitle(false)
    setDraftTitle(title)
  }

  const saveLabel = isSaving ? '保存中…' : showSaved ? '已保存' : null

  return (
    <TooltipProvider delay={200}>
      <header className="border-border/60 bg-background/80 flex shrink-0 items-center gap-4 border-b px-6 py-2.5 backdrop-blur-md">
        <div className="min-w-0 flex-1">
          {isEditingTitle ? (
            <input
              ref={titleInputRef}
              value={draftTitle}
              aria-label="笔记标题"
              className="text-foreground placeholder:text-muted-foreground/60 w-full truncate bg-transparent text-[20px] leading-7 font-semibold tracking-tight outline-none"
              onChange={function (event) {
                setDraftTitle(event.target.value)
              }}
              onBlur={function () {
                if (skipBlurRef.current) {
                  skipBlurRef.current = false
                  return
                }
                void commitTitleEdit()
              }}
              onKeyDown={function (event) {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void commitTitleEdit()
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  cancelTitleEdit()
                }
              }}
            />
          ) : (
            <button
              type="button"
              className="text-foreground hover:bg-muted/40 -mx-1 block w-full truncate rounded px-1 text-left text-[20px] leading-7 font-semibold tracking-tight transition-colors"
              title="点击修改标题"
              onClick={beginTitleEdit}>
              {title}
            </button>
          )}
          <p className="text-muted-foreground truncate text-xs">
            {relPath ? `${relPath} · ` : ''}
            {stats.chars} 字
            {saveLabel ? ` · ${saveLabel}` : ''}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  className="text-muted-foreground hover:text-foreground h-8 gap-1 px-2.5 text-[12px] font-medium"
                  title="视图模式"
                />
              }>
              {currentMode?.label ?? t('MODE_LIVE')}
              <Icon
                icon="lucide:chevron-down"
                className="size-3.5 opacity-60"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="min-w-36">
              <DropdownMenuGroup>
                <DropdownMenuLabel>视图模式</DropdownMenuLabel>
                {MODES.map(function (item) {
                  return (
                    <ModeButton
                      key={item.mode}
                      mode={item.mode}
                      current={viewMode}
                      label={item.label}
                      onPick={toSetViewMode}
                    />
                  )
                })}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant={isOutlineOpen ? 'secondary' : 'ghost'}
                  size="icon"
                  className="size-8 rounded-lg"
                  aria-label="大纲与链接"
                  aria-pressed={isOutlineOpen}
                  onClick={function () {
                    toToggleAside('outline')
                  }}
                />
              }>
              <Icon
                icon="lucide:panel-right"
                className="size-4"
              />
            </TooltipTrigger>
            <TooltipContent>大纲 / 链接</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 rounded-lg"
                  aria-label={t('FIND')}
                  onClick={props.onToggleFind}
                />
              }>
              <Icon
                icon="lucide:text-search"
                className="size-4"
              />
            </TooltipTrigger>
            <TooltipContent>{t('FIND')}</TooltipContent>
          </Tooltip>
        </div>
      </header>
    </TooltipProvider>
  )
}

export { DocumentHeader }
