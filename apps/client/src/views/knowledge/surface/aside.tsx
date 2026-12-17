/**
 * 空间右侧栏：大纲 | AI | 深度研究（同一 Splitter 列内 tabs）。
 * 非活动面板用 inert + 切走前 blur，避免 aria-hidden 盖住仍聚焦的 Composer。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@cogito/design/components/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cogito/design/components/select'
import { Switch } from '@cogito/design/components/switch'
import { clsx } from 'clsx'
import { useEffect, useRef, useState, memo } from 'react'
import { AgentDock, useDockStore } from '@/features/agent/dock'
import { useKnowledgeStore } from '@/stores/knowledge'
import { t } from '@/views/knowledge/locale.ts'
import {
  RETRIEVAL_MODE_OPTIONS,
  readKnowledgeRagEnabled,
  readRetrievalMode,
  writeKnowledgeRagEnabled,
  writeRetrievalMode,
  type RetrievalMode
} from '@/views/knowledge/lib/retrieval-mode.ts'
import { ResearchPanel } from '@/views/knowledge/surface/research.tsx'
import { useSurfaceStore, type AsideTab } from '@/views/knowledge/surface/store.ts'
import { jumpEditorPos } from '@/views/knowledge/workspace/editor-context.ts'
import Outline from '@/views/knowledge/workspace/overlay/outline.tsx'
import { PageLinks } from '@/views/knowledge/workspace/overlay/page-links.tsx'

const ASIDE_TABS: readonly { key: AsideTab; label: string; icon: string }[] = [
  { key: 'outline', label: t('OUTLINE'), icon: 'lucide:list-tree' },
  { key: 'links', label: '链接', icon: 'lucide:link-2' },
  { key: 'assistant', label: 'AI', icon: 'lucide:sparkles' },
  { key: 'research', label: '研究', icon: 'lucide:microscope' }
]

function blurFocusedInside(host: HTMLElement | null) {
  const active = document.activeElement
  if (!(active instanceof HTMLElement)) return
  if (!host?.contains(active)) return
  active.blur()
}

const KnowledgeAside = memo(function KnowledgeAside() {
  const isOpen = useKnowledgeStore(function (state) {
    return state.isOutlineOpen
  })
  const isFocusMode = useKnowledgeStore(function (state) {
    return state.isFocusMode
  })
  const asideTab = useSurfaceStore(function (state) {
    return state.asideTab
  })
  const toSetAsideTab = useSurfaceStore(function (state) {
    return state.toSetAsideTab
  })
  const toCloseAside = useSurfaceStore(function (state) {
    return state.toCloseAside
  })
  const toOpenAside = useSurfaceStore(function (state) {
    return state.toOpenAside
  })
  const isDockOpen = useDockStore(function (state) {
    return state.isOpen
  })
  const [retrievalMode, setRetrievalMode] = useState<RetrievalMode>(function () {
    return readRetrievalMode()
  })
  const [ragEnabled, setRagEnabled] = useState(function () {
    return readKnowledgeRagEnabled()
  })

  const rootRef = useRef<HTMLElement | null>(null)
  const outlineRef = useRef<HTMLDivElement | null>(null)
  const linksRef = useRef<HTMLDivElement | null>(null)
  const assistantRef = useRef<HTMLDivElement | null>(null)
  const researchRef = useRef<HTMLDivElement | null>(null)

  const prevDockOpen = useRef(isDockOpen)
  useEffect(
    function () {
      const wasOpen = prevDockOpen.current
      prevDockOpen.current = isDockOpen
      // Dock 打开 → 右栏切到 AI；关闭时不覆盖用户当前页签
      if (isDockOpen && !wasOpen) {
        toOpenAside('assistant')
      }
    },
    [isDockOpen, toOpenAside]
  )

  useEffect(
    function () {
      if (asideTab !== 'outline') blurFocusedInside(outlineRef.current)
      if (asideTab !== 'links') blurFocusedInside(linksRef.current)
      if (asideTab !== 'assistant') blurFocusedInside(assistantRef.current)
      if (asideTab !== 'research') blurFocusedInside(researchRef.current)
    },
    [asideTab]
  )

  useEffect(
    function () {
      if (!isOpen) blurFocusedInside(rootRef.current)
    },
    [isOpen]
  )

  if (isFocusMode) return null

  function selectTab(next: AsideTab) {
    if (asideTab === 'assistant' && next !== 'assistant') {
      blurFocusedInside(assistantRef.current)
    }
    if (asideTab === 'outline' && next !== 'outline') {
      blurFocusedInside(outlineRef.current)
    }
    if (asideTab === 'links' && next !== 'links') {
      blurFocusedInside(linksRef.current)
    }
    if (asideTab === 'research' && next !== 'research') {
      blurFocusedInside(researchRef.current)
    }
    toSetAsideTab(next)
  }

  function closeAside() {
    blurFocusedInside(rootRef.current)
    toCloseAside()
  }

  return (
    <aside
      ref={rootRef}
      aria-hidden={!isOpen}
      inert={!isOpen ? true : undefined}
      className="bg-background flex h-full min-h-0 w-full flex-col">
      <div className="border-border flex items-center gap-1 border-b px-2 py-1.5">
        <div
          role="tablist"
          aria-label="右栏视图"
          className="bg-muted/55 flex min-w-0 flex-1 items-center gap-0.5 rounded-lg p-0.5">
          {ASIDE_TABS.map(function (item) {
            const isActive = item.key === asideTab
            return (
              <Button
                key={item.key}
                type="button"
                size="sm"
                variant="ghost"
                role="tab"
                aria-selected={isActive}
                className={clsx(
                  'h-9 flex-1 gap-1.5 px-2 text-xs font-medium transition-colors',
                  isActive
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                onClick={function () {
                  selectTab(item.key)
                }}>
                <Icon
                  icon={item.icon}
                  className="size-4"
                />
                {item.label}
              </Button>
            )
          })}
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="text-muted-foreground hover:text-foreground h-9 shrink-0 px-2"
          title="收起侧栏"
          onClick={closeAside}>
          <Icon
            icon="lucide:panel-right-close"
            className="size-3.5"
          />
        </Button>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={outlineRef}
          className={clsx(
            'absolute inset-0 flex min-h-0 flex-col',
            asideTab === 'outline' ? 'z-10' : 'pointer-events-none z-0 opacity-0'
          )}
          aria-hidden={asideTab !== 'outline'}
          inert={asideTab !== 'outline' ? true : undefined}>
          {/* 非激活页签不挂载：PageLinks 会全库读盘，藏着也跑是纯浪费 */}
          {asideTab === 'outline' ? <Outline onJump={jumpEditorPos} /> : null}
        </div>
        <div
          ref={linksRef}
          className={clsx(
            'absolute inset-0 flex min-h-0 flex-col',
            asideTab === 'links' ? 'z-10' : 'pointer-events-none z-0 opacity-0'
          )}
          aria-hidden={asideTab !== 'links'}
          inert={asideTab !== 'links' ? true : undefined}>
          {asideTab === 'links' ? <PageLinks /> : null}
        </div>
        <div
          ref={assistantRef}
          className={clsx(
            'absolute inset-0 flex min-h-0 flex-col',
            asideTab === 'assistant' ? 'z-10' : 'pointer-events-none z-0 opacity-0'
          )}
          aria-hidden={asideTab !== 'assistant'}
          inert={asideTab !== 'assistant' ? true : undefined}>
          <div className="border-border/60 flex shrink-0 items-center gap-2 border-b px-2 py-1.5">
            <span className="text-xs font-medium">AI 助手</span>
            <Popover>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="text-muted-foreground hover:text-foreground ml-auto size-7 rounded-md"
                    aria-label="检索设置"
                    title="知识库检索设置"
                  />
                }>
                <Icon
                  icon="lucide:settings-2"
                  className="size-3.5"
                />
              </PopoverTrigger>
              <PopoverContent
                align="end"
                className="w-64 p-3">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-2">
                    <Switch
                      checked={ragEnabled}
                      aria-label="知识库检索"
                      onCheckedChange={function (checked) {
                        setRagEnabled(checked)
                        writeKnowledgeRagEnabled(checked)
                      }}
                    />
                    <span className="text-xs">知识库检索</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">检索模式</span>
                    <Select
                      value={retrievalMode}
                      items={RETRIEVAL_MODE_OPTIONS.map(function (option) {
                        return { value: option.id, label: option.label }
                      })}
                      onValueChange={function (value) {
                        if (!ragEnabled) return
                        if (typeof value !== 'string') return
                        if (
                          value !== 'standard' &&
                          value !== 'smart' &&
                          value !== 'faithful'
                        ) {
                          return
                        }
                        setRetrievalMode(value)
                        writeRetrievalMode(value)
                      }}>
                      <SelectTrigger
                        className="h-7 text-xs"
                        disabled={!ragEnabled}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {RETRIEVAL_MODE_OPTIONS.map(function (option) {
                          return (
                            <SelectItem
                              key={option.id}
                              value={option.id}
                              className="text-xs">
                              {option.label}
                            </SelectItem>
                          )
                        })}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
          <AgentDock
            embedded
            className="w-full border-l-0"
          />
        </div>
        <div
          ref={researchRef}
          className={clsx(
            'absolute inset-0 flex min-h-0 flex-col',
            asideTab === 'research' ? 'z-10' : 'pointer-events-none z-0 opacity-0'
          )}
          aria-hidden={asideTab !== 'research'}
          inert={asideTab !== 'research' ? true : undefined}>
          {asideTab === 'research' ? <ResearchPanel embedded /> : null}
        </div>
      </div>
    </aside>
  )
})

export { KnowledgeAside }
