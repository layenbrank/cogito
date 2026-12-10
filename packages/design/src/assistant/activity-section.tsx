/**
 * Activity Section：把一串同类动作收成一个**分区**（探索 / 编辑 / 运行 / 检索 / 子任务）。
 *
 * 分区本身不是卡片：左侧一条 1px 轨道 + 一行分区头（名称 / 计数 / 统计），子行就是 `ActivityRow`。
 * 这样长期比「N 次工具调用」折叠卡更轻：轨道把上下文串起来，但不会在聊天流里叠出第二层边框。
 *
 * 收起/展开由宿主决定（分区默认常开，行自己折叠）；这里只负责排版与无障碍标记。
 */
import { Icon } from '@iconify/react/offline'
import { cn } from 'cn'
import type { ReactNode } from 'react'

import type { ActivityStat } from './activity-row'
import { ActivityStatChip } from './activity-row'

interface ActivitySectionProps {
  icon: string
  /** 分区名：探索 / 编辑 / 运行 / 检索 / 子任务 */
  label: string
  /** 计数等短元信息（`5 步`） */
  meta?: string
  stats?: readonly ActivityStat[]
  children: ReactNode
  className?: string
}

function ActivitySection(props: ActivitySectionProps) {
  return (
    <section
      data-slot="activity-section"
      aria-label={props.label}
      className={cn('flex min-w-0 flex-col gap-0.5', props.className)}>
      <div
        data-slot="activity-section-head"
        className="text-muted-foreground flex h-6 min-w-0 items-center gap-1.5 ps-1">
        <Icon
          icon={props.icon}
          aria-hidden
          className="size-3.5 shrink-0 opacity-70"
        />
        <span className="text-foreground/70 shrink-0 text-xs font-medium">{props.label}</span>
        {props.meta ? (
          <span className="shrink-0 text-xs tabular-nums opacity-60">{props.meta}</span>
        ) : null}
        <span className="ms-auto flex shrink-0 items-center gap-1.5">
          {props.stats?.map(function (stat) {
            return (
              <ActivityStatChip
                key={stat.key}
                stat={stat}
              />
            )
          })}
        </span>
      </div>
      {/* 轨道：与行首 chevron 对齐，表示「这些动作属于同一个阶段」 */}
      <div
        data-slot="activity-section-body"
        className="border-border/60 flex min-w-0 flex-col border-s ps-1.5">
        {props.children}
      </div>
    </section>
  )
}

export { ActivitySection }
export type { ActivitySectionProps }
