import { Icon } from '@iconify/react/offline'
import { Collapsible, CollapsibleTrigger } from '@cogito/design/components/collapsible'
import { Spinner } from '@cogito/design/components/spinner'
import { cn } from 'cn'
import { useEffect, useRef, useState } from 'react'

import { findFolderIcon } from '@/views/workspace/overlay/file-icon.ts'
import { FileTreeItem } from '@/views/workspace/overlay/file-tree-item.tsx'
import type { FileTreeNode } from '@/views/workspace/overlay/file-tree-node.ts'
import { rowPadLeft } from '@/views/workspace/overlay/file-tree-utils.ts'
import { openRowContextMenu } from '@/views/workspace/overlay/open-row-contextmenu.ts'

/** 展开 / 收起的高度过渡时长（chevron 同步用同一个时长） */
const TOGGLE_MS = 200
/** 收起动画结束后再卸载子树，避免提前抽走元素把过渡打断 */
const UNMOUNT_GRACE_MS = 40
/**
 * 过渡曲线：`cubic-bezier(0.45, 0, 0.25, 1)` —— 起步不抢跑。
 * 之前用的 easeOutQuint（0.22,1,0.36,1）在前 16% 的时间就把高度推到 58%，
 * 看着像「瞬间弹开、剩下慢慢挪」，正是「打开时闪一下」的观感；这条曲线
 * 8% / 25% / 50% 时间分别只走 1% / 17% / 73%，读完是匀的。
 */
const TOGGLE_EASE = 'cubic-bezier(0.45,0,0.25,1)'
/**
 * 行数上限：超过就不做高度动画。
 * 展开 `node_modules` 这类目录时一次铺开上千行，逐帧重排会按住主线程；
 * 这类目录保持瞬时切换，动画只给「一眼看得完」的目录。
 */
const ANIMATE_MAX_ROWS = 60
/** 读盘提示的延迟：本地 IPC 常常 <50ms，立刻把 chevron 换成 spinner 只会闪一下 */
const PENDING_HINT_MS = 150

function isInstantToggle(rowCount: number): boolean {
  return rowCount > ANIMATE_MAX_ROWS
}

interface FileTreeDirectoryItemProps {
  node: FileTreeNode
  depth: number
  isActive: boolean
  isOpen: boolean
  isControlled: boolean
  onUncontrolledOpen: (open: boolean) => void
  activeKey?: string | null
  expandedKeys?: Set<string>
  selectedDirKey?: string | null
  emptyHint?: string
  /** hover 时显示 `+`（在该目录内新建笔记）与 `⋯`（同一套右键菜单） */
  rowActions?: boolean
  onQuickCreate?: (treeKey: string) => void
  /** 给目录行挂 `data-aside-path` / `data-aside-kind`（右栏文件树的右键菜单用） */
  emitAsidePath?: boolean
  onFetch: (node: FileTreeNode, options?: { force?: boolean; append?: boolean }) => Promise<void>
  onSelect: (node: FileTreeNode) => void
  onExpandChange?: (key: string, open: boolean) => void
}

/**
 * 目录展开 / 收起走 `grid-template-rows: 0fr ↔ 1fr` 的高度过渡：抽屉式推开，
 * 行数在阈值内逐帧重排很便宜；大目录（`node_modules`）瞬时切换（见 `ANIMATE_MAX_ROWS`）。
 *
 * 三个坑决定了这里的写法：
 * - **曲线不能前重后轻**：easeOutQuint 一上来就推完大半高度，看着是「先闪一下再慢慢挪」，
 *   所以换成起步平稳的 `TOGGLE_EASE`（200ms）。
 * - **过渡起点必须是「已经算出来的 0fr」**：子行是按需读盘的，面板要等数据回来才挂载；
 *   React 的 effect 经常在同一帧、甚至首帧绘制前就跑，直接在 effect / rAF 里把状态翻到 1fr，
 *   浏览器第一次算样式时已经是 1fr，`transition` 没有起点 —— 内容整块弹出，完全没有过渡。
 *   所以翻状态前先读一次 `offsetHeight`，强制把 0fr 算实，再翻到 1fr（不依赖 `@starting-style`，
 *   老 WebView2 同样有动画）。
 * - **收起要先播完再卸载**：`isRendered` 之外再记一个 `isExpanded`，收到 0fr 后等定时器到期
 *   才把子树移出 DOM，否则元素被抽走，动画半路消失。
 * - **读盘期间不抢图标**：超过 `PENDING_HINT_MS` 才把 chevron 换成 spinner。
 *   本地 IPC 常常 <50ms，立刻换图标会在一次点击里闪三次（chevron → spinner → chevron）。
 */
function FileTreeDirectoryItem(props: FileTreeDirectoryItemProps) {
  const requestedRef = useRef<Set<string>>(new Set())
  const panelRef = useRef<HTMLDivElement | null>(null)
  const rowRef = useRef<HTMLLIElement | null>(null)
  const hasChildren = Boolean(props.node.children && props.node.children.length > 0)
  const isEmptyLoaded = Boolean(
    props.node.isLoaded && !props.node.isLoading && !hasChildren
  )
  /** 收起态下的「空目录」提示也要走同一段收合动画，不然它会瞬间消失 */
  const hasBody = hasChildren || isEmptyLoaded
  const folderIcon = findFolderIcon(props.node.title, props.isOpen)
  const isInstant = isInstantToggle(props.node.children?.length ?? 0)
  /** 子树是否还在 DOM 里：收起时先播完动画再卸载 */
  const [isRendered, updateRendered] = useState(props.isOpen)
  /** 高度过渡的目标态：从 0fr 起手，撑开 / 收起都靠它 */
  const [isExpanded, updateExpanded] = useState(props.isOpen)
  /** 读盘慢到值得提示（延迟 `PENDING_HINT_MS`） */
  const [isSlowPending, updateSlowPending] = useState(false)

  // 收起：先把高度收到 0fr，等过渡播完再卸载子树
  useEffect(
    function () {
      if (props.isOpen) {
        updateRendered(true)
        return
      }
      updateExpanded(false)
      if (!isRendered) return
      if (isInstant) {
        updateRendered(false)
        return
      }
      const timer = window.setTimeout(function () {
        updateRendered(false)
      }, TOGGLE_MS + UNMOUNT_GRACE_MS)
      return function () {
        window.clearTimeout(timer)
      }
    },
    [props.isOpen, isInstant, isRendered]
  )

  // 撑开：子树挂上（含子行晚到）后，先按 0fr 算实一次样式，再翻到 1fr
  useEffect(
    function () {
      if (!props.isOpen || isExpanded) return
      const panel = panelRef.current
      if (!panel) return
      void panel.offsetHeight
      updateExpanded(true)
    },
    [props.isOpen, isExpanded, hasBody, isRendered]
  )

  const isLoading = Boolean(props.node.isLoading)
  useEffect(
    function () {
      if (!isLoading) {
        updateSlowPending(false)
        return
      }
      const timer = window.setTimeout(function () {
        updateSlowPending(true)
      }, PENDING_HINT_MS)
      return function () {
        window.clearTimeout(timer)
      }
    },
    [isLoading]
  )

  function maybeFetch(open: boolean) {
    if (!open || props.node.isLoaded || props.node.isLoading) return
    if (requestedRef.current.has(props.node.key)) return
    requestedRef.current.add(props.node.key)
    void props.onFetch(props.node)
  }

  return (
    <li
      ref={rowRef}
      className="group relative">
      <Collapsible
        open={props.isOpen}
        onOpenChange={function (open) {
          if (!props.isControlled) props.onUncontrolledOpen(open)
          props.onExpandChange?.(props.node.key, open)
          if (open) requestedRef.current.delete(props.node.key)
          maybeFetch(open)
        }}>
        <CollapsibleTrigger
          data-tree-key={props.node.key}
          data-tree-kind="directory"
          data-tree-selected={props.selectedDirKey === props.node.key ? 'true' : undefined}
          data-aside-path={props.emitAsidePath ? props.node.key : undefined}
          data-aside-kind={props.emitAsidePath ? 'dir' : undefined}
          draggable={props.rowActions ? true : undefined}
          className={cn(
            'flex w-full items-center gap-1 py-0.75 pr-2 text-left text-sm transition-colors hover:bg-muted/60',
            props.rowActions &&
              'pr-12 data-[drop-target=true]:bg-primary/10 data-[drop-target=true]:ring-primary/30 data-[drop-target=true]:ring-2 data-[drop-target=true]:ring-inset',
            props.selectedDirKey === props.node.key && 'bg-primary/5 ring-primary/25 ring-inset ring-1',
            props.isActive && 'bg-primary/10 font-medium text-foreground'
          )}
          style={{ paddingLeft: rowPadLeft(props.depth) }}>
          {isSlowPending ? (
            <Spinner className="text-muted-foreground size-3.5 shrink-0" />
          ) : (
            <Icon
              icon="lucide:chevron-right"
              style={
                isInstant
                  ? undefined
                  : {
                      transitionDuration: `${TOGGLE_MS}ms`,
                      transitionTimingFunction: TOGGLE_EASE
                    }
              }
              className={cn(
                'text-muted-foreground size-3.5 shrink-0 opacity-70',
                isInstant ? 'transition-none' : 'transition-transform motion-reduce:transition-none',
                props.isOpen && 'rotate-90'
              )}
            />
          )}
          <Icon
            icon={folderIcon.icon}
            className={cn('size-3.5 shrink-0', folderIcon.className)}
          />
          <span className="truncate">{props.node.title}</span>
        </CollapsibleTrigger>
        {isRendered && hasBody ? (
          <div
            ref={panelRef}
            data-slot="file-tree-children"
            data-state={isExpanded ? 'open' : 'closed'}
            className={cn(
              'grid',
              isInstant
                ? 'transition-none'
                : 'transition-[grid-template-rows] motion-reduce:transition-none',
              isExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
            )}
            style={
              isInstant
                ? undefined
                : {
                    transitionDuration: `${TOGGLE_MS}ms`,
                    transitionTimingFunction: TOGGLE_EASE
                  }
            }>
            <div className="min-h-0 overflow-hidden">
              {hasChildren ? (
                <ul className="list-none">
                  {props.node.children!.map(function (child) {
                    return (
                      <FileTreeItem
                        key={child.key}
                        node={child}
                        depth={props.depth + 1}
                        activeKey={props.activeKey}
                        expandedKeys={props.expandedKeys}
                        selectedDirKey={props.selectedDirKey}
                        emptyHint={props.emptyHint}
                        rowActions={props.rowActions}
                        onQuickCreate={props.onQuickCreate}
                        emitAsidePath={props.emitAsidePath}
                        onFetch={props.onFetch}
                        onSelect={props.onSelect}
                        onExpandChange={props.onExpandChange}
                      />
                    )
                  })}
                </ul>
              ) : (
                <ul className="list-none py-0.5">
                  {props.onQuickCreate ? (
                    <li>
                      <button
                        type="button"
                        className="text-muted-foreground hover:bg-muted/50 hover:text-foreground flex h-7 w-full items-center gap-1 rounded pr-2 text-xs transition-colors"
                        style={{ paddingLeft: rowPadLeft(props.depth + 1) }}
                        onClick={function (event) {
                          event.stopPropagation()
                          props.onQuickCreate?.(props.node.key)
                        }}>
                        <Icon
                          icon="lucide:plus"
                          className="size-3"
                        />
                        在此新建笔记
                      </button>
                    </li>
                  ) : (
                    <li
                      className="text-muted-foreground py-0.75 pr-2 text-xs"
                      style={{ paddingLeft: rowPadLeft(props.depth + 1) }}>
                      {props.emptyHint ?? 'Empty'}
                    </li>
                  )}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </Collapsible>
      {props.rowActions ? (
        <div className="absolute top-1 right-0.5 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          {props.onQuickCreate ? (
            <button
              type="button"
              aria-label="在此新建笔记"
              title="在此新建笔记"
              className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground flex size-6 items-center justify-center rounded outline-none"
              onClick={function (event) {
                event.stopPropagation()
                props.onQuickCreate?.(props.node.key)
              }}>
              <Icon
                icon="lucide:plus"
                className="size-3.5"
              />
            </button>
          ) : null}
          <button
            type="button"
            aria-label="更多操作"
            title="更多操作（或右键）"
            className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground flex size-6 items-center justify-center rounded outline-none"
            onClick={function (event) {
              event.stopPropagation()
              openRowContextMenu(rowRef.current?.querySelector('[data-tree-key]') ?? null)
            }}>
            <Icon
              icon="lucide:ellipsis"
              className="size-3.5"
            />
          </button>
        </div>
      ) : null}
    </li>
  )
}

export { FileTreeDirectoryItem }
