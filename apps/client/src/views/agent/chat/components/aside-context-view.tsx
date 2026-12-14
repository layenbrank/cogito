/**
 * 右栏「上下文」卡的版式（纯展示，不含任何 store / IPC）。
 *
 * 拆出来的原因：容器（`aside-context.tsx`）要读用量快照、写 goose 配置，
 * 版式却只用几个数字。分家之后版式能在窄栏里单独渲染量尺寸（280 / 340），
 * 不必为了看一行样式起整套 ACP。
 *
 * 版式口径（右栏 280…340 宽）：
 * - 抬头一行：`上下文` + 已用百分比药丸 + 「展开 / 收起」；
 * - 用量行：`已用 / 上限` 左、`剩余` 右，全部 mono 且不换行；
 * - 进度条紧贴数字，不再沉到卡片底部（离数字太远就不知道它在比什么）；
 * - 思考强度自成一段（上方细分割线），压缩相关的说明收进 title，只留一行控件；
 * - 展开才铺分段条 / 图例 / 最占上下文 / 口径脚注。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { Progress } from '@cogito/design/components/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cogito/design/components/select'
import { ContextBreakdown } from '@cogito/design/assistant/context-breakdown'
import { clsx } from 'clsx'
import type { ReactNode, Ref } from 'react'

import type { ContextLevel } from '@/features/agent/context-breakdown'

import { AsideSection } from './aside-section'

interface ContextUsageSummary {
  inputTokens: number
  outputTokens: number
  /** null = 账本还没给出可算的命中率 */
  cacheHitRate: number | null
  requests: number
  compactionRequests: number
}

interface ContextSegmentView {
  label: string
  tokens: number
  /** 色条与图例圆点共用同一个类，永远对得上 */
  tint: string
}

interface ContextDrilldownItemView {
  id: string
  label: string
  tokens: number
  role: string
}

interface ContextSelectOption {
  value: string
  label: string
}

interface AsideContextViewProps {
  used: number
  max: number
  level: ContextLevel
  isOpen: boolean
  onToggleOpen: () => void
  /** 上一轮真实用量（goose 账本）；null 表示还没有可展示的一轮 */
  usage: ContextUsageSummary | null
  segments: readonly ContextSegmentView[]
  drilldown: readonly ContextDrilldownItemView[]
  onJumpToMessage: (id: string) => void
  /** 分母来自模型偏好里手填的窗口（覆盖了 goose 目录值） */
  isWindowFromPreference: boolean
  compactValue: string
  compactItems: readonly ContextSelectOption[]
  compactPercent: number
  onCompactValueChange: (value: string) => void
  onCompactNow: () => void
  isCompacting: boolean
  /** 只有「运行中 / 正在压缩」才置灰；没有会话仍可点，点一下把原因说出来 */
  isCompactDisabled: boolean
  /** 追加在按钮 title 里的原因（可为空） */
  compactHint: string
  /** 思考强度：容器注入（它自己读模型偏好与 ACP 能力） */
  thinking?: ReactNode
  sectionRef?: Ref<HTMLDivElement>
}

const LEVEL_PILL: Record<ContextLevel, string> = {
  ok: 'bg-foreground/[0.06] text-muted-foreground',
  warn: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  danger: 'bg-destructive/10 text-destructive'
}

/** 用量数字跟着等级变色（药丸留给抬头，这里是纯文字） */
const LEVEL_TEXT: Record<ContextLevel, string> = {
  ok: 'text-foreground',
  warn: 'text-amber-600 dark:text-amber-400',
  danger: 'text-destructive'
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

function AsideContextView(props: AsideContextViewProps) {
  const percent = props.max > 0 ? Math.min(100, Math.round((props.used / props.max) * 100)) : 0
  const remain = Math.max(0, props.max - props.used)
  const usage = props.usage

  return (
    <div ref={props.sectionRef}>
      <AsideSection
        icon="lucide:database"
        iconClass="text-primary"
        title="上下文"
        meta={
          <span
            className={clsx(
              'rounded-full px-1.5 py-0.5 text-xs tabular-nums',
              LEVEL_PILL[props.level]
            )}
            title="本会话已用窗口占比">
            已用 {percent}%
          </span>
        }
        action={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground h-6 gap-0.5 px-1.5 text-xs"
            aria-expanded={props.isOpen}
            onClick={props.onToggleOpen}>
            {props.isOpen ? '收起' : '展开'}
            <Icon
              icon="lucide:chevron-down"
              aria-hidden
              className={clsx(
                'size-3.5 transition-transform duration-200 motion-reduce:transition-none',
                props.isOpen && 'rotate-180'
              )}
            />
          </Button>
        }>
        {/* 用量：数字不换行，剩余靠右对齐 */}
        <div className="flex flex-col gap-1.5">
          <div className="text-muted-foreground flex items-baseline gap-1 font-mono text-xs tabular-nums whitespace-nowrap">
            <span className={LEVEL_TEXT[props.level]}>{formatTokens(props.used)}</span>
            <span className="opacity-40">/</span>
            <span>{formatTokens(props.max)}</span>
            <span className="ms-auto shrink-0 pl-2">剩余 {formatTokens(remain)}</span>
          </div>
          {props.isOpen ? null : <Progress value={percent} />}
        </div>

        {/* 展开：窗口花在哪了 —— 紧贴数字，别被下面的思考强度隔开 */}
        {props.isOpen ? (
          props.used > 0 ? (
            <ContextBreakdown
              // 元素自带的卡片外观在这里多余：标题与数字上面已经有了，只取色条与图例
              className="max-w-none gap-2.5 rounded-none border-0 bg-transparent p-0 *:data-[slot=context-breakdown-header]:hidden"
              segments={props.segments}
              limit={props.max}
            />
          ) : (
            <p className="text-muted-foreground text-xs leading-relaxed">
              发出第一条消息后显示各段估算
            </p>
          )
        ) : null}

        {props.isOpen && props.drilldown.length > 0 ? (
          <div className="border-border/60 flex flex-col gap-0.5 border-t pt-2.5">
            <span className="text-muted-foreground text-xs font-medium">最占上下文</span>
            <ul className="flex flex-col gap-0.5">
              {props.drilldown.map(function (item) {
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      title={item.label}
                      onClick={function () {
                        props.onJumpToMessage(item.id)
                      }}
                      className="hover:bg-muted/60 flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-start transition-colors">
                      <Icon
                        icon={item.role === 'user' ? 'lucide:user' : 'lucide:bot'}
                        aria-hidden
                        className="text-muted-foreground size-3.5 shrink-0"
                      />
                      <span className="text-foreground min-w-0 flex-1 truncate text-[13px] leading-snug">
                        {item.label}
                      </span>
                      <span className="text-muted-foreground shrink-0 font-mono text-xs tabular-nums">
                        {formatTokens(item.tokens)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        ) : null}

        {/* 上一轮真实用量：来自 agentd 读 goose 用量账本，不是估算 */}
        {usage ? (
          <div className="text-muted-foreground flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs tabular-nums">
            <span>上一轮</span>
            <span className="whitespace-nowrap">输入 {formatTokens(usage.inputTokens)}</span>
            <span className="whitespace-nowrap">输出 {formatTokens(usage.outputTokens)}</span>
            {usage.cacheHitRate === null ? null : (
              <span className="whitespace-nowrap">
                缓存命中 {Math.round(usage.cacheHitRate * 100)}%
              </span>
            )}
            {usage.requests > 1 ? (
              <span className="whitespace-nowrap">{usage.requests} 次请求</span>
            ) : null}
            {usage.compactionRequests > 0 ? (
              <span className="whitespace-nowrap">含压缩</span>
            ) : null}
          </div>
        ) : null}

        {/* 思考强度：档位写回模型偏好并立即下发，仪表读本轮 reasoning 估算量 */}
        {props.thinking ? (
          <div className="border-border/60 border-t pt-2.5">{props.thinking}</div>
        ) : null}

        {/* 自动压缩：一行控件说清「阈值多少 + 现在压」，解释都收进 title */}
        <div className="border-border/60 flex items-center gap-2 border-t pt-2.5">
          <span
            className="text-muted-foreground shrink-0 text-xs"
            title={`占用达到阈值（当前 ${props.compactPercent}%）时 goose 自动压缩上下文`}>
            自动压缩
          </span>
          <Select
            size="sm"
            value={props.compactValue}
            items={props.compactItems}
            onValueChange={function (value) {
              if (typeof value === 'string') props.onCompactValueChange(value)
            }}>
            <SelectTrigger
              aria-label="自动压缩阈值"
              title="占用达到阈值时 goose 自动压缩上下文"
              className="h-7 max-w-40 min-w-0 flex-1 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {props.compactItems.map(function (item) {
                return (
                  <SelectItem
                    key={item.value}
                    value={item.value}>
                    {item.label}
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ms-auto h-7 shrink-0 gap-1 px-2.5 text-xs"
            aria-label="压缩上下文"
            disabled={props.isCompactDisabled}
            title={
              props.compactHint ||
              '把已有上下文压成摘要，立刻腾出窗口（goose 也会在阈值处自动压缩）'
            }
            onClick={props.onCompactNow}>
            {props.isCompacting ? (
              <Icon
                icon="lucide:loader-circle"
                aria-hidden
                className="size-3.5 animate-spin"
              />
            ) : null}
            {props.isCompacting ? '压缩中' : '压缩'}
          </Button>
        </div>

        {props.isOpen ? (
          <p className="text-muted-foreground/80 text-xs leading-relaxed">
            窗口占用来自会话统计；分段与「最占」为请求前估算（约 4 字符 ≈ 1 token）；
            「上一轮」的输入/输出/缓存命中来自 goose 的用量账本。
            {props.isWindowFromPreference
              ? ' 分母取模型偏好里手动设的窗口（已覆盖 goose 目录值）。'
              : ''}
          </p>
        ) : null}
      </AsideSection>
    </div>
  )
}

export { AsideContextView }
export type {
  AsideContextViewProps,
  ContextDrilldownItemView,
  ContextSegmentView,
  ContextSelectOption,
  ContextUsageSummary
}
