/**
 * 编排图的状态与入参。这里只有形状，没有会话、权限或回合逻辑。
 */

import { Annotation } from '@langchain/langgraph'
import type { BaseCheckpointSaver } from '@langchain/langgraph'
import type { ApprovalPolicyContext } from '@cogito/agent-protocol/policy'

import type { ApprovalHub } from '@/application/gates/approvals'
import type { ElicitationHub } from '@/application/gates/elicitations'
import type { EventHub } from '@/application/events/hub'
import type { GooseAcpClient } from '@/goose/client'
import type { GooseSupervisor } from '@/goose/supervisor'
import type { BoundedKeySet } from '@/domain/bounded'
import type { Metrics } from '@/infrastructure/observability/observability'
import type { TaskStore } from '@/infrastructure/db/task-store'

const OrchestrationState = Annotation.Root({
  /** 客户端 `agent_session.id` */
  threadID: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return ''
    }
  }),
  /** 工作区绝对路径（`session/new` 的 cwd） */
  cwd: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return process.cwd()
    }
  }),
  /** 用户这一轮的消息 */
  prompt: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return ''
    }
  }),
  /** goose 这一轮产出的正文（增量拼好） */
  reply: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return ''
    }
  }),
  /** goose 会话 id：跨轮复用，goose 重启后失效（节点会重开一次） */
  sessionId: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return ''
    }
  }),
  /**
   * 本轮要用的会话权限档（`auto` / `approve` / `smart_approve` / `chat`）。
   *
   * 空串 = 沿用 goose 自己的当前档。前端每轮都会传（审批是安全闸门，不能靠默认值），
   * 这里只是不把它写进 checkpoint —— 档位属于「这次调用」而不是「这个会话的历史」。
   */
  mode: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return ''
    }
  }),
  /**
   * `session/new` 的 MCP 服务器（cogito-mcp / corex 等）。
   *
   * 只在**建会话**时生效；会话复用时必须与上次一致，否则工具面会静默地少一批
   * （goose 不会因为 mcpServers 变了而重挂）。前端总是全量给出，这里不合并。
   */
  mcpServers: Annotation<readonly unknown[]>({
    reducer: function (_prev, next) {
      return next
    },
    default: function (): readonly unknown[] {
      return []
    }
  }),
  /**
   * 建会话那一刻用的 MCP 配置指纹（见 `service/session.ts` 的 `fingerprintSession`）。
   *
   * 必须有它才能判断「当前这轮的 MCP 配置和会话实际挂的一致吗」：桥地址是内核随机端口，
   * app 一重启就换，而复用旧会话不会重挂 MCP —— `cogito-mcp` 会去连一个没人监听的端口，
   * 日志里留一行「桥不可达 … os error 10061」，前端看到的是整个本地工具面消失。
   */
  mcpFingerprint: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return ''
    }
  }),
  /**
   * 附加到会话上的系统提示（`append` 模式，key=`cogito`）。
   *
   * 必须由 agentd 写：session 是在它内部建的，前端拿不到「刚建好」那个时机。
   */
  systemText: Annotation<string>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return ''
    }
  }),
  /**
   * 本轮审批上下文（不传 = 旧客户端，宿主不做自动判定，把票据推给 UI）。
   * 属于「这次调用」而不是会话历史。
   */
  policy: Annotation<ApprovalPolicyContext | null>({
    reducer: function (_prev, next) {
      return next
    },
    default: function () {
      return null
    }
  })
})

/** 一轮的结果：正文 + 实际用的 sessionId（首轮新建时要写回 state）。 */
interface TurnResult {
  reply: string
  sessionID: string
  /** 本次建会话用的 MCP 指纹；复用会话时原样带回 */
  mcpFingerprint: string
}

/**
 * 图只需要宿主的这五件事。窄接口（而非 class 本身）让单测可以手写 fake ——
 * class 带私有字段时，结构化赋值会要求连 `options`/`activeClient` 一起伪造。
 */
type GooseSupervisorPort = Pick<GooseSupervisor, 'start' | 'stop' | 'restart' | 'client' | 'snapshot'>

/** 依赖多了就不该再堆位置参数（`compileGooseGraph(a, b, c, d)` 可读性为零）。 */
interface GooseGraphOptions {
  supervisor: GooseSupervisorPort
  checkpointer?: BaseCheckpointSaver
  approvals?: ApprovalHub
  /** 结构化追问（`elicitation/create`）：与审批同构，但回执形状不同 */
  elicitations?: ElicitationHub
  /** 把 goose 的 `session/update` 原样送去 `/threads/:id/events` */
  events?: EventHub
  /**
   * 结构化日志（`AGENTD_EVENT`）：工具调用**发生在 goose 内部**，agentd 只在
   * update 流里看得见它。不在这里记，日志里就只剩「这一轮失败了」这一句话。
   */
  logEvent?: ((name: string, fields?: Record<string, unknown>) => void) | null
  /** 计数器（工具成败）；为 null 时只是不计数 */
  metrics?: Metrics | null
  /** session 一建立/被复用就登记：agentd 的取消路径要在 checkpoint 落盘前拿到它 */
  onSession?: (threadID: string, sessionId: string) => void
  /**
   * goose 的数据根（`GOOSE_PATH_ROOT`）。给了才读 `usage_ledger`；CI / 单测不配就不读。
   */
  goosePathRoot?: string | null
  /**
   * 线程任务状态。给了就把快照渲染进本轮系统提示：
   * 模型每轮都看到「目标 / 待办 / 计划」，不需要客户端另发一段消息。
   */
  tasks?: TaskStore | null
}

interface GooseSessionReuse {
  sessionId: string
  storedFingerprint: string
  nextFingerprint: string
}

interface OpenGooseSessionInput {
  client: Pick<GooseAcpClient, 'newSession'>
  cwd: string
  mcpServers: readonly unknown[]
}

interface OpenedGooseSession {
  sessionId: string
  mcpFingerprint: string
}

interface SyncHardDenyInput {
  client: Pick<GooseAcpClient, 'request'>
  sessionId: string
  /**
   * 已同步过的 goose 会话。
   *
   * 键是 goose 的 session id：goose 重启后会话消失，重开时 id 会变，缓存自然失效。
   * 淘汰后只是下一轮再发一次 `never_allow`（幂等），不会丢安全约束。
   */
  synced: BoundedKeySet
  /** 日志里的线程；没登记过就缺这格（JSON 会丢掉 undefined） */
  threadID?: string
  logEvent?: ((name: string, fields?: Record<string, unknown>) => void) | null
}

interface TextChunk {
  type?: string
  text?: string
}

interface TurnRunResult {
  reply: string
  /** 本轮模型发起的工具调用次数 */
  toolCalls: number
  /** 工具终态负载的原始字节数（近似「进了上下文多少」） */
  toolResultBytes: number
  durationMs: number
  /** 本轮开始的毫秒时间：用来从 goose 用量账本里圈出这一轮 */
  startedAtMs: number
}

type TurnLog = (name: string, fields?: Record<string, unknown>) => void

interface RunTurnInput {
  client: GooseAcpClient
  sessionId: string
  prompt: string
  threadID: string
  runID?: string
  events?: Pick<EventHub, 'emit'> | null
  logEvent?: TurnLog | null
  metrics?: Metrics | null
}

interface RunMetricsInput {
  threadID: string
  runID?: string
  sessionId: string
  systemText: string
  prompt: string
  turn: TurnRunResult
  goosePathRoot: string | null
  events?: Pick<EventHub, 'emit'> | null
  logEvent?: TurnLog | null
}

/** 属于单次调用或完整转录的通道：只参与本轮执行，不进入 checkpoint。 */
const VOLATILE_CHECKPOINT_CHANNELS = ['prompt', 'reply', 'systemText', 'mode', 'policy'] as const

export { OrchestrationState, VOLATILE_CHECKPOINT_CHANNELS }
export type {
  GooseGraphOptions,
  GooseSessionReuse,
  GooseSupervisorPort,
  OpenedGooseSession,
  OpenGooseSessionInput,
  RunMetricsInput,
  RunTurnInput,
  SyncHardDenyInput,
  TextChunk,
  TurnLog,
  TurnResult,
  TurnRunResult
}
