/**
 * Code 工作区 · Explorer 扁平虚拟列表。
 *
 * 对齐 VS Code 的做法：DOM 里只有视口内的几十行，滚动条长度由上下占位撑出来。
 * 行高固定（`EXPLORER_ROW_HEIGHT`），所以偏移是纯算术，不需要测量。
 *
 * 不引入 `@tanstack/react-virtual`：行等高、内容单行、交互只有点击与滚动，
 * 这点窗口化逻辑不值得再加一个依赖。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { Spinner } from '@cogito/design/components/spinner'
import { cn } from 'cn'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useIsomorphicLayoutEffect } from '@/hooks/use-isomorphic-layout-effect'
import { findFolderIcon } from '@/views/workspace/overlay/file-icon.ts'
import type { FileTreeNode } from '@/views/workspace/overlay/file-tree-node.ts'
import { FileRow } from '@/views/workspace/overlay/file-tree-rows.tsx'
import { isSameTreeKey, rowPadLeft } from '@/views/workspace/overlay/file-tree-utils.ts'
import {
  computeRowWindow,
  findExplorerRowIndex,
  type ExplorerRow
} from '@/views/code/workspace/overlay/explorer-rows.ts'

/**
 * 固定行高：`h-7` = 1.75rem = 28px。
 *
 * 行样式里的 `h-7` 与这里必须一致，否则滚动时会「内容跳动」——这是本层唯一
 * 脆弱点，改动 `file-tree-rows.tsx` 的行高要同步改这里。
 */
const EXPLORER_ROW_HEIGHT = 28

/** 视口上下各多渲染几行，快速滚动时不至于露白 */
const OVERSCAN_ROWS = 6

/** 展开 / 收起的高度过渡（与右栏文件树同一套观感：200ms + 起步不抢跑的曲线） */
const MOTION_MS = 200
const MOTION_EASE = 'cubic-bezier(0.45,0,0.25,1)'
/** 动画结束后再卸载那块行，避免提前抽走元素把过渡打断 */
const MOTION_MARGIN_MS = 40
/**
 * 一次动画最多吞吐多少行。
 * 高度过渡期间这块行不占「行数 × 行高」的高度，动画范围越大，滚动条与占位越对不齐；
 * 超过阈值（`node_modules` 这类）直接瞬时切换，并把窗口再收回来。
 */
const ANIMATE_MAX_ROWS = 60

interface RowsMotion {
  /** 动画块在展示行数组里的起点 */
  at: number
  /** 行数变化：> 0 新增，< 0 删除 */
  delta: number
  /** 删除时暂留在 DOM 里的旧行（新增时为空） */
  kept: ExplorerRow[]
}

interface ExplorerFlatListProps {
  rows: ExplorerRow[]
  /** 挂在滚动容器上的 root key（右键菜单用 `[data-tree-key]` 选中树干） */
  rootKey: string
  activeKey: string | null
  emptyHint?: string
  isExpanded: (key: string) => boolean
  onSelect: (node: FileTreeNode) => void
  onExpandChange: (key: string, open: boolean) => void
}

function ExplorerDirectoryRow(props: {
  row: ExplorerRow
  isActive: boolean
  isOpen: boolean
  onToggle: () => void
}) {
  const node = props.row.node
  const folderIcon = findFolderIcon(node.title, props.isOpen)
  return (
    <li>
      <Button
        variant="ghost"
        type="button"
        data-tree-key={props.row.nodeKey}
        data-tree-kind="directory"
        onClick={props.onToggle}
        style={{ paddingLeft: rowPadLeft(props.row.depth) }}
        className={cn(
          'flex h-7 w-full items-center justify-start gap-1.5 truncate py-0 pr-2 text-left text-sm transition-colors hover:bg-muted/60',
          props.isActive && 'bg-primary/10 font-medium text-foreground'
        )}>
        {node.isLoading ? (
          <Spinner className="text-muted-foreground size-3.5 shrink-0" />
        ) : (
          <Icon
            icon="lucide:chevron-right"
            style={{
              transitionDuration: `${MOTION_MS}ms`,
              transitionTimingFunction: MOTION_EASE
            }}
            className={cn(
              'text-muted-foreground size-3.5 shrink-0 opacity-70 transition-transform motion-reduce:transition-none',
              props.isOpen && 'rotate-90'
            )}
          />
        )}
        <Icon
          icon={folderIcon.icon}
          className={cn('size-3.5 shrink-0', folderIcon.className)}
        />
        <span className="truncate">{node.title}</span>
      </Button>
    </li>
  )
}

function ExplorerFlatList(props: ExplorerFlatListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0 })

  useEffect(function () {
    const element = scrollRef.current
    if (!element) return
    const scroller: HTMLDivElement = element
    function sync() {
      const next = { scrollTop: scroller.scrollTop, height: scroller.clientHeight }
      setViewport(function (prev) {
        return prev.scrollTop === next.scrollTop && prev.height === next.height ? prev : next
      })
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(element)
    return function () {
      observer.disconnect()
    }
  }, [])

  /**
   * 展开 / 收起动画：扁平列表没有「目录节点」可以挂高度过渡，但**新增 / 删除的行天然连续**，
   * 就地把这一段包成动画块（`grid-template-rows: 0fr ↔ 1fr`），下面的行跟着被推开 / 收拢。
   *
   * 与递归树的两点不同：
   * - 动画块的行**仍按固定行高排**，只是外层高度在过渡 —— 期间「行数 × 行高」比实际高一点，
   *   所以动画范围封顶 `ANIMATE_MAX_ROWS`，超了直接瞬时切换；
   * - 删除时旧行已经不在 `rows` 里，先抄一份 `kept` 继续渲染，播完再丢。
   */
  const [motion, updateMotion] = useState<RowsMotion | null>(null)
  const [isBlockOpen, updateBlockOpen] = useState(false)
  const motionRef = useRef<HTMLDivElement | null>(null)
  const previousRowsRef = useRef(props.rows)

  useIsomorphicLayoutEffect(
    function () {
      const previous = previousRowsRef.current
      const next = props.rows
      previousRowsRef.current = next
      if (previous === next) return
      let at = 0
      while (
        at < previous.length &&
        at < next.length &&
        previous[at].key === next[at].key
      ) {
        at += 1
      }
      const delta = next.length - previous.length
      if (delta === 0 || Math.abs(delta) > ANIMATE_MAX_ROWS) {
        updateMotion(null)
        return
      }
      updateMotion({
        at,
        delta,
        kept: delta < 0 ? previous.slice(at, at - delta) : []
      })
      // 新增从 0fr 起、删除从 1fr 起；真正翻到另一端要等动画块挂上之后（见下面的 effect）
      updateBlockOpen(delta < 0)
    },
    [props.rows]
  )

  useEffect(
    function () {
      if (!motion) return
      const block = motionRef.current
      if (!block) return
      // 先把起点高度算实（0fr / 1fr），再翻到另一端 —— 否则过渡没有起点，内容整块弹出
      void block.offsetHeight
      updateBlockOpen(motion.delta > 0)
      const timer = window.setTimeout(function () {
        updateMotion(null)
      }, MOTION_MS + MOTION_MARGIN_MS)
      return function () {
        window.clearTimeout(timer)
      }
    },
    [motion]
  )

  const activeIndex = useMemo(
    function () {
      return findExplorerRowIndex(props.rows, props.activeKey)
    },
    [props.rows, props.activeKey]
  )

  const baseWindow = computeRowWindow({
    total: props.rows.length,
    scrollTop: viewport.scrollTop,
    viewportHeight: viewport.height,
    rowHeight: EXPLORER_ROW_HEIGHT,
    activeIndex,
    overscan: OVERSCAN_ROWS
  })

  /*
   * 只有动画块和视口有交集才真的做动画。
   * 面包屑定位 / 展开态恢复会一次性展开远离视口的目录，那种场合把窗口拉到动画块上
   * 等于把几千行一次铺进 DOM —— 直接瞬时切换。
   */
  const isMotionVisible =
    motion !== null &&
    motion.at < baseWindow.end &&
    motion.at + Math.abs(motion.delta) > baseWindow.start
  const activeMotion = isMotionVisible ? motion : null

  /** 删除动画期间，把即将消失的行插回原位一起渲染 */
  const displayRows = useMemo(
    function () {
      if (!activeMotion || activeMotion.delta >= 0) return props.rows
      return [
        ...props.rows.slice(0, activeMotion.at),
        ...activeMotion.kept,
        ...props.rows.slice(activeMotion.at)
      ]
    },
    [props.rows, activeMotion]
  )

  const rowWindow = activeMotion
    ? computeRowWindow({
        total: displayRows.length,
        scrollTop: viewport.scrollTop,
        viewportHeight: viewport.height,
        rowHeight: EXPLORER_ROW_HEIGHT,
        activeIndex,
        overscan: OVERSCAN_ROWS
      })
    : baseWindow

  const onScroll = useCallback(function (event: React.UIEvent<HTMLDivElement>) {
    const element = event.currentTarget
    setViewport({ scrollTop: element.scrollTop, height: element.clientHeight })
  }, [])

  // 动画块必须在窗口里完整渲染，否则花一半行做过渡
  const blockStart = activeMotion ? activeMotion.at : 0
  const blockEnd = activeMotion ? activeMotion.at + Math.abs(activeMotion.delta) : 0
  const start = activeMotion ? Math.min(rowWindow.start, blockStart) : rowWindow.start
  const end = activeMotion ? Math.max(rowWindow.end, blockEnd) : rowWindow.end
  const topHeight = start * EXPLORER_ROW_HEIGHT
  const bottomHeight = (displayRows.length - end) * EXPLORER_ROW_HEIGHT
  const headRows = activeMotion
    ? displayRows.slice(start, blockStart)
    : displayRows.slice(start, end)
  const blockRows = activeMotion ? displayRows.slice(blockStart, blockEnd) : []
  const tailRows = activeMotion ? displayRows.slice(blockEnd, end) : []

  function renderRow(row: ExplorerRow) {
    if (row.kind === 'empty') {
      return (
        <li
          key={row.key}
          className="text-muted-foreground flex h-7 items-center pr-2 text-xs"
          style={{ paddingLeft: rowPadLeft(row.depth) }}>
          {props.emptyHint ?? 'Empty'}
        </li>
      )
    }
    if (row.kind === 'loadMore') {
      return (
        <Button
          key={row.key}
          variant="ghost"
          type="button"
          data-tree-key={row.nodeKey}
          data-tree-kind="loadMore"
          onClick={function () {
            props.onSelect(row.node)
          }}
          style={{ paddingLeft: rowPadLeft(row.depth) }}
          className="text-muted-foreground hover:bg-muted/60 flex h-7 w-full justify-start truncate py-0 pr-2 text-left text-sm">
          {row.node.title}
        </Button>
      )
    }
    if (row.kind === 'directory') {
      const isOpen = props.isExpanded(row.nodeKey)
      return (
        <ExplorerDirectoryRow
          key={row.key}
          row={row}
          isActive={isSameTreeKey(row.nodeKey, props.activeKey)}
          isOpen={isOpen}
          onToggle={function () {
            props.onExpandChange(row.nodeKey, !isOpen)
          }}
        />
      )
    }
    return (
      <FileRow
        key={row.key}
        title={row.node.title}
        depth={row.depth}
        treeKey={row.nodeKey}
        isActive={isSameTreeKey(row.nodeKey, props.activeKey)}
        onSelect={function () {
          props.onSelect(row.node)
        }}
      />
    )
  }

  return (
    <div
      ref={scrollRef}
      data-tree-key={props.rootKey}
      data-tree-kind="directory"
      onScroll={onScroll}
      className="h-full w-full overflow-x-hidden overflow-y-auto text-sm">
      <div
        style={{ height: topHeight }}
        aria-hidden
      />
      <ul className="list-none">{headRows.map(renderRow)}</ul>
      {activeMotion ? (
        <div
          ref={motionRef}
          data-slot="explorer-grow"
          data-state={isBlockOpen ? 'open' : 'closed'}
          className={cn(
            'grid transition-[grid-template-rows] motion-reduce:transition-none',
            isBlockOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
          )}
          style={{
            transitionDuration: `${MOTION_MS}ms`,
            transitionTimingFunction: MOTION_EASE
          }}>
          <div className="min-h-0 overflow-hidden">
            <ul className="list-none">{blockRows.map(renderRow)}</ul>
          </div>
        </div>
      ) : null}
      <ul className="list-none">{tailRows.map(renderRow)}</ul>
      <div
        style={{ height: bottomHeight }}
        aria-hidden
      />
    </div>
  )
}

export { EXPLORER_ROW_HEIGHT, OVERSCAN_ROWS, ExplorerFlatList }
