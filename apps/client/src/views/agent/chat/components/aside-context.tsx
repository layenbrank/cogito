/**
 * 右栏「详情」里的上下文卡：气泡只给一个环，明细收在这里，不再单独占一个页签。
 *
 * 收起时只留一行安静的数字（已用 / 上限 + 剩余）；点「展开」才铺开
 * 元素 `context-breakdown` 的分段条与图例（剩余也由它算），再往下是「最占上下文」。
 * 提示词原文不对用户展示，只作为分段估算的输入。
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
import { useAssistantLabels } from '@cogito/design/assistant/labels'
import { useAuiState } from '@assistant-ui/react'
import { clsx } from 'clsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

import { AUTO_COMPACT_THRESHOLD } from '@/features/agent/acp/goose-providers'
import {
  AUTO_COMPACT_RANGE,
  compactThreadSession,
  readGooseAutoCompactThreshold,
  writeGooseAutoCompactThreshold
} from '@/features/agent/port/session'
import { findCacheHitRate, useRunMetrics } from '@/features/agent/run-metrics'
import {
  CONTEXT_SEGMENT_META,
  type ContextLevel,
  type ContextSegmentKey
} from '@/features/agent/context-breakdown'

import { AsideSection } from './aside-section'
import { ThinkingEffort } from './thinking-effort'
import { subscribeAsideContext, takeAsideContextExpand } from './open-aside-context'
import { useContextUsageSnapshot } from './use-context-usage.ts'
import { useSessionThreadID } from './use-session-thread-id'

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(tokens)
}

const LEVEL_TEXT: Record<ContextLevel, string> = {
  ok: 'text-muted-foreground',
  warn: 'text-amber-600 dark:text-amber-400',
  danger: 'text-destructive'
}

/** 自动压缩阈值的可选档位：只留 0.5–0.9 的整数百分比，避免碎档 */
const COMPACT_THRESHOLD_OPTIONS = [0.5, 0.6, 0.7, 0.8, 0.9].filter(function (value) {
  return value >= AUTO_COMPACT_RANGE.min && value <= AUTO_COMPACT_RANGE.max
})

/** 段 → 色条类：复用「最占上下文」那套 tone，别在这里再抄一份颜色 */
function findTone(key: ContextSegmentKey): string {
  const meta = CONTEXT_SEGMENT_META.find(function (item) {
    return item.key === key
  })
  return meta ? meta.tone : 'bg-foreground/25'
}

function AsideContextSection() {
  const { used, max, breakdown, level, drilldown, jumpToMessage, windowSource } =
    useContextUsageSnapshot()
  const labels = useAssistantLabels()
  const [isOpen, updateOpen] = useState(false)
  const [isCompacting, updateCompacting] = useState(false)
  // 库内会话 id：ACP session 按它登记；`mainThreadId` 在落库前是草稿 id，
  // 拿错的后果是压缩按钮永远灰着、点了说「还没有会话」
  const threadID = useSessionThreadID()
  const isRunning = useAuiState(function (state) {
    return state.thread.isRunning
  })
  const runMetrics = useRunMetrics(threadID)
  const lastUsage = runMetrics?.payload.usage ?? null
  const cacheHitRate = findCacheHitRate(lastUsage)
  const [compactThreshold, updateCompactThreshold] = useState<number | null>(null)
  const sectionRef = useRef<HTMLDivElement | null>(null)

  const ratio = max > 0 ? Math.min(1, used / max) : 0
  const remain = Math.max(0, max - used)

  /** Select 的值：`default` = 还没在 goose 里显式配置过 */
  const compactValue = compactThreshold === null ? 'default' : String(compactThreshold)

  /** 选项：默认 + 预设档；goose 里已有非预设值时原样补一档，别让触发器露出裸小数 */
  const compactItems = useMemo(
    function () {
      const items: Array<{ value: string; label: string }> = [
        { value: 'default', label: `默认 ${Math.round(AUTO_COMPACT_THRESHOLD * 100)}%` }
      ]
      for (const value of COMPACT_THRESHOLD_OPTIONS) {
        items.push({ value: String(value), label: `${Math.round(value * 100)}%` })
      }
      const known = items.some(function (item) {
        return item.value === compactValue
      })
      if (compactValue !== 'default' && !known) {
        const current = Number(compactValue)
        if (Number.isFinite(current)) {
          items.push({ value: compactValue, label: `${Math.round(current * 100)}%` })
        }
      }
      return items
    },
    [compactValue]
  )

  /** 写阈值：选「默认」就写回 goose 默认值（首次启动本来也会补这一档） */
  function applyCompactThreshold(raw: string) {
    const next = raw === 'default' ? AUTO_COMPACT_THRESHOLD : Number(raw)
    if (!Number.isFinite(next) || next <= 0) return
    updateCompactThreshold(next)
    void writeGooseAutoCompactThreshold(next)
      .then(function (applied) {
        updateCompactThreshold(applied)
        toast.success(`自动压缩阈值已设为 ${Math.round(applied * 100)}%`)
      })
      .catch(function (error: unknown) {
        toast.error(error instanceof Error ? error.message : '设置阈值失败')
        void readGooseAutoCompactThreshold().then(updateCompactThreshold)
      })
  }

  /**
   * 四段 → 明细卡要的形状。分段已在 `use-context-usage` 里按会话统计折算过
   * （四段之和 = 真实占用），这里直接照排，不再做减法。
   */
  const cardSegments = useMemo(
    function () {
      return [
        { label: labels.contextSystem, tokens: breakdown.systemTokens ?? 0, tint: findTone('system') },
        { label: labels.contextTools, tokens: breakdown.toolTokens ?? 0, tint: findTone('tool') },
        {
          label: labels.contextAttachments,
          tokens: breakdown.attachmentTokens ?? 0,
          tint: findTone('attachment')
        },
        {
          label: labels.contextMessages,
          tokens: breakdown.historyTokens ?? 0,
          tint: findTone('history')
        }
      ]
    },
    [breakdown, labels]
  )

  /** 展开卡片并滚到它（同一张卡，不再切页签） */
  const reveal = useCallback(function () {
    updateOpen(true)
    // 展开是下一帧才改高度：等它落定再滚，否则滚到的是收起时的高度
    window.requestAnimationFrame(function () {
      sectionRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }, [])

  // 挂载时补一次：气泡派发事件与 aside 切页签是同一 tick，
  // 本组件往往是在切页签之后的新一轮渲染里才挂上 —— 订阅那一刻事件已经过去了
  useEffect(
    function () {
      if (takeAsideContextExpand()) reveal()
    },
    [reveal]
  )

  // 阈值存在 goose 全局配置里：这里只读回来显示，不另存一份本地偏好
  useEffect(function () {
    let cancelled = false
    void readGooseAutoCompactThreshold().then(function (value) {
      if (!cancelled) updateCompactThreshold(value)
    })
    return function () {
      cancelled = true
    }
  }, [])

  useEffect(
    function () {
      return subscribeAsideContext(function () {
        // 事件已经送到，标记没必要再留着（否则下次挂载会重复展开一次）
        takeAsideContextExpand()
        reveal()
      })
    },
    [reveal]
  )

  return (
    <div ref={sectionRef}>
      <AsideSection
        icon="lucide:database"
        iconClass="text-primary"
        title="上下文"
        meta={`已用 ${Math.round(ratio * 100)}%`}
        action={
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={function () {
              updateOpen(!isOpen)
            }}>
            {isOpen ? '收起' : '展开'}
          </Button>
        }>
        <div className="text-muted-foreground flex min-w-0 items-center gap-3 text-xs tabular-nums">
          <span className="shrink-0 font-mono">
            {formatTokens(used)} / {formatTokens(max)}
          </span>
          {/* 展开后「剩余」由元素的 Headroom 那行给，这里不重复写 */}
          {isOpen ? null : <span className="shrink-0">剩余 {formatTokens(remain)}</span>}
          {level === 'ok' ? null : (
            <span className={clsx('ms-auto shrink-0', LEVEL_TEXT[level])}>
              {level === 'danger' ? '接近上限' : '已用超过 70%'}
            </span>
          )}
        </div>

        {/* 真实用量：来自 agentd 读 goose 用量账本，不是估算 */}
        {lastUsage ? (
          <p className="text-muted-foreground min-w-0 text-xs leading-snug tabular-nums">
            上一轮：输入 {formatTokens(lastUsage.inputTokens)} · 输出{' '}
            {formatTokens(lastUsage.outputTokens)}
            {cacheHitRate === null ? '' : ` · 缓存命中 ${Math.round(cacheHitRate * 100)}%`}
            {lastUsage.requests > 1 ? ` · ${lastUsage.requests} 次请求` : ''}
            {lastUsage.compactionRequests > 0 ? ' · 含压缩' : ''}
          </p>
        ) : null}

        {/* 思考强度：档位直接写回 modelPrefs，仪表读本轮 reasoning part 的估算量 */}
        <ThinkingEffort />

        {isOpen ? (
          used > 0 ? (
            <ContextBreakdown
              // 元素自带的卡片外观在这里多余：标题与数字上面已经有了，只取色条与图例
              className="max-w-none gap-2.5 rounded-none border-0 bg-transparent p-0 *:data-[slot=context-breakdown-header]:hidden"
              segments={cardSegments}
              limit={max}
            />
          ) : (
            <p className="text-muted-foreground text-xs leading-relaxed">
              发出第一条消息后显示各段估算
            </p>
          )
        ) : (
          <Progress value={ratio * 100} />
        )}

        {isOpen && drilldown.length > 0 ? (
          <div className="border-border/60 flex flex-col gap-0.5 border-t pt-2.5">
            <span className="text-muted-foreground text-xs font-medium">最占上下文</span>
            <ul className="flex flex-col gap-0.5">
              {drilldown.map(function (item) {
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      title={item.label}
                      onClick={function () {
                        jumpToMessage(item.id)
                      }}
                      className="hover:bg-muted/60 flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-start transition-colors">
                      <Icon
                        icon={item.role === 'user' ? 'lucide:user' : 'lucide:bot'}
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

        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">自动压缩阈值</span>
          <Select
            size="sm"
            value={compactValue}
            items={compactItems}
            onValueChange={function (value) {
              if (typeof value === 'string') applyCompactThreshold(value)
            }}>
            <SelectTrigger
              aria-label="自动压缩阈值"
              title="占用达到阈值时 goose 自动压缩上下文"
              className="w-28 shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {compactItems.map(function (item) {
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
        </div>

        {/*
         * 压缩入口：goose 自己会在阈值处自动压缩，但用户想立刻腾空间时
         * 没有手动入口 —— `compactThreadSession` 一直存在却没接到 UI 上。
         *
         * 「有没有会话」故意不写进 disabled：那是内存里的一次性读，读偏了
         * 按钮就永远灰着，用户只会当成功能没做（id 用错时的真实表现）。
         * 真没会话时点一下会把原因说出来。
         */}
        <div className="border-border/60 flex items-center justify-between gap-2 border-t pt-2.5">
          <p className="text-muted-foreground min-w-0 text-xs leading-snug">
            占用达到阈值（当前 {Math.round((compactThreshold ?? AUTO_COMPACT_THRESHOLD) * 100)}%）时
            goose 自动压缩；想立刻腾空间就手动压一次。
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-3 text-xs"
            disabled={!threadID || isRunning || isCompacting}
            title={
              !threadID
                ? '当前没有打开的会话'
                : isRunning
                  ? '这一轮还在进行中，等它结束再压缩'
                  : '把已有上下文压成摘要，释放窗口'
            }
            onClick={function () {
              if (!threadID) return
              updateCompacting(true)
              void compactThreadSession(threadID)
                .then(function () {
                  toast.success('上下文已压缩')
                })
                .catch(function (error: unknown) {
                  toast.error(error instanceof Error ? error.message : '压缩失败')
                })
                .finally(function () {
                  updateCompacting(false)
                })
            }}>
            {isCompacting ? '压缩中…' : '压缩上下文'}
          </Button>
        </div>

        {isOpen ? (
          <p className="text-muted-foreground/80 text-xs leading-relaxed">
            窗口占用来自会话统计；分段与「最占」为请求前估算（约 4 字符 ≈ 1 token）；
            「上一轮」的输入/输出/缓存命中来自 goose 的用量账本。
            {windowSource === 'preference'
              ? ' 分母取模型偏好里手动设的窗口（已覆盖 goose 目录值）。'
              : ''}
          </p>
        ) : null}
      </AsideSection>
    </div>
  )
}

export { AsideContextSection }
