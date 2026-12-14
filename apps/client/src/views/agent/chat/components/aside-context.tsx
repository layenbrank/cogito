/**
 * 右栏「详情」里的上下文卡：气泡只给一个环，明细收在这里，不再单独占一个页签。
 *
 * 这里只做数据与动作（用量快照 / goose 阈值 / 压缩 / 展开事件），版式在
 * `aside-context-view.tsx`：它是纯展示，能在窄栏里单独量尺寸。
 * 收起时只留一行安静的数字（已用 / 上限 + 剩余）；点「展开」才铺开
 * 元素 `context-breakdown` 的分段条与图例（剩余也由它算），再往下是「最占上下文」。
 * 提示词原文不对用户展示，只作为分段估算的输入。
 */
import { useAssistantLabels } from '@cogito/design/assistant/labels'
import { useAuiState } from '@assistant-ui/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

import {
  AUTO_COMPACT_RANGE,
  AUTO_COMPACT_THRESHOLD,
  compactThreadSession,
  readGooseAutoCompactThreshold,
  writeGooseAutoCompactThreshold
} from '@/features/agent/port/session'
import { findCacheHitRate, useRunMetrics } from '@/features/agent/run-metrics'
import { CONTEXT_SEGMENT_META, type ContextSegmentKey } from '@/features/agent/context-breakdown'

import { AsideContextView } from './aside-context-view'
import type { ContextUsageSummary } from './aside-context-view'
import { ThinkingEffort } from './thinking-effort'
import { subscribeAsideContext, takeAsideContextExpand } from './open-aside-context'
import { useContextUsageSnapshot } from './use-context-usage.ts'
import { useSessionThreadID } from './use-session-thread-id'

/** 段 → 色条类：复用「最占上下文」那套 tone，别在这里再抄一份颜色 */
function findTone(key: ContextSegmentKey): string {
  const meta = CONTEXT_SEGMENT_META.find(function (item) {
    return item.key === key
  })
  return meta ? meta.tone : 'bg-foreground/25'
}

/** 自动压缩阈值的可选档位：只留 0.5–0.9 的整数百分比，避免碎档 */
const COMPACT_THRESHOLD_OPTIONS = [0.5, 0.6, 0.7, 0.8, 0.9].filter(function (value) {
  return value >= AUTO_COMPACT_RANGE.min && value <= AUTO_COMPACT_RANGE.max
})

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
        {
          label: labels.contextSystem,
          tokens: breakdown.systemTokens ?? 0,
          tint: findTone('system')
        },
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

  const usage = useMemo<ContextUsageSummary | null>(
    function () {
      if (!lastUsage) return null
      return {
        inputTokens: lastUsage.inputTokens,
        outputTokens: lastUsage.outputTokens,
        cacheHitRate,
        requests: lastUsage.requests,
        compactionRequests: lastUsage.compactionRequests
      }
    },
    [lastUsage, cacheHitRate]
  )

  /**
   * 手动压一次。goose 自己会在阈值处自动压缩，但用户想立刻腾空间时没有入口。
   *
   * 「有没有会话」故意不写进 disabled：那是内存里的一次性读，读偏了按钮就永远灰着，
   * 用户只会当成功能没做（id 用错时的真实表现）。真没会话时点一下会把原因说出来。
   */
  function compactNow() {
    if (!threadID) {
      toast.error('当前没有打开的会话')
      return
    }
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
  }

  return (
    <AsideContextView
      used={used}
      max={max}
      level={level}
      isOpen={isOpen}
      onToggleOpen={function () {
        updateOpen(!isOpen)
      }}
      usage={usage}
      segments={cardSegments}
      drilldown={drilldown}
      onJumpToMessage={jumpToMessage}
      isWindowFromPreference={windowSource === 'preference'}
      compactValue={compactValue}
      compactItems={compactItems}
      compactPercent={Math.round((compactThreshold ?? AUTO_COMPACT_THRESHOLD) * 100)}
      onCompactValueChange={applyCompactThreshold}
      onCompactNow={compactNow}
      isCompacting={isCompacting}
      isCompactDisabled={isRunning || isCompacting}
      compactHint={
        !threadID ? '当前没有打开的会话' : isRunning ? '这一轮还在进行中，等它结束再压缩' : ''
      }
      thinking={<ThinkingEffort />}
      sectionRef={sectionRef}
    />
  )
}

export { AsideContextSection }
