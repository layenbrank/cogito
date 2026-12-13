/**
 * composer 的 `@` / `/` / `::` 触发器配置 + 候选列表。
 *
 * 触发器能力全部由 `@cogito/design` 的 `ComposerTrigger` 定义，这里只做三件事：
 * 1. `resolve`：把「浏览器标签页 + 工作区文件」「工作区技能」「提示词库」翻译成候选项；
 * 2. `onSelect`：选中后插 chip / 挂附件 / 删 token —— 行为完全自定义；
 * 3. `ComposerTriggerList`：候选项的视觉。
 *
 * 工作区是多根的（frontend / backend / docs…），`@` 不再只搜「当前文件夹」：
 * - 搜的是**整个工作区**，行尾标出所属文件夹；
 * - `@api` / `@api/src` 命中工作区文件夹时收窄到那个文件夹；
 * - 文件夹本身也是候选项，可以整体引用一个项目目录。
 *
 * 引用路径（chip 的 id、附件名）走 `toAgentPath`：会话 cwd 只等于主文件夹，
 * 所以主文件夹内给相对路径，其他文件夹给绝对路径。
 *
 * 浏览器 chip：展示页标题（`:browser[标题]{name=browser-<uuid>}`），
 * `name/id` 才是 cogito_browser_* 的 tab 参数。
 */
import {
  useComposerTrigger,
  type ComposerTrigger,
  type ComposerTriggerApi,
  type ComposerTriggerItem,
  type ComposerTriggerListProps
} from '@cogito/design/assistant/composer-trigger'
import { PromptLibrary, type PromptLibraryItem } from '@cogito/design/assistant/prompt-library'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@cogito/design/components/tooltip'
import { OVERLAY_ELEVATION } from '@cogito/design/lib/surface'
import { Icon } from '@iconify/react/offline'
import { useEffect, useMemo, useRef } from 'react'

import { useActiveWorkspace } from '@/features/agent/workspace/active.ts'
import { usePrompts } from '@/features/prompts'
import {
  findOwningRoot,
  splitFolderScope,
  toAgentPath,
  toBaseName
} from '@/features/agent/workspace/paths.ts'
import { findBrowserHost, formatTabTitle } from '@/features/browser/address'
import { useBrowserStore } from '@/features/browser/store'
import {
  buildFolderLabels,
  completePathSegment,
  findFolderLabel
} from '@/features/agent/present/workspace-relative-path'
import { WorkspaceFiles } from '@/apis/workspace-files'
import { WorkspaceSkills } from '@/apis/workspace-skills'

import { findFileIcon, findFolderIcon } from '@/views/workspace/overlay/file-icon.ts'
import { cn } from 'cn'

import styles from './composer-triggers.module.scss'
import { openAsidePrompts } from './open-aside-prompts'

const SEARCH_LIMIT = 40

/** 对齐 Rust `normalize_search_query`：`@/apps/...` → `apps/...` */
function normalizeSearchQuery(query: string) {
  let next = query.trim().replace(/\\/g, '/')
  while (next.startsWith('./')) next = next.slice(2)
  next = next.replace(/^\/+/, '').replace(/\/+$/, '')
  return next
}

type MentionData =
  | {
      readonly kind: 'browser'
      /** webview label（`browser-<uuid>`），作为 chip name / 工具 tab 参数 */
      readonly label: string
      readonly url: string
      /** 展示用标题（可消歧） */
      readonly title: string
    }
  | {
      readonly kind: 'file'
      readonly label: string
      readonly isDirectory: boolean
      /** 插入输入框的引用路径：主文件夹内相对，其他文件夹绝对 */
      readonly mentionPath: string
      /** 面板里显示的短路径（多根时带文件夹名），也是 chip 的展示文案 */
      readonly displayPath: string
      /** Tab 补全用的可输入路径：与搜索口径一致，永远是相对路径 */
      readonly completePath: string
    }

/**
 * 仅滚动列表口，避免 scrollIntoView 带动外层；按 scroll-padding 留边距。
 * 对齐模型选择器 `scrollActiveRowIntoView`。
 */
function scrollActiveRowIntoView(list: HTMLElement | null) {
  if (!list) return
  const row = list.querySelector('[data-highlighted="true"]')
  if (!(row instanceof HTMLElement)) return

  const style = getComputedStyle(list)
  const padTop = Number.parseFloat(style.scrollPaddingTop) || 0
  const padBottom = Number.parseFloat(style.scrollPaddingBottom) || 0
  const listRect = list.getBoundingClientRect()
  const rowRect = row.getBoundingClientRect()

  if (rowRect.top < listRect.top + padTop) {
    const nextTop = list.scrollTop + (rowRect.top - listRect.top) - padTop
    list.scrollTo({ top: Math.max(0, nextTop), behavior: 'auto' })
    return
  }
  if (rowRect.bottom > listRect.bottom - padBottom) {
    const nextTop = list.scrollTop + (rowRect.bottom - listRect.bottom) + padBottom
    list.scrollTo({ top: nextTop, behavior: 'auto' })
  }
}

/**
 * 找出当前的滚动列表：提示词库的滚动口在 `PromptLibrary` 内部（按 slot 取），
 * 其它触发器的列表由本组件直接持有。
 */
function findScrollList(
  triggerID: string,
  promptRoot: HTMLElement | null,
  listRoot: HTMLElement | null
): HTMLElement | null {
  if (triggerID !== 'prompt') return listRoot
  return promptRoot?.querySelector<HTMLElement>('[data-slot="prompt-library-list"]') ?? null
}

interface SkillData {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly relative: string
}

function findMentionData(item: ComposerTriggerItem): MentionData | null {
  const data = item.data
  if (typeof data !== 'object' || data === null) return null
  const candidate = data as MentionData
  if (candidate.kind === 'browser') return candidate
  if (candidate.kind === 'file' && typeof candidate.mentionPath === 'string') {
    return {
      kind: 'file',
      label: candidate.label,
      isDirectory: candidate.isDirectory === true,
      mentionPath: candidate.mentionPath,
      displayPath: candidate.displayPath || candidate.mentionPath,
      completePath: candidate.completePath || ''
    }
  }
  return null
}

interface PromptData {
  readonly kind: 'prompt'
  /** 模板正文；选中后整段文本插进输入框 */
  readonly body: string
}

function findSkillData(item: ComposerTriggerItem): SkillData | null {
  const data = item.data
  if (typeof data !== 'object' || data === null) return null
  const candidate = data as SkillData
  return typeof candidate.relative === 'string' ? candidate : null
}

/** 候选项右端的一句话摘要：取正文首行，太长就截断 */
function promptSummary(body: string): string {
  const line = body.split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line.length > 60 ? line.slice(0, 60) + '…' : line
}

function findPromptData(item: ComposerTriggerItem): PromptData | null {
  const data = item.data
  if (typeof data !== 'object' || data === null) return null
  const candidate = data as PromptData
  return candidate.kind === 'prompt' && typeof candidate.body === 'string' ? candidate : null
}

/** 同名标题消歧：`标题` / `标题 (2)` */
function disambiguateTitles(titles: readonly string[]): string[] {
  const counts = new Map<string, number>()
  const seen = new Map<string, number>()
  for (const title of titles) {
    counts.set(title, (counts.get(title) ?? 0) + 1)
  }
  return titles.map(function (title) {
    if ((counts.get(title) ?? 0) <= 1) return title
    const index = (seen.get(title) ?? 0) + 1
    seen.set(title, index)
    return index === 1 ? title : `${title} (${index})`
  })
}

/** 文件 / 文件夹 chip：显示短路径，引用路径（线格式）用 `mentionPath` */
function insertFileChip(data: Extract<MentionData, { kind: 'file' }>, api: ComposerTriggerApi) {
  api.insertChip({ type: 'file', label: data.displayPath, id: data.mentionPath })
}

/**
 * 触发器配置。
 *
 * 三个触发器的选中动作都只改文本（插 chip / 插模板），不碰附件行 —— 附件行只放
 * `Ctrl+V` 粘贴的文件和图片。
 */
function useComposerTriggers(): readonly ComposerTrigger[] {
  const { rootPath, primaryRootPath, folderPaths } = useActiveWorkspace()
  // 库里增删一条要立刻反映到 `::` 的候选里，所以直接作为 useMemo 依赖
  const prompts = usePrompts()

  return useMemo(
    function () {
      const isMultiRoot = folderPaths.length > 1
      /** 当前文件夹优先：第一批结果应当属于正在看的那个项目 */
      const orderedRoots = rootPath
        ? [
            rootPath,
            ...folderPaths.filter(function (path) {
              return path !== rootPath
            })
          ]
        : folderPaths

      /** 多根时行尾带文件夹名；同名的两个 api 靠上一级目录区分，和右栏 chips 一致 */
      const folderLabels = buildFolderLabels(orderedRoots)

      /**
       * 一条文件/文件夹候选。
       * `absolute` 用来算引用路径；`relative` 只是展示（多根时带上文件夹名）。
       */
      function buildPathItem(input: {
        root: string
        name: string
        relative: string
        absolute: string
        isDirectory: boolean
      }): ComposerTriggerItem {
        const folderName = findFolderLabel(folderLabels, input.root)
        const displayPath = isMultiRoot ? `${folderName}/${input.relative}` : input.relative
        // 补全走「文件夹名/相对路径」：与搜索口径一致，绝对路径打进去搜不到
        const completePath = isMultiRoot
          ? `${toBaseName(input.root)}/${input.relative}`
          : input.relative
        return {
          id: `${input.isDirectory ? 'folder' : 'file'}:${input.absolute}`,
          label: input.name,
          description: displayPath,
          data: {
            kind: 'file',
            label: input.name,
            isDirectory: input.isDirectory,
            mentionPath: toAgentPath(input.absolute, primaryRootPath),
            displayPath,
            completePath
          } satisfies MentionData
        }
      }

      /** 工作区文件夹本身：整体引用一个项目目录 */
      function buildRootItem(root: string): ComposerTriggerItem {
        const name = toBaseName(root)
        return {
          id: `workspace-root:${root}`,
          label: name,
          // 完整路径：两个同名项目并排时，这是唯一能分辨的信息
          description: root,
          data: {
            kind: 'file',
            label: name,
            isDirectory: true,
            mentionPath: toAgentPath(root, primaryRootPath),
            displayPath: name,
            completePath: name
          } satisfies MentionData
        }
      }

      const mention: ComposerTrigger = {
        id: 'mention',
        token: '@',
        resolve: async function ({ query, signal }) {
          const raw = normalizeSearchQuery(query)
          const needle = raw.toLowerCase()
          const browserTabs = useBrowserStore.getState().tabs
          const browserTitles = disambiguateTitles(
            browserTabs.map(function (tab) {
              return formatTabTitle(tab.url, tab.title)
            })
          )
          const browserItems: ComposerTriggerItem[] = browserTabs
            .map(function (tab, index) {
              return {
                tab,
                displayTitle: browserTitles[index] ?? formatTabTitle(tab.url, tab.title)
              }
            })
            .filter(function (entry) {
              if (needle.length === 0) return true
              const host = findBrowserHost(entry.tab.url).toLowerCase()
              return (
                entry.tab.label.toLowerCase().includes(needle) ||
                host.includes(needle) ||
                entry.displayTitle.toLowerCase().includes(needle)
              )
            })
            .map(function (entry) {
              return {
                id: `browser:${entry.tab.label}`,
                label: entry.displayTitle,
                description: `${findBrowserHost(entry.tab.url)} · 浏览器标签页`,
                data: {
                  kind: 'browser',
                  label: entry.tab.label,
                  url: entry.tab.url,
                  title: entry.displayTitle
                } satisfies MentionData
              }
            })

          if (orderedRoots.length === 0) return browserItems

          // `@api/src` 这种写法直接收窄到 api 文件夹
          const scope = splitFolderScope(orderedRoots, raw)
          const roots = scope ? [scope.root] : orderedRoots
          const pathQuery = scope ? scope.query : raw
          const head = (raw.split('/')[0] ?? '').toLowerCase()

          const pathItems: ComposerTriggerItem[] = []

          // 文件夹候选：多根工作区里 `@` 一下先看到有哪些项目；
          // 收窄之后（rest 为空）也把它排在第一位，方便整体引用
          if (!scope || pathQuery.length === 0) {
            const candidates = orderedRoots.filter(function (path) {
              const name = toBaseName(path).toLowerCase()
              if (head.length === 0) return isMultiRoot
              return name.includes(head)
            })
            for (const path of candidates) pathItems.push(buildRootItem(path))
          }

          try {
            if (pathQuery.length === 0) {
              const lists = await Promise.all(
                roots.map(function (path) {
                  return WorkspaceFiles.GET_WORKSPACE_DIR(path).catch(function (cause: unknown) {
                    console.warn('[composer-triggers] 列目录失败:', path, cause)
                    return []
                  })
                })
              )
              if (signal.aborted) return []
              /** 名额平摊到每个文件夹：否则第一个项目占满上限，后面的项目永远看不到 */
              const perRoot = Math.max(1, Math.ceil(SEARCH_LIMIT / roots.length))
              lists.forEach(function (rows, index) {
                const root = roots[index]
                for (const row of rows.slice(0, perRoot)) {
                  pathItems.push(
                    buildPathItem({
                      root,
                      name: row.name,
                      relative: row.relative,
                      absolute: row.path,
                      isDirectory: row.kind === 'dir'
                    })
                  )
                }
              })
            } else {
              // Rust 侧按 root 缓存文件列表并产出 dir 命中；这里只做归属映射
              const result = await WorkspaceFiles.GET_WORKSPACE_FILES_SEARCH(roots, pathQuery, SEARCH_LIMIT)
              if (signal.aborted) return []
              for (const row of result.hits) {
                const owner = findOwningRoot(row.path, orderedRoots) ?? roots[0]
                pathItems.push(
                  buildPathItem({
                    root: owner,
                    name: row.name,
                    relative: row.relative,
                    absolute: row.path,
                    isDirectory: row.kind === 'dir'
                  })
                )
              }
            }
          } catch (error) {
            console.warn('[composer-triggers] 搜索文件失败:', error)
            return [...browserItems, ...pathItems]
          }

          if (signal.aborted) return []
          return [...browserItems, ...pathItems.slice(0, SEARCH_LIMIT)]
        },
        onSelect: function (item, api) {
          const mentionData = findMentionData(item)
          if (mentionData === null) return
          if (mentionData.kind === 'browser') {
            // 展示用页面标题；name/id 仍是 webview label（工具 tab 参数）
            api.insertChip({
              type: 'browser',
              label: mentionData.title,
              id: mentionData.label
            })
            return
          }
          // chip 显示短路径（多根时带文件夹名），引用路径仍走 id；悬停 title 给完整路径
          insertFileChip(mentionData, api)
        },
        /**
         * Tab：补全路径而不是直接确认 —— 补完面板不关，可以接着往里打；
         * 已经是完整路径时再按一次 Tab 才落 chip（与 Enter 语义一致）。
         */
        onComplete: function (item, api) {
          const mentionData = findMentionData(item)
          if (mentionData === null) return
          if (mentionData.kind === 'browser') {
            // 标签页没有路径层级，Tab 直接确认
            api.insertChip({
              type: 'browser',
              label: mentionData.title,
              id: mentionData.label
            })
            return
          }
          const next = completePathSegment(
            mentionData.completePath,
            api.query,
            mentionData.isDirectory
          )
          if (next === null) {
            insertFileChip(mentionData, api)
            return
          }
          api.complete(`@${next}`)
        }
      }

      const skill: ComposerTrigger = {
        id: 'skill',
        token: '/',
        resolve: async function ({ query, signal }) {
          if (rootPath) {
            try {
              const rows = await WorkspaceSkills.GET_WORKSPACE_SKILLS(folderPaths)
              if (signal.aborted) return []
              const needle = query.trim().toLowerCase()
              return rows
                .filter(function (row) {
                  if (needle.length === 0) return true
                  return (
                    row.name.toLowerCase().includes(needle) ||
                    row.id.toLowerCase().includes(needle) ||
                    row.relative.toLowerCase().includes(needle)
                  )
                })
                .map(function (row) {
                  return {
                    id: row.id,
                    label: row.name,
                    description: row.description || undefined,
                    data: row satisfies SkillData
                  }
                })
            } catch (error) {
              console.warn('[composer-triggers] 读取技能失败:', error)
              return []
            }
          }
          return []
        },
        onSelect: function (item, api) {
          const skillData = findSkillData(item)
          if (skillData === null) return
          // 技能也只进文本流：`@skill:<名称>`，不再往附件行里塞一份
          api.insertChip({ type: 'skill', label: skillData.name, id: `skill:${skillData.name}` })
        }
      }

      /**
       * 提示词库：`::`（避开 `@` 文件与 `/` 技能）。
       *
       * 过滤看标题 + 正文；选中后把整段模板以纯文本插入，`{name}` 保持原样 ——
       * 变量芯片只是给人看的，插进输入框后它就是一个待填的占位文本。
       */
      const prompt: ComposerTrigger = {
        id: 'prompt',
        token: '::',
        resolve: function ({ query, signal }) {
          if (signal.aborted) return Promise.resolve([])
          const needle = query.trim().toLowerCase()
          const matches: ComposerTriggerItem[] = []
          for (const item of prompts) {
            if (
              needle.length > 0 &&
              !item.title.toLowerCase().includes(needle) &&
              !item.body.toLowerCase().includes(needle)
            ) {
              continue
            }
            matches.push({
              id: item.id,
              label: item.title,
              description: promptSummary(item.body),
              data: { kind: 'prompt', body: item.body } satisfies PromptData
            })
          }
          return Promise.resolve(matches)
        },
        onSelect: function (item, api) {
          const promptData = findPromptData(item)
          if (promptData === null) return
          api.insertText(promptData.body)
        }
      }

      return [mention, skill, prompt]
    },
    [rootPath, primaryRootPath, folderPaths, prompts]
  )
}

function ComposerTriggerList(props: ComposerTriggerListProps) {
  const trigger = useComposerTrigger()
  const listRef = useRef<HTMLDivElement>(null)
  /** 提示词库的滚动口在 `PromptLibrary` 内部，这里只能从外壳里按 slot 取 */
  const promptRef = useRef<HTMLDivElement>(null)
  const activeIndex = trigger?.activeIndex ?? 0
  const itemCount = trigger?.items.length ?? 0
  const match = trigger?.match ?? null

  useEffect(
    function () {
      if (match === null || itemCount === 0) return
      scrollActiveRowIntoView(
        findScrollList(match.trigger.id, promptRef.current, listRef.current)
      )
    },
    [activeIndex, itemCount, match]
  )

  if (!trigger || match === null) return null

  const { items, isLoading } = trigger
  const isMention = match.trigger.id === 'mention'
  const isPrompt = match.trigger.id === 'prompt'
  const emptyText = isPrompt
    ? '没有匹配的提示词'
    : isMention
      ? '没有匹配的文件、文件夹或标签页'
      : '当前工作区暂无技能'

  // 提示词库走元素页那张「搜索 + 列表 + 预览」面板：标签 + 变量数 + 正文预览都在
  // `PromptLibrary` 里，这里只把触发器的 hover / pick 接过去。
  if (isPrompt) {
    return (
      <div
        ref={promptRef}
        data-trigger="prompt"
        data-webview="false"
        className={cn(
          styles.surface,
          'bg-popover absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-lg',
          OVERLAY_ELEVATION,
          props.className
        )}
        onMouseDown={function (event) {
          event.preventDefault()
        }}>
        {isLoading ? (
          <p className="text-muted-foreground flex items-center gap-1.5 px-3 py-2.5 text-xs">
            <Icon
              icon="lucide:loader-circle"
              className="size-3.5 animate-spin"
            />
            读取中…
          </p>
        ) : (
          <div className="p-2">
            <PromptLibrary
              items={items.map(function (item): PromptLibraryItem {
                return { id: item.id, title: item.label, body: findPromptData(item)?.body ?? '' }
              })}
              activeID={items[activeIndex]?.id ?? null}
              onHover={function (id) {
                const index = items.findIndex(function (item) {
                  return item.id === id
                })
                if (index >= 0) trigger.hover(index)
              }}
              onPick={function (id) {
                const index = items.findIndex(function (item) {
                  return item.id === id
                })
                if (index >= 0) trigger.pick(index)
              }}
              emptyText={emptyText}
              className="border-0 bg-transparent p-0 shadow-none dark:bg-transparent"
              footer={
                <div className="flex items-center justify-between gap-2">
                  <span>Enter 插入 · 变量保持 {'{name}'} 形态</span>
                  <button
                    type="button"
                    className="text-foreground/70 hover:text-foreground rounded px-1 py-0.5 font-medium transition-colors"
                    title="在右栏「提示词」里新建、编辑模板"
                    onMouseDown={function (event) {
                      event.preventDefault()
                    }}
                    onClick={function () {
                      // 编辑器还留着 `::`：面板先收起来，别和右栏抢视线
                      trigger.close()
                      openAsidePrompts()
                    }}>
                    管理
                  </button>
                </div>
              }
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      data-trigger={match.trigger.id}
      data-webview="false"
      className={cn(
        styles.surface,
        'bg-popover absolute inset-x-0 bottom-full z-20 mb-2 max-h-[min(45vh,22rem)] overflow-hidden rounded-lg',
        OVERLAY_ELEVATION,
        props.className
      )}
      onMouseDown={function (event) {
        // 整块面板都别抢走编辑器焦点（含滚动条），否则会触发 blur 关掉自己
        event.preventDefault()
      }}>
      {isLoading ? (
        <p className="text-muted-foreground flex items-center gap-1.5 px-3 py-2.5 text-xs">
          <Icon
            icon="lucide:loader-circle"
            className="size-3.5 animate-spin"
          />
          读取中…
        </p>
      ) : null}
      {!isLoading && items.length === 0 ? (
        <p className="text-muted-foreground px-3 py-2.5 text-xs">{emptyText}</p>
      ) : null}
      {!isLoading && items.length > 0 ? (
        <TooltipProvider delay={360}>
          <div
            ref={listRef}
            id={`${match.trigger.id}-candidates`}
            role="listbox"
            aria-label={isMention ? '候选项' : '指令'}
            className={styles.list}>
            {items.map(function (item, index) {
              const mentionData = findMentionData(item)
              const isBrowser = mentionData?.kind === 'browser'
              const isDirectory = mentionData?.kind === 'file' && mentionData.isDirectory
              const pathIcon = !isMention
                ? null
                : isBrowser
                  ? null
                  : isDirectory
                    ? findFolderIcon(item.label, false)
                    : findFileIcon(item.label)
              const icon = isBrowser ? 'lucide:globe' : pathIcon ? pathIcon.icon : 'lucide:sparkles'
              const iconClass = isBrowser
                ? 'text-teal-600 dark:text-teal-400'
                : pathIcon
                  ? pathIcon.className
                  : 'text-amber-600 dark:text-amber-400'
              const tipPath =
                mentionData?.kind === 'file'
                  ? mentionData.mentionPath
                  : (item.description ?? item.label)
              return (
                <Tooltip key={item.id}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        id={`${match.trigger.id}-candidate-${index}`}
                        role="option"
                        aria-selected={index === activeIndex}
                        data-highlighted={index === activeIndex ? 'true' : undefined}
                        className="data-highlighted:bg-muted hover:bg-muted flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-xs outline-none"
                        onMouseEnter={function () {
                          trigger.hover(index)
                        }}
                        onMouseDown={function (event) {
                          event.preventDefault()
                          trigger.pick(index)
                        }}
                      />
                    }>
                    <Icon
                      icon={icon}
                      className={cn('size-3.5 shrink-0', iconClass)}
                    />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {item.description ? (
                      <span className="text-muted-foreground max-w-[45%] truncate text-xs @max-[560px]:hidden @max-[680px]:max-w-[38%]">
                        {item.description}
                      </span>
                    ) : null}
                  </TooltipTrigger>
                  <TooltipContent
                    side="top"
                    sideOffset={6}
                    className="max-w-72 flex-col items-start gap-0.5 rounded-lg px-3 py-2 text-[12px] leading-snug">
                    <p className="text-[13px] font-medium break-all">{item.label}</p>
                    {tipPath && tipPath !== item.label ? (
                      <p className="text-background/75 break-all">{tipPath}</p>
                    ) : null}
                  </TooltipContent>
                </Tooltip>
              )
            })}
          </div>
        </TooltipProvider>
      ) : null}
      {!isLoading && items.length > 0 && isMention ? (
        <p className="text-muted-foreground border-border/60 border-t px-3 py-1.5 text-xs">
          Tab 补全路径 · Enter 选为引用 · ↑↓ 切换
        </p>
      ) : null}
    </div>
  )
}

export { ComposerTriggerList, useComposerTriggers }
