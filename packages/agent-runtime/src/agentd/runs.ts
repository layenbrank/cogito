/**
 * agentd 会话事件流的**协议层**：路径、帧判别、游标规则。
 *
 * 这里刻意只做无状态的事 —— 解析与游标，不发起请求、不重试、不管超时。
 * 「一轮运行怎么组织」在两端是不同的（client 有后台续跑与注入队列，扩展更薄），
 * 但下面三件事必须只有一份实现，否则一定会出现「client 正常、扩展叠字」这种分裂：
 *
 * 1. 帧信封：`event: run` 的 `{ seq, kind, payload }` 与 `event: sync` 的 `{ lastSeq }`；
 * 2. `sync` 的语义：它报的是**服务端已经写到这条连接上**的位置，是权威游标；
 * 3. 去重：补发与实时尾部会重叠，同一条 `seq` 只能应用一次。
 *
 * 第 2 条尤其反直觉：agentd 重启后 `seq` 从 0 重新开始，而本地游标还是上一个进程的
 * 大数字。不回退的话，新一轮的每一条事件（含 `status/settled`）都会被当成重放旧帧丢掉，
 * 界面就卡在「思考中」直到空闲超时。
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { AgentEvent } from '@cogito/agent-protocol/events'
import type { GoalStatus, GoalTask } from '@cogito/agent-protocol/goal'

import type { RunFailureKind } from './run-error'
import type { SSEFrame } from './sse'

/** 会话相关路径（`{baseUrl}` 之后的部分） */
function threadPath(threadID: string): string {
  return `/threads/${encodeURIComponent(threadID)}`
}

const AGENTD_ROUTES = {
  threads: '/threads',
  runs(threadID: string): string {
    return `${threadPath(threadID)}/runs`
  },
  events(threadID: string, after: number, epoch?: string): string {
    const base = `${threadPath(threadID)}/events?after=${after}`
    return epoch ? `${base}&epoch=${encodeURIComponent(epoch)}` : base
  },
  cancel(threadID: string): string {
    return `${threadPath(threadID)}/cancel`
  },
  /**
   * 补历史：让 agentd 把 goose 的会话历史重放成一批 `replay` 事件。
   *
   * 只在本 thread **没有活跃轮**时可用（否则 409 `run_active`）；调用方必须把失败
   * 当旁路（拿不到就重发），不能因此把这一轮弄成错误。
   */
  replay(threadID: string): string {
    return `${threadPath(threadID)}/replay`
  },
  state(threadID: string): string {
    return `${threadPath(threadID)}/state`
  },
  /** 目标状态（agentd 是真源）：GET 读快照，POST 启动 / 迁移 / 任务 / 决策幂等键 */
  goal(threadID: string): string {
    return `${threadPath(threadID)}/goal`
  },
  approval(threadID: string, requestId: string): string {
    return `${threadPath(threadID)}/approvals/${encodeURIComponent(requestId)}`
  },
  elicitation(threadID: string, requestId: string): string {
    return `${threadPath(threadID)}/elicitations/${encodeURIComponent(requestId)}`
  },
  gooseInvoke: '/goose/invoke'
} as const

/** agentd 发来的审批票据（`kind:'approval'` 的 payload） */
interface AgentdApprovalOption {
  optionId: string
  name: string
  kind: string
}

interface AgentdApprovalTicket {
  requestId: string
  threadID: string
  sessionId: string
  toolCall: unknown
  options: AgentdApprovalOption[]
  /** 宿主侧已转好的规范审批事件（缺省时客户端跳过该票据，不再解析 ACP） */
  event?: AgentEvent
}

interface AgentdApprovalPayload {
  approval: AgentdApprovalTicket
  type?: string
  optionId?: string | null
}

/** `approval_settled`：票据被**任一**客户端结案后的广播 */
interface AgentdApprovalSettledPayload {
  approval?: AgentdApprovalTicket
  optionId?: string | null
}

/** `elicitation_settled`：追问被结案后的广播 */
interface AgentdElicitationSettledPayload {
  elicitation?: { requestId?: string; sessionId?: string }
  decision?: { action?: string }
}

/** agentd 发来的结构化追问票据（`kind:'elicitation'` 的 payload） */
interface AgentdElicitationPayload {
  elicitation: {
    requestId: string
    sessionId: string
    mode?: string
    message?: string
    requestedSchema: unknown
    /** 宿主侧已转好的规范追问事件（缺省时客户端不渲染，宿主已代发 decline） */
    event?: AgentEvent
  }
}

/**
 * `goal` 帧的 payload：agentd 的 GoalStore 快照。
 *
 * 字段是 camelCase（与协议一致）；客户端拿到后只更新 read-model，不反向写状态。
 */
interface AgentdGoalRecord {
  threadID: string
  runID: string
  objective: string
  status: GoalStatus
  turnBudget: number | null
  tokenBudget: number | null
  turnsUsed: number
  tokensUsed: number
  terminationReason: string | null
  createdAt: number
  updatedAt: number
}

/** 目标动作：与 agentd `POST /threads/:id/goal` 的 `action` 一一对应 */
type AgentdGoalAction = 'start' | 'transition' | 'task' | 'decision' | 'clear'

interface AgentdGoalPayload {
  /** `start` 启动 / `transition` 状态迁移 / `task` 任务进度 / `decision` 决策幂等键 / `clear` 清空 */
  action: AgentdGoalAction
  goal: AgentdGoalRecord | null
  tasks: readonly GoalTask[]
}

/** 一轮的终态通知（`kind:'status'` 的 payload） */
interface AgentdStatusPayload {
  phase?: string
  status?: string
  message?: string
  /**
   * 这一帧属于哪一轮。
   *
   * 终态必须能对账：停止后立刻重发时，补发里会带着上一轮的 `settled`，
   * 没有 runID 就只能把它当成本轮的结束信号（「一句没出就结束」）。
   */
  runID?: string
  /**
   * agentd 的失败归因（模型/网关、工具、授权、连接）：用来决定提示去哪看。
   *
   * 用 `RunFailureKind` 而不是 `unknown`：两者本来就是同一组词
   * （`run-error.ts` 的 `isRunFailureKind` 就是收窄它用的）。
   */
  errorKind?: RunFailureKind
}

/** 一轮的 token 用量（来自 goose `usage_ledger`；拿不到时为 null） */
interface AgentdTurnUsage {
  /** 本轮上游请求数（含压缩请求） */
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** 缓存命中的输入 token（DeepSeek 的 `prompt_cache_hit_tokens`） */
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 本轮触发的压缩请求数；> 0 说明这一轮重写过上下文 */
  compactionRequests: number
  cost: number | null
}

/**
 * 每轮成本观测（`kind:'metrics'`）：system 前缀是否稳定、工具吐了多少字节、真实用量。
 *
 * 与 `status` 分开：它是**诊断数据**，不参与终态判定、不渲染成消息；旧客户端
 * 按 `ignored` 丢弃，不影响会话。
 */
interface AgentdMetricsPayload {
  systemTextBytes: number
  /** 系统提示的摘要：变了就说明请求前缀从那个点之后全失效 */
  systemTextHash: string
  promptBytes: number
  replyBytes: number
  toolCalls: number
  toolResultBytes: number
  turnMs: number
  usage: AgentdTurnUsage | null
}

/**
 * 帧的判别结果。
 *
 * `seq` 只在 `run` 帧上出现；`sync` 没有 seq，`ignored` 表示这帧与运行无关
 * （心跳、未知事件类型、别的连接的事件）。
 */
type AgentdRunFrame =
  | {
      kind: 'sync'
      lastSeq: number | null
      epoch: string | null
      minSeq: number | null
      truncated: boolean
      /**
       * 持久化降级（agentd 写库失败后落回内存）：`truncated` 说明缺段，
       * `degraded` 说明「连新事件也存不下来了」—— 前者重连可补，后者需要重启 agentd。
       * 老服务端不写这个字段，按 false 处理。
       */
      degraded: boolean
      reset: boolean
      /**
       * `sync` 时刻这个线程上正在跑的那一轮（没有就是 null）。
       *
       * 客户端「先订阅、后 POST /runs」：订阅时还不知道自己的 runID，
       * 只能靠它判断「我现在收到的终态是不是别人的」。
       */
      activeRunID: string | null
      /** 连上来之前就待处理的票据（服务端快照），客户端必须按 approval 事件同一路径处理 */
      approvals: AgentdApprovalTicket[]
      elicitations: AgentdElicitationPayload['elicitation'][]
    }
  /** `runID`：这条帧属于哪一轮；老服务端不写时为 null（按「未知归属」处理） */
  | { kind: 'update'; seq: number | null; runID: string | null; update: SessionUpdate }
  /**
   * 补历史重放（`session/load`）：形状与 `update` 相同，但语义是「覆盖」——
   * agentd 推的是每消息的**完整**文本，客户端必须按 `messageId` 替换而不是追加。
   */
  | { kind: 'replay'; seq: number | null; runID: string | null; update: SessionUpdate }
  /** 规范事件（ACP 已在宿主侧转换完成；新客户端消费它，旧 `update`/`replay` 仅兼容） */
  | { kind: 'event'; seq: number | null; runID: string | null; event: AgentEvent }
  | { kind: 'approval'; seq: number | null; runID: string | null; payload: AgentdApprovalPayload }
  | {
      kind: 'approval_settled'
      seq: number | null
      runID: string | null
      payload: AgentdApprovalSettledPayload
    }
  | { kind: 'elicitation'; seq: number | null; runID: string | null; payload: AgentdElicitationPayload }
  | {
      kind: 'elicitation_settled'
      seq: number | null
      runID: string | null
      payload: AgentdElicitationSettledPayload
    }
  | { kind: 'status'; seq: number | null; runID: string | null; payload: AgentdStatusPayload }
  | { kind: 'metrics'; seq: number | null; runID: string | null; payload: AgentdMetricsPayload }
  /** 目标状态变更（agentd 是真源）：客户端只做 read-model + 审计落库 */
  | { kind: 'goal'; seq: number | null; runID: string | null; payload: AgentdGoalPayload }
  | { kind: 'ignored' }

/** 未来新增的 `kind` 一律按 `ignored` 处理，而不是抛错：旧客户端不该被新服务端打挂 */
function isRecordLike(value: unknown): boolean {
  return typeof value === 'object' && value !== null
}

/**
 * `sync` / `ignored` 之外、载荷字段叫 `payload` 的那一族。
 *
 * `update` / `replay` 的字段叫 `update`（不是 `payload`），所以不在这族里 ——
 * 这也是本文件**没有**把整个 `switch` 改成「kind → 处理函数」映射表的原因：
 * 两族形状不同，硬统一只能靠更多断言，反而弱化了 `switch` 的逐分支形状检查。
 */
type AgentdPayloadFrameKind = Exclude<
  AgentdRunFrame['kind'],
  'sync' | 'ignored' | 'update' | 'replay' | 'event'
>

/**
 * 组装「载荷型」帧。
 *
 * 断言只出现这一处，且返回类型是 `Extract<AgentdRunFrame, { kind: K }>`：
 * 联合里没有这个 `kind` 时它会退化成 `never`，调用处立刻编译报错。
 */
function toPayloadFrame<K extends AgentdPayloadFrameKind>(
  kind: K,
  seq: number | null,
  runID: string | null,
  payload: Record<string, unknown>
): Extract<AgentdRunFrame, { kind: K }> {
  return { kind, seq, runID, payload } as Extract<AgentdRunFrame, { kind: K }>
}

function parseRunFrame(frame: SSEFrame): AgentdRunFrame {
  if (frame.event === 'sync') {
    const lastSeq = frame.data.lastSeq
    const minSeq = frame.data.minSeq
    // `as unknown[]` 是为了避开 `any[]`（`Array.isArray` 对 `unknown` 就窄化到 `any[]`），
    // 后面的 `as AgentdApprovalTicket[]` 才是真正的一次断言
    const approvals = Array.isArray(frame.data.approvals)
      ? ((frame.data.approvals as unknown[]).filter(isRecordLike) as AgentdApprovalTicket[])
      : []
    const elicitations = Array.isArray(frame.data.elicitations)
      ? ((frame.data.elicitations as unknown[]).filter(
          isRecordLike
        ) as AgentdElicitationPayload['elicitation'][])
      : []
    return {
      kind: 'sync',
      lastSeq: typeof lastSeq === 'number' ? lastSeq : null,
      epoch: typeof frame.data.epoch === 'string' ? frame.data.epoch : null,
      minSeq: typeof minSeq === 'number' ? minSeq : null,
      truncated: frame.data.truncated === true,
      degraded: frame.data.degraded === true,
      reset: frame.data.reset === true,
      activeRunID:
        typeof frame.data.activeRunID === 'string' && frame.data.activeRunID
          ? frame.data.activeRunID
          : null,
      approvals,
      elicitations
    }
  }
  if (frame.event !== 'run') return { kind: 'ignored' }

  const seq = typeof frame.data.seq === 'number' ? frame.data.seq : null
  const runID =
    typeof frame.data.runID === 'string' && frame.data.runID ? frame.data.runID : null
  const payload = (frame.data.payload ?? {}) as Record<string, unknown>

  switch (frame.data.kind) {
    // 这两族的字段名是 `update`（不是 `payload`），形状与其余帧不同
    case 'update':
    case 'replay':
      return { kind: frame.data.kind, seq, runID, update: payload as unknown as SessionUpdate }
    case 'event':
      return { kind: 'event', seq, runID, event: payload as unknown as AgentEvent }
    // 载荷型帧：形状完全一致，交给一个泛型构造器收敛（见 `toPayloadFrame`）
    case 'approval':
    case 'approval_settled':
    case 'elicitation':
    case 'elicitation_settled':
    case 'status':
    case 'goal':
    case 'metrics':
      return toPayloadFrame(frame.data.kind, seq, runID, payload)
    default:
      return { kind: 'ignored' }
  }
}

interface RunCursor {
  /** 已应用的最大 seq */
  read(): number
  /**
   * 应用 `sync` 帧：服务端权威游标，**允许回退**（agentd 重启后 seq 从 0 重来）。
   * 返回写入后的游标。
   */
  reset(lastSeq: number): number
  /** 只有严格大于已应用位置才返回 true —— 补发与实时尾部会重叠 */
  accept(seq: number): boolean
}

function createRunCursor(initial: number): RunCursor {
  let applied = initial
  return {
    read() {
      return applied
    },
    reset(lastSeq: number) {
      applied = lastSeq
      return applied
    },
    accept(seq: number) {
      if (seq <= applied) return false
      applied = seq
      return true
    }
  }
}

export { AGENTD_ROUTES, createRunCursor, parseRunFrame, threadPath }
export type {
  AgentdApprovalOption,
  AgentdApprovalPayload,
  AgentdApprovalSettledPayload,
  AgentdGoalAction,
  AgentdGoalPayload,
  AgentdGoalRecord,
  AgentdApprovalTicket,
  AgentdElicitationPayload,
  AgentdElicitationSettledPayload,
  AgentdRunFrame,
  AgentdMetricsPayload,
  AgentdTurnUsage,
  AgentdStatusPayload,
  RunCursor
}
