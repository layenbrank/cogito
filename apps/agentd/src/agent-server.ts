/**
 * Agent Protocol 的最小自托管实现（`/threads`、`/threads/:id/state`、`/threads/:id/runs/stream`）。
 *
 * ## 为什么自写（替代 `@skein-js/*`）
 *
 * `@skein-js/server-kit` 的传递依赖 `@langchain/langgraph-ui` 含 top-level await，
 * 与 SEA 只执行 CJS 入口互斥（详见 ADR §6.1 与 `.cogito/plans/findings.md` §9.1）。
 * `@langchain/langgraph` 本身可以正常 CJS 打包，所以只自写协议壳。
 *
 * ## 兼容目标
 *
 * 形状对齐 `@langchain/langgraph-sdk` 的 `Client`：`threads.create()`、`runs.stream()`、
 * `threads.getState()`。不是完整 Agent Protocol（assistants/store/cron 都没有），
 * 只覆盖桌面端真正要用的面；SDK 兼容性由 `agent-server.sdk.test.ts` 守着。
 */

import { randomUUID } from 'node:crypto'

import type { Express, Response } from 'express'
import type { Logger } from 'pino'

import type { ApprovalHub } from '@/application/gates/approvals'
import type { ElicitationHub } from '@/application/gates/elicitations'
import type { EventHub } from '@/application/events/hub'
import { disposeAgentModules, mountAgentModules } from '@/application/module'
import type { AgentModule } from '@/application/module'
import type { GoalStore } from '@/infrastructure/db/goal-store'
import type { TaskStore } from '@/infrastructure/db/task-store'
import { GoalLoop } from '@/goal/runner'
import { GoalTurn } from '@/application/goal/goal-turn'
import { RunRegistry } from '@/application/runs/run-registry'
import type { RunLease } from '@/application/runs/run-registry'
import { RunService } from '@/application/runs/run-service'
import type {
  RunOutcome,
  ThreadSessionStatePort,
  TurnEnginePort
} from '@/application/runs/run-service'
import { SSEConnections } from '@/application/events/sse-connections'
import { EventStream } from '@/application/events/event-stream'
import { ReplayService } from '@/application/events/replay-service'
import { sendError } from '@/http/errors'
import { toReadClientID, toReadRunID, toReadTakeover } from '@/http/request'
import { ThreadRegistry } from '@/application/threads/thread-registry'
import type { ThreadRecord } from '@/application/threads/thread-registry'
import { runInBackground } from '@/http/middleware/background'
import { mountGooseRoutes } from '@/http/routes/goose'
import { mountGateRoutes } from '@/http/routes/gates'
import { mountBrowserRoutes } from '@/http/routes/browser'
import { mountThreadRoutes } from '@/http/routes/threads'
import { mountGoalRoutes } from '@/http/routes/goal'
import { mountTaskRoutes } from '@/http/routes/tasks'
import { mountSubagentRoutes } from '@/http/routes/subagents'
import { mountWorkflowRoutes } from '@/http/routes/workflows'
import { mountRunRoutes } from '@/http/routes/runs'
import { PlanGateWorkflow } from '@/application/workflows/plan-gate'
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint'
import { mountEventRoutes } from '@/http/routes/events'
import { childLogger } from '@/infrastructure/observability/logger'
import type { Metrics } from '@/infrastructure/observability/observability'
import type { SessionRegistry } from '@/application/threads/session-registry'
import type { McpServerInput } from '@/domain/validation'

const GRAPH_NAME = 'agent'

/**
 * LangGraph 编译产物我们只用两个方法，且**不 import 它的类型**（保持协议层解耦）。
 * 用方法语法（而非属性函数）让参数按双变处理，避免为了一个 `streamMode` 字面量
 * 把 graph 的类型参数抄一遍。
 */
interface CompiledGraphLike {
  stream(input: unknown, options: unknown): Promise<AsyncIterable<unknown>>
  getState?(options: unknown): Promise<unknown>
}

interface AgentServerOptions {
  graph: CompiledGraphLike
  graphName?: string
  /**
   * goose 的查询面（P4-a）。
   *
   * 不直接 import supervisor：协议层只认「能按 ACP 方法名发请求」这一件事，
   * 生命周期属于 `goose/supervisor.ts`。为 null 时这些路由返回 503（未就绪）。
   */
  goose?: GooseQueryPort | null
  /** 工具审批闸门；为 null 时 `/threads/:id/approvals` 一律 503 */
  approvals?: ApprovalHub | null
  /** 结构化追问闸门；为 null 时 `/threads/:id/elicitations` 一律 503 */
  elicitations?: ElicitationHub | null
  /** 会话事件流（`session/update` 与审批）；为 null 时 `/threads/:id/events` 一律 503 */
  events?: EventHub | null
  /** 单轮执行引擎（无 LangGraph）；生产装配提供，缺省保留图路径 */
  engine?: TurnEnginePort | null
  /** 无 checkpoint 时的会话绑定存储 */
  sessionState?: ThreadSessionStatePort | null
  /** 外层工作流 checkpointer（两轮之间人工闸门）；缺省用内存 */
  workflowCheckpointer?: BaseCheckpointSaver | null
  /** 计数器（runs / approvals / sse）；为 null 时只是不计数，行为不变 */
  metrics?: Metrics | null
  /** 结构化日志（`AGENTD_EVENT` 一行一条）；为 null 时退化成不打 */
  logEvent?: ((name: string, fields?: Record<string, unknown>) => void) | null
  /** 进程级日志器（Phase 3 由容器注入；缺省时用同配置的子日志器） */
  logger?: Logger | null
  /** thread → goose session 的内存登记（取消路径要在 checkpoint 落盘前拿到 sessionId） */
  sessions?: SessionRegistry | null
  /** 目标状态真源（agentd）；为 null 时 `/threads/:id/goal` 一律 503 */
  goals?: GoalStore | null
  /** 线程任务状态（todo / plan）：为 null 时 `/threads/:id/tasks` 一律 503 */
  tasks?: TaskStore | null
  /**
   * 是否自动驱动目标（默认开）。
   *
   * 关掉之后 `/goal` 只维护状态机、不开 turn：协议层单测要验「状态迁移 / 回包 / 广播」，
   * 自驱会抢先把目标推进到 paused，把断言变成时序竞态。
   */
  autoDriveGoals?: boolean
  /** 信任边界：工作区根与 MCP 命令白名单；缺省时只校验存在性与绝对路径 */
  validation?: {
    allowedRoots: readonly string[]
    mcpAllowedCommands: readonly string[]
    allowBareMcpCommand: boolean
    allowArbitraryMcpCommand: boolean
  } | null
}

interface GooseQueryPort {
  request(method: string, params?: unknown): Promise<unknown>
  cancel(sessionId: string): Promise<void>
  /**
   * 订阅 `session/update`（补历史要用：`session/load` 的重放是**通知**，没人监听就丢了）。
   * 不实现时 `/threads/:id/replay` 一律 503。
   */
  onSessionUpdate?: (listener: (sessionId: string, update: unknown) => void) => () => void
}

interface AgentServer {
  readonly name: string
  mount(app: Express): void
  graphs(): readonly string[]
  /** 关停时先断开长驻 SSE，否则 `server.close()` 永远等不到回调 */
  closeConnections(): void
  stop(): Promise<void>
}

/** 抢占旧轮时等它落地的上限已随编排搬进 `application/runs/run-service`。 */

function nowIso(): string {
  return new Date().toISOString()
}

function assembleAgentServer(options: AgentServerOptions): AgentServer {
  const graphName = options.graphName ?? GRAPH_NAME
  /** 后台任务与兜底错误中间件共用；容器注入时可挂 threadID/runID bindings */
  const logger = options.logger ?? childLogger({ module: 'agent-server' })
  /**
   * 写者租约 + 轮次号。
   *
   * 以前是 `activeRuns` + `runRevisions` 两个 Map，且「检查」与「登记」之间隔着
   * `normalizeRunInput` 的 `await` —— 两个并发请求都能通过检查，最后互相覆盖，
   * 同一 thread 上跑起两条图。现在判定与登记在 `claim()` 里同步完成。
   */
  const runRegistry = new RunRegistry()
  const sessions = options.sessions ?? null
  const goals = options.goals ?? null
  const tasks = options.tasks ?? null
  const limits = options.validation ?? null
  /** 长驻 SSE 连接：关停时主动结束，`server.close()` 才有机会回调 */
  const connections = new SSEConnections()
  const approvals = options.approvals ?? null
  const elicitations = options.elicitations ?? null
  const events = options.events ?? null
  const metrics = options.metrics ?? null
  const logEvent = options.logEvent ?? null
  /** 补历史：只在事件日志淘汰后需要，编排与失败语义在 `application/events/replay-service` */
  const replayService = new ReplayService({
    events,
    registry: runRegistry,
    goose: options.goose ?? null,
    readConfig: toReadReplayConfig,
    logEvent
  })

  /**
   * 线程登记表（可淘汰的缓存）。
   *
   * 两种线程不能动：有活跃轮的、目标在驱动中的 —— 淘汰后 `/threads/:id/*` 会突然 404。
   * 淘汰时顺带清掉派生状态（session 登记、revision 表）。
   *
   * 注意：`isBusy` 引用 `goalLoop`（下面才创建）。闭包在**请求到来时**才求值，
   * 那时装配已完成，所以不存在 TDZ 问题。
   */
  const threads = new ThreadRegistry({
    isBusy: function (threadID: string): boolean {
      return Boolean(runRegistry.find(threadID)) || goalLoop?.isDriving(threadID) === true
    },
    onEvict: function (threadID: string): void {
      sessions?.forgetThread(threadID)
      // revision 表也要跟着收：以前线程被淘汰后这个键永远留着（长跑进程单调增长）
      runRegistry.forget(threadID)
    }
  })

  /**
   * 轮次编排：收尾语义只有一份（见 `application/runs/run-service`）。
   *
   * 这里注入的都是「本进程认识的依赖」：谁管线程、谁管票据。编排层不需要知道
   * HTTP 的形状，所以三条入口（202 后台跑 / SSE 流式 / 目标自驱）共用它。
   */
  const runService = new RunService({
    graph: options.graph,
    engine: options.engine ?? null,
    sessionState: options.sessionState ?? null,
    graphName,
    registry: runRegistry,
    events,
    metrics,
    logEvent,
    // 取消 / 抢占都要打 ACP cancel（长工具只有它能真正收住）
    goose: options.goose ?? null,
    sessions,
    limits,
    touchThread: function (threadID: string): void {
      threads.touch(threadID)
    },
    cancelOpenGates: function (threadID: string): void {
      approvals?.cancelThread(threadID)
      elicitations?.cancelThread(threadID)
    }
  })

  /** 目标轮次：走的是 `runService.execute`，与用户手发的一轮同一条路径 */
  const goalTurn = new GoalTurn({
    registry: runRegistry,
    execute: function (
      lease: RunLease,
      payload: unknown,
      onChunk?: (mode: string, value: unknown) => void
    ): Promise<RunOutcome> {
      return runService.execute(lease, payload, onChunk)
    }
  })

  /**
   * 目标驱动循环（`/goal {action:'start'}` 之后 agentd 自己连续跑多轮）。
   *
   * 每一轮都走 `goalTurn.run` → `runService.execute`，因此写者租约、事件流、
   * 审批闸门、会话复用与用户手发的一轮**完全同一条路径**。
   */
  const goalLoop: GoalLoop | null =
    goals && options.autoDriveGoals !== false
      ? new GoalLoop({
          goals,
          turn: goalTurn.run,
          readReply: goalTurn.readLastReply,
          emit: function (threadID: string, action: string): void {
            if (goals) broadcastGoal(goals, threadID, action)
          },
          logEvent
        })
      : null

  /** 事件流的连接编排（顺序规则见 `application/events/event-stream`） */
  const eventStream = events
    ? new EventStream({
        events,
        registry: runRegistry,
        pendingApprovals: function (threadID: string) {
          return approvals ? approvals.pending(threadID) : []
        },
        pendingElicitations: function (threadID: string) {
          return elicitations ? elicitations.pending(threadID) : []
        },
        metrics,
        logEvent
      })
    : null

  // 审批与追问都汇进同一条流：前端只消费 `/threads/:id/events` 一个通道
  approvals?.subscribe(function (event) {
    if (event.type === 'approval_requested') metrics?.inc('approvals.requested')
    else metrics?.inc('approvals.settled')
    logEvent?.('approval', {
      threadID: event.approval.threadID,
      status: event.type === 'approval_settled' ? 'settled' : 'requested',
      gooseSessionId: event.approval.sessionId
    })
    events?.emit(
      event.approval.threadID,
      event.type === 'approval_requested' ? 'approval' : 'approval_settled',
      event
    )
  })
  elicitations?.subscribe(function (event) {
    if (event.type === 'elicitation_requested') metrics?.inc('elicitations.requested')
    else metrics?.inc('elicitations.settled')
    logEvent?.('elicitation', {
      threadID: event.elicitation.threadID,
      status: event.type === 'elicitation_settled' ? 'settled' : 'requested',
      gooseSessionId: event.elicitation.sessionId
    })
    events?.emit(
      event.elicitation.threadID,
      event.type === 'elicitation_requested' ? 'elicitation' : 'elicitation_settled',
      event
    )
  })

  /** 目标变更统一广播 `goal` 帧（自驱循环用；HTTP 回包由 `http/routes/goal` 负责） */
  function broadcastGoal(store: GoalStore, threadID: string, action: string): void {
    const snapshot = store.read(threadID)
    events?.emit(threadID, 'goal', {
      action,
      goal: snapshot.goal,
      tasks: snapshot.tasks
    })
    logEvent?.('goal', {
      threadID,
      action,
      status: snapshot.goal?.status ?? 'none'
    })
  }

  /**
   * 停掉目标驱动，并把在飞的那一轮掐掉。
   *
   * 只中止**当前登记的那一轮**：目标循环是串行的，它的 turn 一定是 active 的那条；
   * 如果没有 active 或目标根本没在驱动，就只清标志，不动别人的轮次。
   */
  function interruptGoalLoop(threadID: string): void {
    if (!goalLoop || !goalLoop.isDriving(threadID)) return
    goalLoop.stop(threadID)
    runRegistry.find(threadID)?.controller.abort()
  }

  /**
   * 取已登记的线程；没登记返回 null（HTTP 层据此回 404）。
   *
   * 名字里的 ensure 是「后续 `/threads/:id/*` 能按它归属」，**不会**新建线程：
   * 建线程只有一个入口 —— `POST /threads` 的幂等 upsert。
   */
  function ensureThread(threadID: string): ThreadRecord | null {
    return threads.find(threadID)
  }

  /**
   * 补历史用的运行配置：goose 会话 id + 该会话创建时的 cwd / MCP 名单。
   *
   * `mcpServers` 必须用**会话创建时那一份**（空数组在 goose 侧表示「不改」）：
   * 自己重新推导会把「本轮 `withTools=false`」的会话悄悄挂回全部工具。
   */
  async function toReadReplayConfig(threadID: string): Promise<{
    sessionID: string
    cwd: string
    MCPServers: readonly McpServerInput[]
  } | null> {
    if (!options.graph.getState) return null
    const remembered = sessions?.find(threadID) ?? ''
    try {
      const state = (await options.graph.getState({
        configurable: { thread_id: threadID }
      })) as { values?: Record<string, unknown> } | undefined
      const values = state?.values ?? {}
      const sessionID =
        typeof values.sessionId === 'string' && values.sessionId ? values.sessionId : remembered
      const cwd = typeof values.cwd === 'string' ? values.cwd : ''
      if (!sessionID || !cwd) return null
      const MCPServers = Array.isArray(values.mcpServers)
        ? (values.mcpServers as McpServerInput[])
        : []
      return { sessionID, cwd, MCPServers }
    } catch (error) {
      // 读不到状态 = 这个 thread 还没有 checkpoint；补不了历史，让调用方按「无会话」处理
      logger.warn({ err: error, threadID }, '读取补历史所需状态失败')
      return null
    }
  }

  /** 409 的统一形状：客户端靠 `code` 字段分支，不用去解析文案 */
  function rejectWriterLease(res: Response, holder: RunLease): void {
    metrics?.inc('runs.lease_conflicts')
    // 以前这里把 `holder.runID` 写进 `threadID` 字段（按线程过滤会漏）
    logEvent?.('run.lease_conflict', {
      threadID: holder.threadID,
      runID: holder.runID,
      revision: holder.revision
    })
    sendError(res, 'writer_lease_held', '这个会话正在被另一个窗口执行；如需接手请先确认', {
      holder: {
        clientID: holder.clientID,
        runID: holder.runID,
        revision: holder.revision,
        startedAt: holder.startedAt
      }
    })
  }

  /** 图状态快照（`/state` 用）；读不到时返回空快照，不把「还没跑过」当错误 */
  async function readGraphState(
    threadID: string
  ): Promise<{ values: Record<string, unknown>; next: readonly string[] }> {
    const stored = options.sessionState?.read(threadID) ?? null
    const storedValues: Record<string, unknown> = stored
      ? {
          sessionId: stored.sessionID,
          mcpFingerprint: stored.mcpFingerprint,
          mcpServers: stored.mcpServers ?? [],
          cwd: stored.cwd
        }
      : {}
    if (!options.graph.getState) return { values: storedValues, next: [] }
    try {
      const state = (await options.graph.getState({ configurable: { thread_id: threadID } })) as
        | { values?: Record<string, unknown>; next?: readonly string[] }
        | undefined
      if (!state) return { values: storedValues, next: [] }
      return {
        values: { ...(state.values ?? {}), ...storedValues },
        next: [...(state.next ?? [])]
      }
    } catch (error) {
      // 图还没跑过时 getState 可能抛，按空状态返回；但要留痕，否则「状态总是空」无从查起
      logger.warn({ err: error, threadID }, '读取图状态失败')
      return { values: storedValues, next: [] }
    }
  }

  function trackSse(res: Response): void {
    connections.track(res)
  }

  const planGateWorkflow = new PlanGateWorkflow({
    checkpointer: options.workflowCheckpointer ?? null
  })

  const modules: readonly AgentModule<Express>[] = [
    {
      name: 'browser',
      // 浏览器工具（read/act/wait）：宿主侧转发过来，agentd 再转给 browser-worker。
      // 端点未启用时路由仍然存在，只是回 `enabled:false` / 明确的错误 —— 见 `browser/call`
      mount(app) {
        mountBrowserRoutes(app)
      }
    },
    {
      name: 'goose',
      // goose 管理面（白名单透传 + 入参校验）自成一组，见 `http/routes/goose`
      mount(app) {
        mountGooseRoutes(app, { goose: options.goose ?? null, limits })
      }
    },
    {
      name: 'threads',
      // 线程登记与状态：上限/淘汰规则在 `application/threads/thread-registry`
      mount(app) {
        mountThreadRoutes(app, {
          threads,
          isRunning: function (threadID: string): boolean {
            return Boolean(runRegistry.find(threadID)) || goalLoop?.isDriving(threadID) === true
          },
          readGraphState: readGraphState,
          now: nowIso,
          newThreadID: function (): string {
            return randomUUID()
          }
        })
      }
    },
    {
      name: 'goal',
      requires: ['threads'],
      // 目标状态（agentd 是真源）：`runID` 归属校验、恢复/停机都在 `http/routes/goal`
      mount(app) {
        mountGoalRoutes(app, {
          goals,
          hasThread: function (threadID: string): boolean {
            return ensureThread(threadID) !== null
          },
          broadcastGoal: function (threadID: string, action: string): void {
            if (goals) broadcastGoal(goals, threadID, action)
          },
          startDriving: function (threadID: string, runID: string): void {
            goalLoop?.start(threadID, runID)
          },
          stopDriving: interruptGoalLoop,
          clearGoal: function (threadID: string): void {
            // 先停循环再删行：驱动循环每轮都读一次状态，早一步删行它也会自己退出，
            // 但在飞的那一轮仍会往事件流里写东西，掐掉更干净
            interruptGoalLoop(threadID)
            goals?.clear(threadID)
            events?.emit(threadID, 'goal', { action: 'clear', goal: null, tasks: [] })
          }
        })
      }
    },
    {
      name: 'tasks',
      requires: ['threads'],
      // 任务状态（todo / plan）：工具与客户端都写这里；agentd 每轮把它渲染进系统提示
      mount(app) {
        mountTaskRoutes(app, {
          tasks,
          hasThread: function (threadID: string): boolean {
            return ensureThread(threadID) !== null
          },
          broadcastTasks: function (threadID: string, action: string): void {
            const state = tasks?.read(threadID) ?? null
            events?.emit(threadID, 'tasks', { action, state })
            logEvent?.('tasks', { threadID, action, status: state?.status ?? 'none' })
          }
        })
      }
    },
    {
      name: 'subagents',
      // 子代理任务板与子会话执行：限额、台账与 run 都由宿主持有
      mount(app) {
        mountSubagentRoutes(app, {
          service: runService,
          registry: runRegistry,
          hasThread: function (threadID: string): boolean {
            return ensureThread(threadID) !== null
          },
          runInBackground: function (task: string, work: () => Promise<unknown>): void {
            runInBackground(logger, task, work)
          }
        })
      }
    },
    {
      name: 'workflows',
      requires: ['threads'],
      // 两轮之间的人工闸门：LangGraph interrupt/Command 只在这里使用
      mount(app) {
        mountWorkflowRoutes(app, { workflow: planGateWorkflow })
      }
    },
    {
      name: 'runs',
      requires: ['threads'],
      // 轮次路由：两条入口一套语义，取消按 runID 点对点，补历史旁路
      mount(app) {
        mountRunRoutes(app, {
          service: runService,
          registry: runRegistry,
          hasThread: function (threadID: string): boolean {
            return ensureThread(threadID) !== null
          },
          trackSse,
          replay: function (threadID: string) {
            return replayService.replay(threadID)
          },
          runInBackground: function (task: string, work: () => Promise<unknown>): void {
            runInBackground(logger, task, work)
          },
          rejectLease: rejectWriterLease,
          readClientID: toReadClientID,
          readTakeover: toReadTakeover,
          readRunID: toReadRunID
        })
      }
    },
    {
      name: 'gates',
      // ── 工具审批 / 结构化追问 ──────────────────────────────────────────────
      // 回执路由、越权与幂等规则见 `http/routes/gates`；闸门本体在 `approvals` / `elicitations`
      mount(app) {
        mountGateRoutes(app, { approvals, elicitations })
      }
    },
    {
      name: 'events',
      requires: ['threads'],
      // 会话事件流（SSE）：顺序规则在 `application/events/event-stream`，HTTP 准备见 `http/routes/events`
      mount(app) {
        mountEventRoutes(app, {
          stream: eventStream,
          hasThread: function (threadID: string): boolean {
            return ensureThread(threadID) !== null
          },
          trackSse,
          countConnection: function (): void {
            metrics?.inc('events.sse.connections')
          }
        })
      }
    }
  ]

  function mount(app: Express): void {
    mountAgentModules(app, modules)
  }

  return {
    name: 'self',
    mount,
    graphs: function (): readonly string[] {
      return [graphName]
    },
    closeConnections: function (): void {
      connections.closeAll()
    },
    stop: async function (): Promise<void> {
      await disposeAgentModules(modules)
      connections.closeAll()
      // 目标循环是**自己驱动**的：不显式停掉，关停后它还会在已清空的线程表上继续开 turn
      for (const lease of runRegistry.leases()) {
        goalLoop?.stop(lease.threadID)
        lease.controller.abort()
      }
      runRegistry.clear()
      threads.clear()
      sessions?.clear()
    }
  }
}

export { assembleAgentServer }
export type { CompiledGraphLike }
