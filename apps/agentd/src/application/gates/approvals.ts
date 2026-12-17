/**
 * 工具审批闸门（agentd 侧）。
 *
 * ## 为什么不用 LangGraph 的 `interrupt()`
 *
 * 审批请求来自 goose 的 `session/request_permission` —— 它是在 `session/prompt` **还没返回**
 * 的时候从 goose 推上来的，而 `interrupt()` 会把当前节点整个打断、丢掉那次 `await`。
 * 一旦被打断，resume 后无法「回到原来那个 await」，只能重发 prompt —— 等于把已经算了一半
 * 的回合丢掉。所以这里的做法是 **挂住 ACP 回包**：prompt 一直等，等我们拿到用户的决定再写回。
 *
 * ## 语义
 *
 * - 无人认领（没订阅者 / 没有回执）→ 由调用方 `resolve(…, null)` 成 `cancelled`（fail-closed）；
 * - **超时也是 fail-closed**：`APPROVAL_TIMEOUT_MS` 到了没人回执，按取消结案。旧链路在渲染侧有
 *   `TICKET_TIMEOUT_MS = 300_000`，闸门搬到 agentd 后必须保留同一个值 —— 否则一个忘掉的审批
 *   会把这个线程的 ACP 回包永久悬住，而 UI 那边看起来只是「卡住了」。
 * - 判定规则本身不在这里：
 *   - 「哪些工具永远不许跑」（黑盒 shell / goose 原厂写工具）在
 *     `@cogito/agent-protocol/policy` 的 `findHardDenyLevel`；
 *   - 「这次调用该不该问用户」（只读档拒写、目标模式放行）在客户端的 `decideApproval`。
 *   本模块只负责转发 `optionId`，并在没人认领时按取消结案。
 * - 进程退出时会把所有等待者拒掉，避免 HTTP 侧永远挂起。
 */

import type { AgentEvent } from '@cogito/agent-protocol/events'

import type { GateStore } from '@/infrastructure/db/gate-store'
import type { PermissionChoice, PermissionDecision } from '@/goose/client'
import { GateTable } from '@/application/gates/gate-table'

/** 审批只需要「写票据 + 结案」；窄接口让单测不必伪造 GateStore 的 db */
type GateStorePort = Pick<GateStore, 'insert' | 'settle'>

/** 与旧渲染侧 `TICKET_TIMEOUT_MS` 对齐：审批最多等 5 分钟 */
export const APPROVAL_TIMEOUT_MS = 300_000

interface ApprovalRequest {
  requestId: string
  threadID: string
  sessionId: string
  toolCall: unknown
  options: PermissionChoice[]
  createdAt: number
  /** 规范审批事件（宿主侧已转好；旧客户端缺省时自行映射） */
  event?: AgentEvent
}

interface ApprovalEvent {
  type: 'approval_requested' | 'approval_settled'
  approval: ApprovalRequest
  /** `settled` 时给出结论：optionId 或 null（取消） */
  optionId?: string | null
}

interface ApprovalAskInput {
  threadID: string
  sessionId: string
  toolCall: unknown
  options: PermissionChoice[]
  event?: AgentEvent
}

/**
 * 审批与追问的公共核在 `application/gates/gate-table`：挂住 ACP 回包、超时按取消结案、
 * 越权一律 `not_found`。这里只描述「审批特有的部分」。
 *
 * 额外的事件广播（`approval_requested` / `approval_settled`）挂表格的 opened/settled 回调上，
 * 这样「结案」只有一条路径，不会出现「表格结了但 UI 没收到」。
 */
class ApprovalHub {
  private readonly table: GateTable<ApprovalRequest, string | null>
  private readonly listeners = new Set<(event: ApprovalEvent) => void>()

  constructor(options?: { onTimeout?: () => void; store?: GateStorePort | null }) {
    this.table = new GateTable<ApprovalRequest, string | null>({
      kind: 'approval',
      timeoutMs: APPROVAL_TIMEOUT_MS,
      toFallbackChoice: function (): string | null {
        return null
      },
      toStoreDecision: function (choice: string | null): string | null {
        return choice
      },
      toStorePayload: function (request: ApprovalRequest): unknown {
        return {
          toolCall: request.toolCall,
          options: request.options,
          ...(request.event ? { event: request.event } : {})
        }
      },
      isAllowedChoice: function (request: ApprovalRequest, choice: string | null): boolean {
        if (choice === null) return true
        return request.options.some(function (option) {
          return option.optionId === choice
        })
      },
      ...(options?.store ? { store: options.store } : {}),
      ...(options?.onTimeout ? { onTimeout: options.onTimeout } : {})
    })

    this.table.onOpened(
      function (this: ApprovalHub, request: ApprovalRequest): void {
        this.publish({ type: 'approval_requested', approval: request })
      }.bind(this)
    )
    this.table.onSettled(
      function (this: ApprovalHub, request: ApprovalRequest, choice: string | null): void {
        this.publish({ type: 'approval_settled', approval: request, optionId: choice })
      }.bind(this)
    )
  }

  ask(input: ApprovalAskInput): Promise<PermissionDecision> {
    return this.table
      .open(function (base) {
        return {
          requestId: base.requestId,
          threadID: input.threadID,
          sessionId: input.sessionId,
          toolCall: input.toolCall,
          options: input.options,
          createdAt: base.createdAt,
          ...(input.event ? { event: input.event } : {})
        }
      })
      .then(function (choice) {
        // null = 取消/超时：ACP 侧按「拒绝」处理（fail-closed）
        return choice === null ? null : { optionId: choice }
      })
  }

  /** 用户回执；`optionId=null` 表示拒绝/取消。返回 false 表示这条已经结案或不存在。 */
  settle(requestId: string, optionId: string | null): boolean {
    return this.table.settle(requestId, optionId)
  }

  /**
   * HTTP 回执专用：校验票据属于该 thread、optionId 在可选集合内，再幂等结案。
   * 不返回具体原因（防止跨线程探测），只给 ok / not_found / invalid_option。
   */
  settleFor(
    threadID: string,
    requestId: string,
    optionId: string | null
  ): 'ok' | 'not_found' | 'invalid_option' {
    return this.table.settleFor(threadID, requestId, optionId)
  }

  pending(threadID?: string): ApprovalRequest[] {
    return this.table.pending(threadID)
  }

  pendingOf(sessionId: string): ApprovalRequest | undefined {
    return this.table.findOfSession(sessionId)
  }

  subscribe(listener: (event: ApprovalEvent) => void): () => void {
    this.listeners.add(listener)
    const listeners = this.listeners
    return function () {
      listeners.delete(listener)
    }
  }

  /** 线程被取消/结束时兜底：把它的等待者全部按取消结掉 */
  cancelThread(threadID: string): void {
    this.table.cancelThread(threadID)
  }

  cancelAll(): void {
    this.table.cancelAll()
  }

  private publish(event: ApprovalEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 订阅者自己的问题不该影响审批流程
      }
    }
  }
}

export { ApprovalHub }
export type { ApprovalAskInput, ApprovalEvent, ApprovalRequest }
