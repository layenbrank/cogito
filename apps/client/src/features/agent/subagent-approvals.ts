/**
 * 子会话的审批请求**提升到父会话**排队，等用户拍板。
 *
 * 为什么需要这一层：子会话没人盯着审批卡，所以 `subagent.ts` 原本对写工具一律拒绝 ——
 * 于是「让子任务跑一遍测试」「让它改一处小文件」这类最正常的并行活直接不可用。
 * 但反过来悄悄放行，等于替用户做了决定。正确做法是第三条路：把请求交回**用户**，
 * 只是把它显示在父会话里（子会话自己的消息流里那张卡，用户不点进去就看不见）。
 *
 * 职责边界：
 * - 本模块只管「排队 / 等 / 拍板」，不碰 ACP：回执仍由 `subagent.ts` 调
 *   `respondToApproval` 发出（所有票据回执只有一个出口）。
 * - 超时按**拒绝**收尾：宁可让子任务少做一步，也不要让它的回合永远挂着。
 */

/** 一条等在父会话里的子任务审批 */
export interface SubagentApproval {
  /** 与 ACP 票据同一个 id：回执靠它定位 */
  toolCallId: string
  /** 子会话 id（回执落在这一条线程上） */
  threadID: string
  jobID: string
  jobTitle: string
  toolName: string
  /** 工具参数原文：卡片自己决定怎么显示（命令 / 路径 / 标题） */
  input: unknown
  createdAt: number
}

interface Waiter {
  request: SubagentApproval
  settle: (approved: boolean) => void
}

const waiters = new Map<string, Waiter>()
const listeners = new Set<() => void>()
/** `useSyncExternalStore` 要求快照稳定：只在真正变化时换引用 */
let snapshot: readonly SubagentApproval[] = []

function publish(): void {
  snapshot = Array.from(waiters.values())
    .map(function (waiter) {
      return waiter.request
    })
    .sort(function (left, right) {
      return left.createdAt - right.createdAt
    })
  for (const listener of listeners) {
    listener()
  }
}

function listSubagentApprovals(): readonly SubagentApproval[] {
  return snapshot
}

function subscribeSubagentApprovals(listener: () => void): () => void {
  listeners.add(listener)
  return function () {
    listeners.delete(listener)
  }
}

/**
 * 等用户对一条子任务审批拍板。超时返回 `false`（拒绝）。
 *
 * `settleSubagentApproval` 与超时谁先到算谁，后到的直接丢弃 —— 用户连点两次、
 * 或者卡片刚消失就被点，都不该让回执发两遍。
 */
function waitForSubagentApproval(
  request: SubagentApproval,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  return new Promise<boolean>(function (resolve) {
    let done = false
    let timer: ReturnType<typeof setTimeout> | null = null

    function settle(approved: boolean): void {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      waiters.delete(request.toolCallId)
      publish()
      resolve(approved)
    }

    // 回合被取消（用户点了停止 / 父会话被抢占）：立即按拒约收尾，
    // 否则生成器会挂在这次 await 上，直到超时才继续读流。
    function onAbort(): void {
      settle(false)
    }

    timer = setTimeout(function () {
      settle(false)
    }, Math.max(1, timeoutMs))
    if (signal?.aborted) settle(false)
    else signal?.addEventListener('abort', onAbort, { once: true })
    waiters.set(request.toolCallId, { request, settle })
    publish()
  })
}

/**
 * 用户在卡片上拍了板。找不到（已超时 / 已在别处答过）返回 `false`，
 * 调用方据此不必再发回执。
 */
function settleSubagentApproval(toolCallId: string, approved: boolean): boolean {
  const waiter = waiters.get(toolCallId)
  if (!waiter) return false
  waiter.settle(approved)
  return true
}

/**
 * 子会话收尾时清掉它剩下的请求，一律按拒绝收尾。
 *
 * 不清的后果：卡片留在屏幕上，点下去等的是一个已经结束的票据（用户看到
 * 「点了没反应」），而且下一次同 id 的票据会被这条陈旧记录挡住。
 */
function clearSubagentApprovals(threadID: string): void {
  const stale = Array.from(waiters.values()).filter(function (waiter) {
    return waiter.request.threadID === threadID
  })
  for (const waiter of stale) {
    waiter.settle(false)
  }
}

/** 只测试用：清空队列（不触发任何 waiter 的回执） */
function resetSubagentApprovalsForTests(): void {
  waiters.clear()
  publish()
}

export {
  clearSubagentApprovals,
  listSubagentApprovals,
  resetSubagentApprovalsForTests,
  settleSubagentApproval,
  subscribeSubagentApprovals,
  waitForSubagentApproval
}
