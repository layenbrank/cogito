/**
 * 「目标轮跑完了，界面该刷新一下」的信号。
 *
 * agentd 自己驱动的轮次不进 assistant-ui 的运行时（没有前台那一轮），
 * 但它们的正文与工具卡已经由后台泵落进客户端历史。所以最省的做法是：
 * 每轮终态后广播一次，让**当前打开着的会话**重新读一遍历史 —— 用户看到的
 * 是「一段一段地出现」，而不是逐 token 流式。
 *
 * 为什么用独立的小 store 而不是直接 `aui.threads.reloadMainThread()`：
 * 泵是纯 TS（没有 React 上下文），只能发信号；谁来刷由挂载的组件决定。
 * 同一条线程的多次请求合并成一帧（`queueMicrotask`），避免一轮里刷新多次。
 */

type Listener = (threadID: string) => void

const listeners = new Set<Listener>()
const pending = new Set<string>()
let scheduled = false

function flush(): void {
  scheduled = false
  if (pending.size === 0) return
  const threads = [...pending]
  pending.clear()
  for (const threadID of threads) {
    for (const listener of Array.from(listeners)) listener(threadID)
  }
}

/** 请求刷新某条会话的消息列表（同一帧内多次请求只刷一次） */
function requestGoalRefresh(threadID: string): void {
  const id = threadID.trim()
  if (!id) return
  pending.add(id)
  if (scheduled) return
  scheduled = true
  queueMicrotask(flush)
}

function subscribeGoalRefresh(listener: Listener): () => void {
  listeners.add(listener)
  return function () {
    listeners.delete(listener)
  }
}

/** 只给测试用：清掉未派发的请求与订阅 */
function resetGoalRefresh(): void {
  pending.clear()
  listeners.clear()
  scheduled = false
}

/** 同步读有没有待刷新的会话（诊断用） */
function hasPendingGoalRefresh(): boolean {
  return pending.size > 0
}

export { hasPendingGoalRefresh, requestGoalRefresh, resetGoalRefresh, subscribeGoalRefresh }
