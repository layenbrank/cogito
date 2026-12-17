/**
 * 空间浏览：右栏「空间」页签使用。
 *
 * 一条文档就是磁盘上的一个 Markdown 文件（`<库根>/<relPath>`）。列表解决「找得到」：
 * 库切换、全文检索、新建 / 重扫 / 删除；点开一篇进入 {@link KnowledgeDocPane} 解决
 * 「看得见、改得动」：预览、编辑正文、再挂成引用交给 agent。
 *
 * 引用走 `attachWorkspaceFile`，与文件树、`@` 同一通道，不另造上下文注入。
 */
import { Icon } from '@iconify/react/offline'
import type { useAui } from '@assistant-ui/react'
import { Button } from '@cogito/design/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { Input } from '@cogito/design/components/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cogito/design/components/select'
import { exists, mkdir } from '@tauri-apps/plugin-fs'
import { clsx } from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'

import { attachWorkspaceFile } from '@/features/agent/attachment.ts'
import { useActiveWorkspace } from '@/features/agent/workspace/active.ts'
import { joinWorkspacePath, toAgentPath } from '@/features/agent/workspace/paths.ts'
import {
  GET_KNOWLEDGE_SPACES,
  GET_KNOWLEDGE_DOCS,
  POST_KNOWLEDGE_RESCAN,
  GET_KNOWLEDGE_SEARCH,
  PUT_KNOWLEDGE_DOC,
  type KnowledgeSpace,
  type KnowledgeDocSummary,
  type KnowledgeHit
} from '@/apis/knowledge'
import { useSpacesStore } from '@/stores/spaces'
import { useKnowledgeStore } from '@/stores/knowledge'
import {
  AsideEmpty,
  AsideHead
} from '@/views/agent/chat/components/aside-section'
import {
  buildNewDocContent,
  buildNewDocRelative
} from '@/views/agent/chat/components/knowledge-doc.ts'
import { KnowledgeDocPane } from '@/views/agent/chat/components/knowledge-doc-pane.tsx'
import { filterByNoteScope, toNoteDisplayPath } from '@/views/knowledge/lib/note-scope.ts'
import { findParentDir, joinPath } from '@/views/knowledge/lib/path.ts'
import {
  WIKI_TEMPLATE_GENERAL,
  WIKI_TEMPLATES
} from '@/views/knowledge/lib/wiki-templates.ts'

type ComposerAui = ReturnType<typeof useAui>

interface KnowledgeBrowserProps {
  aui: ComposerAui
  /** 面板可见时才去读库：popover 关着、页签没选中都不该发 IPC */
  active: boolean
  /** 引用成功后的回调（popover 用它收起面板） */
  onPicked?: () => void
  className?: string
}

/** 当前打开的那篇：检索命中里没有字数 / 时间，所以字段都可选 */
interface OpenDoc {
  spaceId: string
  id: string
  title: string
  relPath: string
  wordCount?: number
  updatedAt?: number
  /** 列表里点「编辑」进来时直接落在编辑态 */
  editing: boolean
}

type CreateMode = 'doc' | 'space' | null

const KnowledgeBrowser = function KnowledgeBrowser(props: KnowledgeBrowserProps) {
  const navigate = useNavigate()
  const { primaryRootPath } = useActiveWorkspace()
  const [spaces, updateSpaces] = useState<KnowledgeSpace[]>([])
  const [spaceID, setSpaceID] = useState<string | null>(null)
  const [docs, updateDocs] = useState<KnowledgeDocSummary[]>([])
  const [query, updateQuery] = useState('')
  const [hits, updateHits] = useState<KnowledgeHit[]>([])
  const [isSearching, updateSearching] = useState(false)
  const [isLoading, updateLoading] = useState(false)
  const [error, updateError] = useState<string | null>(null)
  /** 列表重拉信号：保存 / 删除 / 新建 / 重扫之后自增 */
  const [docsToken, updateDocsToken] = useState(0)

  const [open, updateOpen] = useState<OpenDoc | null>(null)
  const [createMode, updateCreateMode] = useState<CreateMode>(null)
  const [createName, updateCreateName] = useState('')
  const [templateId, updateTemplateId] = useState(WIKI_TEMPLATE_GENERAL)
  const showAllFolders = useKnowledgeStore(function (state) {
    return state.showAllFolders
  })
  const insertKnowledgeSpace = useSpacesStore(function (state) {
    return state.addSpace
  })
  const importExample = useSpacesStore(function (state) {
    return state.importExample
  })

  function syncBasesFromStore() {
    const state = useSpacesStore.getState()
    updateSpaces(state.spaces)
    setSpaceID(state.activeSpaceID)
  }
  const [isCreating, updateCreating] = useState(false)

  // 库列表：面板第一次打开时读一次（切会话 / 重挂载都会重新走这里）
  useEffect(
    function () {
      if (!props.active) return
      let cancelled = false
      async function load() {
        try {
          updateLoading(true)
          updateError(null)
          const rows = await GET_KNOWLEDGE_SPACES()
          if (cancelled) return
          updateSpaces(rows)
          setSpaceID(function (current) {
            if (current && rows.some((row) => row.id === current)) return current
            return rows[0]?.id ?? null
          })
        } catch (cause) {
          if (cancelled) return
          console.warn('[knowledge-browser] 读取空间失败', cause)
          updateSpaces([])
          updateError(cause instanceof Error ? cause.message : '读取空间失败')
        } finally {
          if (!cancelled) updateLoading(false)
        }
      }
      void load()
      return function () {
        cancelled = true
      }
    },
    [props.active]
  )

  // 文档列表：跟着当前库走
  useEffect(
    function () {
      // 库切没了就什么都不读：列表在渲染时按 spaceID 兜空，不在这里 setState
      if (!props.active || !spaceID) return
      const currentBaseID = spaceID
      let cancelled = false
      async function load() {
        try {
          updateLoading(true)
          updateError(null)
          const rows = await GET_KNOWLEDGE_DOCS(currentBaseID)
          if (!cancelled) updateDocs(rows)
        } catch (cause) {
          if (cancelled) return
          console.warn('[knowledge-browser] 读取文档失败', cause)
          updateDocs([])
          updateError(cause instanceof Error ? cause.message : '读取文档列表失败')
        } finally {
          if (!cancelled) updateLoading(false)
        }
      }
      void load()
      return function () {
        cancelled = true
      }
    },
    [props.active, spaceID, docsToken]
  )

  /**
   * 全文检索：输入停 220ms 再打 IPC（本地 FTS，中文 1–2 字也能命中）。
   * 标题过滤交给服务端一起做，列表侧不再各留一套过滤规则。
   */
  useEffect(
    function () {
      const needle = query.trim()
      if (!props.active || !spaceID || !needle) {
        updateHits([])
        updateSearching(false)
        return
      }
      let cancelled = false
      updateSearching(true)
      const timer = window.setTimeout(function () {
        void GET_KNOWLEDGE_SEARCH(needle, spaceID, 20)
          .then(function (rows) {
            if (!cancelled) updateHits(rows)
          })
          .catch(function (cause: unknown) {
            // 检索失败不该挡住列表：清掉命中，回到浏览态
            console.warn('[knowledge-browser] 检索失败', cause)
            if (!cancelled) updateHits([])
          })
          .finally(function () {
            if (!cancelled) updateSearching(false)
          })
      }, 220)
      return function () {
        cancelled = true
        window.clearTimeout(timer)
      }
    },
    [props.active, spaceID, query]
  )

  const baseById = useMemo(
    function () {
      const map = new Map<string, KnowledgeSpace>()
      for (const space of spaces) map.set(space.id, space)
      return map
    },
    [spaces]
  )
  const currentBase = spaceID ? (baseById.get(spaceID) ?? null) : null
  const isSearchMode = query.trim().length > 0
  const visible = spaceID ? filterByNoteScope(docs, showAllFolders) : []
  const visibleHits = filterByNoteScope(hits, showAllFolders)
  const openBase = open ? (baseById.get(open.spaceId) ?? null) : null

  function refreshDocs() {
    updateDocsToken(function (value) {
      return value + 1
    })
  }

  function closeCreate() {
    updateCreateMode(null)
    updateCreateName('')
  }

  /** 新建空间：抬头「⋯」与空态主按钮共用，场景模板回到通用 */
  function openCreateSpace() {
    updateCreateMode('space')
    updateCreateName('')
    updateTemplateId(WIKI_TEMPLATE_GENERAL)
  }

  /** 导入示例空间：成功后就地刷新库列表（不跳设置页） */
  function importSample() {
    void importExample().then(function (ok) {
      if (!ok) return
      syncBasesFromStore()
    })
  }

  /** 在当前空间新建文档：抬头「新建」与空态主按钮共用 */
  function openCreateDoc() {
    updateCreateMode('doc')
    updateCreateName('')
  }

  /**
   * 打开空间整窗；给了空间 + 空间内路径就直达那篇。
   * 先记下目标：编辑器挂载前就能显示标题 / 骨架，随后 bootstrap 按 `?url=` 加载正文。
   */
  function openKnowledgeView(space: KnowledgeSpace | null, relPath?: string) {
    if (!space || !relPath) {
      void navigate('/knowledge')
      return
    }
    const absolute = joinPath(space.rootPath, relPath)
    useKnowledgeStore.getState().toBeginOpen(absolute)
    void navigate(`/knowledge?url=${encodeURIComponent(absolute)}`)
  }

  function attach(target: { relPath: string; title: string }, space: KnowledgeSpace) {
    // 库根可能不在工作区内：`toAgentPath` 对工作区外的路径原样给绝对路径
    const reference = toAgentPath(joinWorkspacePath(space.rootPath, target.relPath), primaryRootPath)
    void attachWorkspaceFile(props.aui, reference)
      .then(function () {
        toast.success(`已引用「${target.title}」`)
        props.onPicked?.()
      })
      .catch(function (cause: unknown) {
        console.warn('[knowledge-browser] 引用文档失败', cause)
        toast.error(cause instanceof Error ? cause.message : '引用失败')
      })
  }

  function attachCurrent() {
    if (!open || !openBase) return
    attach(open, openBase)
  }

  /** 列表行 / 命中行的引用：按文档自己的库拼路径，不假设它属于当前库 */
  function attachDoc(doc: KnowledgeDocSummary) {
    const space = baseById.get(doc.spaceId)
    if (!space) {
      toast.error('这份文档所属的空间已不在列表里')
      return
    }
    attach(doc, space)
  }

  function openDoc(doc: KnowledgeDocSummary, editing = false) {
    updateOpen({
      spaceId: doc.spaceId,
      id: doc.id,
      title: doc.title,
      relPath: doc.relPath,
      wordCount: doc.wordCount,
      updatedAt: doc.updatedAt,
      editing
    })
  }

  function openHit(hit: KnowledgeHit) {
    if (!spaceID) return
    updateOpen({
      spaceId: spaceID,
      id: hit.docId,
      title: hit.title,
      relPath: hit.relPath,
      editing: false
    })
  }

  /** 新建文档：先落盘 + 落库，成功后直接进编辑态（空文件预览没有意义） */
  async function createDoc() {
    const title = createName.trim()
    if (!title || !currentBase) return
    updateCreating(true)
    try {
      const absolute = await findFreeDocPath(currentBase.rootPath, title)
      const outcome = await PUT_KNOWLEDGE_DOC({
        path: absolute,
        content: buildNewDocContent(title),
        force: true
      })
      const doc = outcome.doc
      if (!doc) throw new Error('新文档没有写进空间')
      closeCreate()
      refreshDocs()
      updateOpen({
        spaceId: doc.spaceId,
        id: doc.id,
        title: doc.title,
        relPath: doc.relPath,
        wordCount: doc.wordCount,
        updatedAt: doc.updatedAt,
        editing: true
      })
      toast.success(`已新建「${doc.title}」`)
    } catch (cause) {
      console.warn('[knowledge-browser] 新建文档失败', cause)
      toast.error(cause instanceof Error ? cause.message : '新建文档失败')
    } finally {
      updateCreating(false)
    }
  }

  /** 新建空间：走 store.addSpace（场景模板 + 脚手架单一路径） */
  async function insertBaseFromUi() {
    const name = createName.trim()
    if (!name) return
    updateCreating(true)
    try {
      const ok = await insertKnowledgeSpace(name, templateId)
      if (!ok) {
        toast.error('新建空间失败')
        return
      }
      closeCreate()
      syncBasesFromStore()
      const active = useSpacesStore.getState().spaces.find(function (space) {
        return space.id === useSpacesStore.getState().activeSpaceID
      })
      toast.success(`已新建空间「${active?.name ?? name}」`)
    } catch (cause) {
      console.warn('[knowledge-browser] 新建空间失败', cause)
      toast.error(cause instanceof Error ? cause.message : '新建空间失败')
    } finally {
      updateCreating(false)
    }
  }

  /** 重扫：磁盘上被别处加进来 / 改过的文件重新入库 */
  function rescan() {
    if (!spaceID) return
    void POST_KNOWLEDGE_RESCAN(spaceID)
      .then(function (count) {
        refreshDocs()
        toast.success(`已重新扫描，更新 ${count} 篇`)
      })
      .catch(function (cause: unknown) {
        console.warn('[knowledge-browser] 重扫失败', cause)
        toast.error(cause instanceof Error ? cause.message : '重扫失败')
      })
  }

  function submitCreate() {
    if (isCreating) return
    if (createMode === 'doc') {
      void createDoc()
      return
    }
    if (createMode === 'space') {
      void insertBaseFromUi()
    }
  }

  if (open && openBase) {
    return (
      <div className={clsx('flex min-h-0 flex-1 flex-col', props.className)}>
        <KnowledgeDocPane
          key={`${open.spaceId}:${open.relPath}`}
          space={openBase}
          doc={{ id: open.id, title: open.title, relPath: open.relPath }}
          initialEditing={open.editing}
          wordCount={open.wordCount}
          updatedAt={open.updatedAt}
          onBack={function () {
            updateOpen(null)
          }}
          onAttach={attachCurrent}
          onOpenInKnowledge={function () {
            openKnowledgeView(openBase, open.relPath)
          }}
          onSaved={function (doc) {
            updateOpen(function (current) {
              if (!current) return current
              return { ...current, title: doc.title, relPath: doc.relPath }
            })
            refreshDocs()
          }}
          onDeleted={function () {
            updateOpen(null)
            refreshDocs()
          }}
        />
      </div>
    )
  }

  return (
    <div className={clsx('flex min-h-0 flex-1 flex-col', props.className)}>
      <AsideHead
        title="空间"
        meta={currentBase ? `${visible.length} 篇` : undefined}>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="空间操作"
                title="空间操作"
                className="text-muted-foreground hover:text-foreground shrink-0"
              />
            }>
            <Icon
              icon="lucide:ellipsis"
              className="size-4"
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-44">
            <DropdownMenuItem onClick={openCreateSpace}>
              <Icon
                icon="lucide:library-big"
                className="size-3.5"
              />
              新建空间
            </DropdownMenuItem>
            <DropdownMenuItem onClick={importSample}>
              <Icon
                icon="lucide:package-open"
                className="size-3.5"
              />
              导入示例空间
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!spaceID}
              onClick={rescan}>
              <Icon
                icon="lucide:refresh-cw"
                className="size-3.5"
              />
              重扫当前空间
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!spaceID}
              onClick={function () {
                openKnowledgeView(currentBase)
              }}>
              <Icon
                icon="lucide:external-link"
                className="size-3.5"
              />
              在空间中打开
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          type="button"
          className="shrink-0 gap-1.5 px-3"
          disabled={!spaceID}
          title="在当前空间新建一篇文档"
          onClick={openCreateDoc}>
          <Icon
            icon="lucide:file-plus"
            className="size-4"
          />
          新建
        </Button>
      </AsideHead>

      <div className="border-border/60 flex shrink-0 items-center gap-1.5 border-b px-2 py-1.5">
        <div className="relative flex min-w-0 flex-1 items-center">
          <Icon
            icon="lucide:search"
            className="text-muted-foreground pointer-events-none absolute left-2 size-3.5"
          />
          <Input
            value={query}
            placeholder="全文检索文档"
            aria-label="检索空间文档"
            title="全文检索；1–2 字中文也能命中"
            className="h-8 pl-8 text-xs"
            onChange={function (event) {
              updateQuery(event.target.value)
            }}
          />
          {query ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="清除检索"
              title="清除检索"
              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-0.5 size-6 -translate-y-1/2"
              onClick={function () {
                updateQuery('')
              }}>
              <Icon
                icon="lucide:x"
                className="size-3"
              />
            </Button>
          ) : null}
        </div>
      </div>

      {spaces.length > 1 ? (
        <div className="border-border/60 flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1.5">
          {spaces.map(function (space) {
            const isActive = space.id === spaceID
            return (
              <button
                key={space.id}
                type="button"
                aria-pressed={isActive}
                className={clsx(
                  'h-7 shrink-0 cursor-pointer rounded-full border px-2.5 text-xs transition-colors',
                  isActive
                    ? 'border-primary/25 bg-primary/10 text-primary font-medium'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground border-transparent'
                )}
                onClick={function () {
                  setSpaceID(space.id)
                }}>
                {space.name}
              </button>
            )
          })}
        </div>
      ) : null}

      {createMode ? (
        <div className="border-border/60 shrink-0 border-b p-2">
          <div className="border-border/60 bg-card flex flex-col gap-2 rounded-xl border p-2.5 shadow-xs">
            <p className="text-foreground text-xs font-medium">
              {createMode === 'doc' ? '新建文档' : '新建空间'}
            </p>
            <Input
              autoFocus
              value={createName}
              aria-label={createMode === 'doc' ? '新文档标题' : '新空间名称'}
              placeholder={createMode === 'doc' ? '新文档标题' : '新空间名称'}
              className="h-8 text-xs"
              onChange={function (event) {
                updateCreateName(event.target.value)
              }}
              onKeyDown={function (event) {
                if (event.key === 'Escape') {
                  closeCreate()
                  return
                }
                if (event.key !== 'Enter') return
                submitCreate()
              }}
            />
            {createMode === 'space' ? (
              <Select
                value={templateId}
                items={WIKI_TEMPLATES.map(function (template) {
                  return { value: template.id, label: template.name }
                })}
                onValueChange={function (value) {
                  if (typeof value === 'string') updateTemplateId(value)
                }}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="场景模板" />
                </SelectTrigger>
                <SelectContent>
                  {WIKI_TEMPLATES.map(function (template) {
                    return (
                      <SelectItem
                        key={template.id}
                        value={template.id}
                        className="text-xs">
                        {template.name}
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            ) : null}
            <div className="flex items-center justify-end gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={closeCreate}>
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={!createName.trim() || isCreating}
                onClick={submitCreate}>
                {isCreating ? '创建中…' : createMode === 'doc' ? '创建文档' : '创建空间'}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {spaces.length === 0 && !isLoading && !createMode ? (
        <AsideEmpty
          icon="lucide:library-big"
          title="还没有空间"
          description="空间是硬盘上的 Markdown 文档库：选一个场景模板新建，或先导入示例空间看看结构。">
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5"
            onClick={openCreateSpace}>
            <Icon
              icon="lucide:plus"
              className="size-3.5"
            />
            新建空间
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5"
            onClick={importSample}>
            <Icon
              icon="lucide:package-open"
              className="size-3.5"
            />
            导入示例空间
          </Button>
        </AsideEmpty>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain p-1.5">
          {(isLoading || isSearching) && visible.length === 0 ? (
            <p className="text-muted-foreground flex items-center gap-1.5 p-2.5 text-xs">
              <Icon
                icon="lucide:loader-circle"
                className="size-3.5 animate-spin"
              />
              {isSearching ? '检索中…' : '读取中…'}
            </p>
          ) : null}

          {error && !isLoading ? (
            <p className="text-muted-foreground p-2.5 text-xs leading-relaxed">{error}</p>
          ) : null}

          {isSearchMode ? (
            <>
              {visibleHits.length > 0 ? (
                <p className="text-muted-foreground px-2 py-1 text-xs">命中 {visibleHits.length} 篇</p>
              ) : null}
              {visibleHits.map(function (hit) {
                return (
                  <Button
                    key={hit.docId}
                    type="button"
                    variant="ghost"
                    className="hover:bg-muted/60 h-auto w-full flex-col items-stretch justify-start gap-1 rounded-lg px-2 py-2 text-start whitespace-normal"
                    title={hit.relPath}
                    onClick={function () {
                      openHit(hit)
                    }}>
                    <span className="flex w-full min-w-0 items-center gap-2">
                      <Icon
                        icon="lucide:file-text"
                        className="text-muted-foreground size-3.5 shrink-0"
                      />
                      <span className="text-foreground min-w-0 flex-1 truncate text-[13px] font-medium">
                        {hit.title}
                      </span>
                    </span>
                    <span className="text-muted-foreground w-full truncate text-start text-xs">
                      {hit.snippet || hit.relPath}
                    </span>
                  </Button>
                )
              })}
            </>
          ) : spaces.length === 0 ? null : visible.length === 0 && !isLoading && !error ? (
            <AsideEmpty
              className="py-12"
              icon="lucide:file-text"
              title="这个空间还没有文档"
              description="新建一篇，或把 Markdown 放进空间目录后点「重扫当前空间」。">
              <Button
                type="button"
                size="sm"
                className="h-8 gap-1.5"
                onClick={openCreateDoc}>
                <Icon
                  icon="lucide:file-plus"
                  className="size-3.5"
                />
                新建文档
              </Button>
            </AsideEmpty>
          ) : (
            visible.map(function (doc) {
              return (
                <div
                  key={doc.id}
                  className="group hover:bg-muted/50 flex items-center gap-0.5 rounded-lg px-0.5 transition-colors">
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-auto min-w-0 flex-1 items-start justify-start gap-2 px-1.5 py-2 text-xs font-normal hover:bg-transparent"
                    title={doc.relPath}
                    onClick={function () {
                      openDoc(doc)
                    }}>
                    <Icon
                      icon="lucide:file-text"
                      className="text-muted-foreground mt-0.5 size-4 shrink-0"
                    />
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                      <span className="text-foreground w-full truncate text-start text-[13px] font-medium">
                        {doc.title}
                      </span>
                      <span className="text-muted-foreground w-full truncate text-start text-xs">
                        {toNoteDisplayPath(doc.relPath) || doc.title}
                        {doc.wordCount > 0 ? ` · ${doc.wordCount} 字` : ''}
                      </span>
                    </span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`引用「${doc.title}」`}
                    title="引用到对话"
                    className="text-muted-foreground hover:text-foreground size-7 shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={function () {
                      attachDoc(doc)
                    }}>
                    <Icon
                      icon="lucide:message-square-plus"
                      className="size-3.5"
                    />
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`「${doc.title}」的更多操作`}
                          title="更多操作"
                          className="text-muted-foreground hover:text-foreground size-7 shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                        />
                      }>
                      <Icon
                        icon="lucide:ellipsis"
                        className="size-3.5"
                      />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="end"
                      className="min-w-36">
                      <DropdownMenuItem
                        onClick={function () {
                          openDoc(doc)
                        }}>
                        <Icon
                          icon="lucide:eye"
                          className="size-3.5"
                        />
                        预览
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={function () {
                          openDoc(doc, true)
                        }}>
                        <Icon
                          icon="lucide:pencil"
                          className="size-3.5"
                        />
                        编辑正文
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={function () {
                          const space = baseById.get(doc.spaceId)
                          if (!space) {
                            toast.error('这份文档所属的空间已不在列表里')
                            return
                          }
                          openKnowledgeView(space, doc.relPath)
                        }}>
                        <Icon
                          icon="lucide:external-link"
                          className="size-3.5"
                        />
                        在空间中打开
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )
            })
          )}

          {!isLoading && isSearchMode && visibleHits.length === 0 && !isSearching ? (
            <p className="text-muted-foreground p-2.5 text-xs">没有匹配的文档</p>
          ) : null}
        </div>
      )}

      <div className="border-border/60 flex shrink-0 items-center gap-2 border-t px-3 py-1.5">
        <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
          {currentBase ? `${currentBase.name} · ${visible.length} 篇` : '未选择空间'}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="text-muted-foreground hover:text-foreground shrink-0 gap-1"
          onClick={function () {
            openKnowledgeView(currentBase)
          }}>
          <Icon
            icon="lucide:library"
            className="size-3"
          />
          打开空间
        </Button>
      </div>
    </div>
  )
}

/**
 * 新文档落点：同名文件已存在时顺延 `-2`、`-3`…，绝不覆盖别人已有正文。
 * `exists` 只看文件在不在；父目录由调用方建（见 createDoc）。
 */
async function findFreeDocPath(rootPath: string, title: string): Promise<string> {
  // 库目录被删 / 盘没挂上：不要凭空 mkdir 出一个空库，直接让用户去检查设置
  if (!(await exists(rootPath))) {
    throw new Error('空间目录不存在，请先在空间里检查空间设置')
  }
  for (let index = 1; index < 100; index += 1) {
    const absolute = joinPath(rootPath, buildNewDocRelative(title, index))
    if (await exists(absolute)) continue
    const parent = findParentDir(absolute)
    if (parent) await mkdir(parent, { recursive: true })
    return absolute
  }
  throw new Error('同名文档太多了，换个标题再建')
}

export { KnowledgeBrowser }
export type { KnowledgeBrowserProps }
