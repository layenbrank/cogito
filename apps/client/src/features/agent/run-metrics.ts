/**
 * 最近一轮的**真实**成本画像（按线程）。
 *
 * 数据来自 agentd 的 `metrics` 事件：system 前缀哈希、工具输出字节、耗时，以及从 goose
 * `usage_ledger` 读到的 input/output/cache token。它不是「估算」——ACP 的 `usage_update`
 * 只给上下文占用，这里补的是「这一轮到底花了多少」。
 *
 * 与 `sent-system-text` 同构：模块级 Map + 订阅，组件用 `useRunMetrics` 读。
 * 上限 200：内联 / 子代理这些一次性线程也会登记，别让表无限长大。
 */
import { useSyncExternalStore } from 'react'

import type { AgentdMetricsPayload, AgentdTurnUsage } from '@cogito/agent-runtime/agentd/runs'

const MAX_ENTRIES = 200

interface RunMetricsSnapshot {
  payload: AgentdMetricsPayload
  at: number
}

const byThread = new Map<string, RunMetricsSnapshot>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

/** 同一轮重放时 `usage` 是新对象：按值比较，否则去重永远不命中 */
function sameUsage(a: AgentdTurnUsage | null, b: AgentdTurnUsage | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.requests === b.requests &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.totalTokens === b.totalTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.cacheWriteTokens === b.cacheWriteTokens &&
    a.compactionRequests === b.compactionRequests &&
    a.cost === b.cost
  )
}

/** 登记一轮结束后的成本画像；重复的同一份（重放）不重复通知 */
function recordRunMetrics(threadID: string, payload: AgentdMetricsPayload): void {
  const key = threadID.trim()
  if (!key) return
  const previous = byThread.get(key)
  if (
    previous &&
    previous.payload.systemTextHash === payload.systemTextHash &&
    previous.payload.turnMs === payload.turnMs &&
    sameUsage(previous.payload.usage, payload.usage)
  ) {
    return
  }
  byThread.delete(key)
  byThread.set(key, { payload, at: Date.now() })
  while (byThread.size > MAX_ENTRIES) {
    const oldest = byThread.keys().next().value
    if (oldest === undefined) break
    byThread.delete(oldest)
  }
  notify()
}

function readRunMetrics(threadID: string): RunMetricsSnapshot | null {
  return byThread.get(threadID.trim()) ?? null
}

function forgetRunMetrics(threadID: string): void {
  if (byThread.delete(threadID.trim())) notify()
}

function subscribeRunMetrics(listener: () => void): () => void {
  listeners.add(listener)
  return function () {
    listeners.delete(listener)
  }
}

function clearRunMetrics(): void {
  byThread.clear()
  notify()
}

/**
 * 缓存命中率（命中 token / 输入 token）。
 *
 * DeepSeek 的 `prompt_tokens` 本身等于 hit + miss，所以分母直接用 `inputTokens`；
 * 没有上报或为 0 时返回 `null`（不是 0% —— 那会被误读成「一次都没命中」）。
 */
function findCacheHitRate(usage: AgentdTurnUsage | null | undefined): number | null {
  if (!usage || usage.inputTokens <= 0) return null
  return usage.cacheReadTokens / usage.inputTokens
}

/** 订阅某个线程最近一轮的成本画像；没有时返回 `null`。 */
function useRunMetrics(threadID: string | null | undefined): RunMetricsSnapshot | null {
  const key = threadID?.trim() ?? ''
  return useSyncExternalStore(
    subscribeRunMetrics,
    function () {
      return key ? (byThread.get(key) ?? null) : null
    },
    function () {
      return null
    }
  )
}

export {
  clearRunMetrics,
  findCacheHitRate,
  forgetRunMetrics,
  readRunMetrics,
  recordRunMetrics,
  subscribeRunMetrics,
  useRunMetrics
}
export type { RunMetricsSnapshot }
