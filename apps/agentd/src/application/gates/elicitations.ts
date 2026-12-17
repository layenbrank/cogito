/**
 * 结构化追问闸门（agentd 侧）：goose 的 `elicitation/create` 在这里挂住，等前端回执。
 *
 * ## 与审批的关系
 *
 * 两者机制同构（挂住 ACP 回包、按 requestId 回执、有超时、线程结束兜底），差异只在**语义**：
 *
 * | | 审批 | 追问 |
 * | --- | --- | --- |
 * | 默认结局（fail-closed） | `cancelled`（不执行那个工具） | `cancel`（放弃这次追问，让模型自己想办法） |
 * | 回执形状 | `{ optionId }` / `null` | `{ action, content? }` |
 *
 * 所以样板（waiters / 定时器 / 越权校验 / 广播）抽到 `application/gates/gate-table`，
 * 两个 hub 各自只描述「自己那种回执」。这样修一次 bug 两边都受益。
 *
 * ## 与审批一致的约定
 *
 * - **未注册处理器 = 一律 decline**：没人在听时不要让 goose 一直等；
 * - 超时 `ELICITATION_TIMEOUT_MS` 到了按 `cancel` 结案（与 UI 的「取消」同义）；
 * - 进程退出 / 线程结束必须把等待者全部结掉，否则 `session/prompt` 永不返回。
 */

import type { AgentEvent } from '@cogito/agent-protocol/events'

import type { GateStore } from '@/infrastructure/db/gate-store'
import { GateTable } from '@/application/gates/gate-table'

/** 追问只需要「写票据 + 结案」；窄接口让单测不必伪造 GateStore 的 db */
type GateStorePort = Pick<GateStore, 'insert' | 'settle'>

/** 追问最多等 5 分钟：与审批票据同值，超过就没人会回来填表了 */
export const ELICITATION_TIMEOUT_MS = 300_000

/** goose 的 `elicitation/create` 只支持 form 模式；url 模式上游尚未提供 */
interface ElicitationPayload {
  mode: 'form' | 'url'
  message: string
  /** JSON Schema（form 模式必填） */
  requestedSchema: unknown
  url?: string
}

interface ElicitationRequest extends ElicitationPayload {
  requestId: string
  threadID: string
  sessionId: string
  createdAt: number
  /** 规范追问事件（宿主侧转好，`elicitationId` 即 `requestId`） */
  event?: AgentEvent
}

/** 回执形状对齐 ACP：`accept` 带 `content`，`decline` / `cancel` 不带。 */
type ElicitationDecision =
  | { action: 'accept'; content?: Record<string, unknown> }
  | { action: 'decline' }
  | { action: 'cancel' }

interface ElicitationAskInput extends ElicitationPayload {
  threadID: string
  sessionId: string
  /** 规范追问事件模板（`elicitationId` 由闸门用 requestId 覆盖） */
  event?: AgentEvent
}

interface ElicitationEvent {
  type: 'elicitation_requested' | 'elicitation_settled'
  elicitation: ElicitationRequest
  /** `settled` 时给出回执 */
  decision?: ElicitationDecision
}

/**
 * 追问与审批的公共核在 `application/gates/gate-table`：挂住 ACP 回包、超时按取消结案、
 * 越权一律不结案。这里只描述「追问特有的部分」。
 */
class ElicitationHub {
  private readonly table: GateTable<ElicitationRequest, ElicitationDecision>
  private readonly listeners = new Set<(event: ElicitationEvent) => void>()

  constructor(options?: { onTimeout?: () => void; store?: GateStorePort | null }) {
    this.table = new GateTable<ElicitationRequest, ElicitationDecision>({
      kind: 'elicitation',
      timeoutMs: ELICITATION_TIMEOUT_MS,
      // 无人回执按 cancel 结案：与 UI 里点「取消」同义，goose 会当作「用户不填」
      toFallbackChoice: function (): ElicitationDecision {
        return { action: 'cancel' }
      },
      toStoreDecision: function (decision: ElicitationDecision): string | null {
        return decision.action
      },
      toStorePayload: function (request: ElicitationRequest): unknown {
        return {
          mode: request.mode,
          message: request.message,
          requestedSchema: request.requestedSchema,
          ...(request.url ? { url: request.url } : {}),
          ...(request.event ? { event: request.event } : {})
        }
      },
      ...(options?.store ? { store: options.store } : {}),
      ...(options?.onTimeout ? { onTimeout: options.onTimeout } : {})
    })

    this.table.onOpened(
      function (this: ElicitationHub, request: ElicitationRequest): void {
        this.publish({ type: 'elicitation_requested', elicitation: request })
      }.bind(this)
    )
    this.table.onSettled(
      function (this: ElicitationHub, request: ElicitationRequest, decision: ElicitationDecision) {
        this.publish({ type: 'elicitation_settled', elicitation: request, decision })
      }.bind(this)
    )
  }

  ask(input: ElicitationAskInput): Promise<ElicitationDecision> {
    return this.table.open(function (base) {
      const event =
        input.event && input.event.kind === 'elicitation-request'
          ? { ...input.event, elicitationId: base.requestId }
          : input.event
      return {
        requestId: base.requestId,
        threadID: input.threadID,
        sessionId: input.sessionId,
        mode: input.mode,
        message: input.message,
        requestedSchema: input.requestedSchema,
        ...(input.url ? { url: input.url } : {}),
        createdAt: base.createdAt,
        ...(event ? { event } : {})
      }
    })
  }

  settle(requestId: string, decision: ElicitationDecision): boolean {
    return this.table.settle(requestId, decision)
  }

  /** HTTP 回执专用：票据必须属于该 thread */
  settleFor(threadID: string, requestId: string, decision: ElicitationDecision): boolean {
    return this.table.settleFor(threadID, requestId, decision) === 'ok'
  }

  pending(threadID?: string): ElicitationRequest[] {
    return this.table.pending(threadID)
  }

  subscribe(listener: (event: ElicitationEvent) => void): () => void {
    this.listeners.add(listener)
    const listeners = this.listeners
    return function () {
      listeners.delete(listener)
    }
  }

  /** 线程被取消/结束时兜底 */
  cancelThread(threadID: string): void {
    this.table.cancelThread(threadID)
  }

  cancelAll(): void {
    this.table.cancelAll()
  }

  private publish(event: ElicitationEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 订阅者自己的问题不该影响追问流程
      }
    }
  }
}

export { ElicitationHub }
export type {
  ElicitationAskInput,
  ElicitationDecision,
  ElicitationEvent,
  ElicitationPayload,
  ElicitationRequest
}
