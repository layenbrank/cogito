/**
 * Activity Row：对话活动流里的**一行**（一次工具调用 / 一个动作）。
 *
 * 与 `tool-call` / `tool-fallback` 的区别：这里只负责「一行怎么排」，不认识任何工具，
 * 也不做分派 —— 类别、动词、对象、统计都由宿主算好传进来。这样：
 * - 所有工具行高一致（`TOOL_ROW_HEIGHT_CLASS`，28px），不再有 24 / 28 / 32 混排；
 * - 状态、耗时、统计（+N −M / 命中 / exit）位置固定，扫一眼就能读；
 * - 展开区只是「这一行的详情」，不套第二层卡片描边。
 *
 * 交互：整行可点（有详情时）/ 键盘可聚焦；展开时锁滚动，避免贴底阅读被顶跑。
 */
import { Icon } from '@iconify/react/offline'
import { cn } from 'cn'
import { useRef, useState, type ReactNode } from 'react'

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '../components/collapsible'
import { useCollapseScrollPin } from './collapse-scroll-pin'
import { TOOL_ROW_HEIGHT_CLASS } from './tool-row'

type ActivityRowStatus = 'running' | 'done' | 'failed' | 'waiting' | 'cancelled'

type ActivityStatTone = 'muted' | 'success' | 'danger' | 'warning'

interface ActivityStat {
  key: string
  label: string
  tone?: ActivityStatTone
}

interface ActivityRowProps {
  /** lucide 图标名（类别） */
  icon: string
  /** 中文/英文动词（「读取文件」「运行命令」），由标签层给 */
  verb: string
  /** 等宽对象：路径 / 命令 / 查询 */
  target?: string
  stats?: readonly ActivityStat[]
  /** 已格式化耗时（`1.2s` / `320ms`） */
  duration?: string
  status: ActivityRowStatus
  /** 非受控初始展开态（失败行宿主会传 true） */
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 行内右侧附加槽（例如审批状态） */
  actions?: ReactNode
  /** 展开后的详情；为空时整行不可折叠 */
  children?: ReactNode
  className?: string
}

const STATUS_META: Record<
  ActivityRowStatus,
  { icon: string; className: string; label: string }
> = {
  running: { icon: 'lucide:loader-circle', className: 'text-primary animate-spin', label: '进行中' },
  done: { icon: 'lucide:check', className: 'text-muted-foreground/60', label: '已完成' },
  failed: { icon: 'lucide:x', className: 'text-destructive', label: '失败' },
  waiting: { icon: 'lucide:clock', className: 'text-warning', label: '等待确认' },
  cancelled: { icon: 'lucide:circle-slash', className: 'text-muted-foreground', label: '已中断' }
}

const STAT_TONE: Record<ActivityStatTone, string> = {
  muted: 'text-muted-foreground',
  success: 'text-success',
  danger: 'text-destructive',
  warning: 'text-warning'
}

/** 行内的一格统计（+12 / −3 / 4 处 / 0.8s）：纯文字，不做药丸底色 */
function ActivityStatChip(props: { stat: ActivityStat }) {
  return (
    <span
      data-slot="activity-stat"
      data-tone={props.stat.tone ?? 'muted'}
      className={cn(
        'shrink-0 font-mono text-xs tabular-nums',
        STAT_TONE[props.stat.tone ?? 'muted']
      )}>
      {props.stat.label}
    </span>
  )
}

function ActivityRow(props: ActivityRowProps) {
  const status = STATUS_META[props.status]
  const isCollapsible = props.children !== undefined && props.children !== null
  const [uncontrolledOpen, updateOpen] = useState(props.defaultOpen ?? false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const armCollapsePin = useCollapseScrollPin(rootRef)
  const isOpen = props.open ?? uncontrolledOpen

  function handleOpenChange(next: boolean) {
    if (!isCollapsible) return
    if (!next) armCollapsePin()
    if (props.open === undefined) updateOpen(next)
    props.onOpenChange?.(next)
  }
  const row = (
    <>
      {isCollapsible ? (
        <Icon
          icon="lucide:chevron-right"
          aria-hidden
          className={cn(
            'text-muted-foreground/60 size-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none',
            isOpen && 'rotate-90'
          )}
        />
      ) : (
        <span
          aria-hidden
          className="size-3 shrink-0"
        />
      )}
      <Icon
        icon={props.icon}
        aria-hidden
        className="text-muted-foreground size-3.5 shrink-0"
      />
      <span className="text-foreground/80 shrink-0 text-xs font-medium">{props.verb}</span>
      {props.target ? (
        <span
          title={props.target}
          className="text-muted-foreground min-w-0 truncate font-mono text-xs">
          {props.target}
        </span>
      ) : null}
      <span className="ms-auto flex shrink-0 items-center gap-1.5">
        {props.actions}
        {props.stats?.map(function (stat) {
          return (
            <ActivityStatChip
              key={stat.key}
              stat={stat}
            />
          )
        })}
        {props.duration ? (
          <span className="text-muted-foreground/70 shrink-0 font-mono text-xs tabular-nums">
            {props.duration}
          </span>
        ) : null}
        <Icon
          icon={status.icon}
          aria-label={status.label}
          className={cn('size-3.5 shrink-0', status.className)}
        />
      </span>
    </>
  )

  const rowClass = cn(
    TOOL_ROW_HEIGHT_CLASS,
    'flex w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-start transition-colors',
    isCollapsible &&
      'hover:bg-muted/50 focus-visible:ring-ring/40 outline-none focus-visible:ring-2'
  )

  return (
    <div
      ref={rootRef}
      data-slot="activity-row"
      data-status={props.status}
      className={cn('min-w-0', props.className)}>
      <Collapsible
        open={isOpen}
        onOpenChange={handleOpenChange}>
        {isCollapsible ? (
          <CollapsibleTrigger
            data-slot="activity-row-trigger"
            aria-label={`${props.verb}${props.target ? ` ${props.target}` : ''}（${status.label}）`}
            aria-expanded={isOpen}
            className={rowClass}>
            {row}
          </CollapsibleTrigger>
        ) : (
          <div
            data-slot="activity-row-trigger"
            className={rowClass}>
            {row}
          </div>
        )}
        {isCollapsible ? (
          <CollapsibleContent data-slot="activity-row-content">
            <div className="ps-6 pt-1 pb-1.5">{props.children}</div>
          </CollapsibleContent>
        ) : null}
      </Collapsible>
    </div>
  )
}

export { ActivityRow, ActivityStatChip }
export type { ActivityRowProps, ActivityRowStatus, ActivityStat, ActivityStatTone }
