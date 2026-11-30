/**
 * 跨模块共享的「agent 历史端口」。
 *
 * 由 `port/thread-history` 在构建适配器时绑进来。后台轮次（目标续跑 / 隐藏执行）需要
 * 自己写历史，而它们不在 React 组件树里，拿不到 runtime 的 adapter。
 *
 * 单独一个模块是为了避免环：`hidden-turn` 与 `goal-continue` 都只依赖它，不互相依赖。
 */
import type { ChatHistoryPort } from '@cogito/chat/ports'

let port: ChatHistoryPort | null = null

function bindAgentHistoryPort(next: ChatHistoryPort | null): void {
  port = next
}

function findAgentHistoryPort(): ChatHistoryPort | null {
  return port
}

export { bindAgentHistoryPort, findAgentHistoryPort }
