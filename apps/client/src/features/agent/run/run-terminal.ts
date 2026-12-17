/**
 * 每个会话**最后一次**是怎么收尾的。
 *
 * 单独一个模块的理由只有一条：写入口在 `background-turn`（所有轮次的终态都从那里过），
 * 读入口在 `composer-queue`（补发泵），而 `run-state` 又要能在新一轮开始时清掉它。
 * 三者互相 import 会形成环，所以把这张小表单独放出来。
 *
 * 语义：**队列自走泵只在 `finish` 之后自动补发**。失败 / 超时 / 中止后继续发下一条，
 * 等于把一次故障放大成两次；而且此时 goose 侧那一轮可能还在跑，下一条必然撞
 * `-32602 Invalid params`（用户实测到的那条链）。
 */

/** 一轮的收尾方式（与共享事件 `finish` / `aborted` / `error` 同构） */
type RunTerminal = 'finish' | 'aborted' | 'error'

const lastTerminal = new Map<string, RunTerminal>()

function markRunTerminal(threadID: string, kind: RunTerminal): void {
  const key = threadID.trim()
  if (!key) return
  lastTerminal.set(key, kind)
}

/** 没有记录（刚刷新、上一轮不在本进程）返回 null —— 调用方按「未知」处理 */
function readRunTerminal(threadID: string): RunTerminal | null {
  return lastTerminal.get(threadID.trim()) ?? null
}

/** 新一轮开始：上一轮的终态作废 */
function clearRunTerminal(threadID: string): void {
  lastTerminal.delete(threadID.trim())
}

/** goose 连接断开 / 测试：整表清空 */
function clearAllRunTerminals(): void {
  lastTerminal.clear()
}

export { clearAllRunTerminals, clearRunTerminal, markRunTerminal, readRunTerminal }
export type { RunTerminal }
