/**
 * 跑一轮的编排（`/runs`、`/runs/stream`、目标循环轮次共用同一条路径）。
 *
 * ## 为什么要单独一层
 *
 * 这段逻辑以前长在 HTTP handler 里，于是「轮次收尾」这件事被 HTTP 的形状绑住了：
 * 谁想跑一轮就得先有 `req/res`。抽出来之后：
 * - 三条入口（202 后台跑 / SSE 流式 / 目标自驱）共用同一份收尾语义；
 * - 可以脱离 HTTP 单测「取消算不算失败」「被抢占的旧轮不能结掉新轮的票据」这类时序规则。
 *
 * ## 收尾的四件事（顺序不能反）
 *
 * 1. **只释放自己的租约**：被替换的旧轮会在新轮登记之后才走到 `finally`，
 *    无条件 `release` 会把新轮的登记抹掉；
 * 2. 失败归因只算一次（`classifyRunFailure`），日志 / 计数器 / 前端状态事件读同一个词；
 * 3. 线程 `updated_at` 刷新（`touch`，不会新建 —— 线程可能已被淘汰）；
 * 4. 只在「这一轮仍是该线程的当前轮」时，把残留的审批 / 追问票据按取消结掉：
 *    否则它们永远挂着，前端重启后还会显示「等待审批」。
 */

import { randomUUID } from 'node:crypto'

import type { ApprovalPolicyContext } from '@cogito/agent-protocol/policy'

import { validateCwd, validateMcpServers } from '@/domain/validation'
import type { ValidationLimits } from '@/domain/validation'
import { classifyRunFailure, toErrorExcerpt } from '@/domain/failure'
import type { ErrorCode } from '@/domain/errors'
import type { EventHub } from '@/application/events/hub'
import type { Metrics } from '@/infrastructure/observability/observability'
import type { RunLease, RunRegistry } from '@/application/runs/run-registry'

/** 抢占旧轮时等它落地的上限：超过就继续开新的（宁可丢旧轮，也不要卡在发送中）。 */
const PREEMPT_WAIT_MS = 1_500
const PREEMPT_POLL_MS = 50

/**
 * LangGraph 编译产物我们只用两个方法，且**不 import 它的类型**（保持协议层解耦）。
 * 用方法语法（而非属性函数）让参数按双变处理，避免为了一个 `streamMode` 字面量
 * 把 graph 的类型参数抄一遍。
 */
interface CompiledGraphLike {
  stream(input: unknown, options: unknown): Promise<AsyncIterable<unknown>>
  getState?(options: unknown): Promise<unknown>
}

type RunLogEvent = (name: string, fields?: Record<string, unknown>) => void

interface TurnEngineInput {
  threadID: string
  runID?: string
  cwd: string
  mcpServers: readonly unknown[]
  prompt: string
  systemText: string
  mode: string
  policy: ApprovalPolicyContext | null
  sessionID: string
  mcpFingerprint: string
}

interface TurnEngineResult {
  reply: string
  sessionID: string
  mcpFingerprint: string
}

interface TurnEnginePort {
  run(input: TurnEngineInput): Promise<TurnEngineResult>
}

interface ThreadSessionStatePort {
  read(threadID: string): {
    sessionID: string
    mcpFingerprint: string
    mcpServers?: readonly unknown[]
    cwd: string
  } | null
  write(state: {
    threadID: string
    sessionID: string
    mcpFingerprint: string
    mcpServers: readonly unknown[]
    cwd: string
  }): void
}

interface RunServiceDeps {
  graph: CompiledGraphLike
  /** 单轮执行走无 LangGraph 的 TurnEngine；缺省时保留图路径（测试 / 旧装配） */
  engine?: TurnEnginePort | null
  /** 无 checkpoint 时跨轮复用 goose 会话的绑定存储 */
  sessionState?: ThreadSessionStatePort | null
  graphName: string
  registry: RunRegistry
  events?: EventHub | null
  metrics?: Metrics | null
  logEvent?: RunLogEvent | null
  /** 轮末结掉该线程残留的审批 / 追问票据 */
  cancelOpenGates?: ((threadID: string) => void) | null
  /** 轮末刷新线程 `updated_at`（不新建） */
  touchThread?: ((threadID: string) => void) | null
  /** ACP cancel：长工具只有它能真正收住 */
  goose?: { cancel(sessionId: string): Promise<void> } | null
  /** 内存里的 thread → sessionId 登记（首轮在 checkpoint 落盘前只有这里有） */
  sessions?: { find(threadID: string): string | null } | null
  /** 工作区根与 MCP 命令白名单 */
  limits?: ValidationLimits | null
  /** 生成新 runID（测试可替换） */
  newRunID?(): string
}

/** `run` 输入的信任边界结果 */
type NormalizedRun =
  | { ok: true; payload: unknown }
  | { ok: false; status: number; code: ErrorCode; message: string }

type ClaimRunResult =
  | { ok: true; lease: RunLease; revision: number; replaced: RunLease | null }
  | { ok: false; reason: 'busy'; holder: RunLease }
  | { ok: false; reason: 'invalid'; message: string }

interface RunOutcome {
  runID: string
  status: 'success' | 'error'
  message?: string
}

/** 图 `stream` 的 chunk 形状：`[mode, value]`（`values` / `updates` 两种模式混着来） */
function toReadChunk(chunk: unknown): { mode: string; value: unknown } {
  if (Array.isArray(chunk) && chunk.length === 2) {
    return { mode: String(chunk[0]), value: chunk[1] }
  }
  return { mode: 'values', value: chunk }
}

/**
 * 一轮对话的应用服务：租约 → 校验 → 执行 → 收尾。
 *
 * 收尾（释放租约 / 归因 / 结未决闸门 / 发终态事件）全部集中在 `execute` 的 `finally`，
 * 任何路径（成功、图抛错、被取消）都只走一遍，避免「某条分支忘了 release」把线程锁死。
 */
class RunService {
  private readonly deps: RunServiceDeps

  constructor(deps: RunServiceDeps) {
    this.deps = deps
  }

  /**
   * 原子地「分配轮次号 + 拿租约」。判定与登记在 `claim()` 里同步完成，
   * 因此这里不允许出现 `await`（否则 TOCTOU 就回来了）。
   */
  claim(input: { threadID: string; clientID: string; takeover: boolean }): ClaimRunResult {
    const registry = this.deps.registry
    const revision = registry.nextRevision(input.threadID)
    const runID = this.nextRunID()
    const outcome = registry.claim({
      threadID: input.threadID,
      runID,
      revision,
      controller: new AbortController(),
      clientID: input.clientID,
      takeover: input.takeover
    })
    if (!outcome.ok) return outcome
    return { ok: true, lease: outcome.lease, revision, replaced: outcome.replaced }
  }

  /** run 输入的信任边界：cwd 必须在允许根内、MCP 命令必须在白名单里 */
  async normalizeInput(body: unknown, threadID: string): Promise<NormalizedRun> {
    const deps = this.deps
    const record = (body ?? {}) as { input?: unknown; command?: unknown }
    if (record.command !== undefined) {
      // 单轮执行不接受 LangGraph resume 指令：interrupt/resume 只属于外层 workflow 接口。
      return {
        ok: false,
        status: 400,
        code: 'command_unsupported',
        message: '单轮运行不接受 command；工作流恢复请走 workflow 接口'
      }
    }
    const input = record.input
    if (input === undefined || input === null) {
      return { ok: true, payload: { threadID } }
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, status: 400, code: 'input_invalid', message: 'input 必须是对象' }
    }
    const normalized = { ...(input as Record<string, unknown>) }

    if (normalized.cwd !== undefined) {
      const result = await validateCwd(normalized.cwd, deps.limits?.allowedRoots ?? [])
      if (!result.ok) {
        return { ok: false, status: 400, code: result.code, message: result.message }
      }
      normalized.cwd = result.value
    }

    if (normalized.mcpServers !== undefined) {
      const result = await validateMcpServers(normalized.mcpServers, {
        allowedCommands: deps.limits?.mcpAllowedCommands ?? [],
        allowBareCommand: deps.limits?.allowBareMcpCommand ?? false,
        allowArbitraryCommand: deps.limits?.allowArbitraryMcpCommand ?? false
      })
      if (!result.ok) {
        return { ok: false, status: 400, code: result.code, message: result.message }
      }
      normalized.mcpServers = result.value
    }

    // 图靠 `threadID` 找到自己的线程（审批回查用），所以必须补上
    return { ok: true, payload: { ...normalized, threadID } }
  }

  /** 中止图 + 让 goose 停 + 等一个有限窗口（旧轮没收干净也不堵着） */
  async preempt(threadID: string, replaced: RunLease | null): Promise<void> {
    if (!replaced) return
    const deps = this.deps
    deps.metrics?.inc('runs.preempted')
    deps.logEvent?.('run.preempt', { threadID, runID: replaced.runID })
    // 先中止图，再让 goose 停：顺序反过来时 cancel 可能落到新起的那一轮上
    replaced.controller.abort()
    try {
      const sessionID = await this.readSessionID(threadID)
      if (sessionID && deps.goose) {
        try {
          await deps.goose.cancel(sessionID)
        } catch {
          // goose 已经没了 / 没在跑：继续掉图
        }
      }
      const idle = await this.waitForIdle(threadID, PREEMPT_WAIT_MS)
      if (!idle) {
        deps.logEvent?.('run.preempt_timeout', {
          threadID,
          runID: replaced.runID,
          waitMs: PREEMPT_WAIT_MS
        })
      }
    } catch (error) {
      // 抢占是「尽力而为」：旧轮没收干净不该让**新一轮**失败，但必须留痕
      deps.logEvent?.('run.preempt_failed', {
        threadID,
        runID: replaced.runID,
        error: toErrorExcerpt(error instanceof Error ? error.message : String(error))
      })
    }
  }

  /** 等该线程的租约释放（`preempt` 用） */
  async waitForIdle(threadID: string, timeoutMs: number): Promise<boolean> {
    const registry = this.deps.registry
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (!registry.find(threadID)) return true
      await new Promise<void>(function (resolve) {
        setTimeout(resolve, PREEMPT_POLL_MS)
      })
    }
    return !registry.find(threadID)
  }

  /** 会话 id：内存登记优先（首轮在 checkpoint 落盘前只有它），其次读图状态 */
  async readSessionID(threadID: string): Promise<string | null> {
    const deps = this.deps
    const graph = deps.graph
    const remembered = deps.sessions?.find(threadID)
    if (remembered) return remembered
    const stored = deps.sessionState?.read(threadID)
    if (stored?.sessionID) return stored.sessionID
    if (!graph.getState) return null
    try {
      const state = (await graph.getState({ configurable: { thread_id: threadID } })) as
        | { values?: Record<string, unknown> }
        | undefined
      const value = state?.values?.sessionId
      return typeof value === 'string' && value ? value : null
    } catch {
      return null
    }
  }

  /** 取消：先让 goose 停（ACP cancel），再中止图 */
  async cancelRun(lease: RunLease): Promise<void> {
    const deps = this.deps
    const sessionID = await this.readSessionID(lease.threadID)
    if (sessionID && deps.goose) {
      try {
        await deps.goose.cancel(sessionID)
      } catch (error) {
        deps.logEvent?.('run.cancel_goose_failed', {
          threadID: lease.threadID,
          runID: lease.runID,
          error: toErrorExcerpt(error instanceof Error ? error.message : String(error))
        })
      }
    }
    lease.controller.abort()
  }

  /**
   * 跑一轮。**调用方必须先拿到租约**（`registry.claim`），这里不会再判定归属。
   * `onChunk` 只有流式端点传：图快照不属于会话事件流，非流式端点直接丢掉。
   */
  async execute(
    lease: RunLease,
    payload: unknown,
    onChunk?: (mode: string, value: unknown) => void
  ): Promise<RunOutcome> {
    const deps = this.deps
    const registry = deps.registry
    const graph = deps.graph
    const graphName = deps.graphName
    const { threadID, runID, controller } = lease
    const startedAt = lease.startedAt
    deps.metrics?.inc('runs.started')
    deps.logEvent?.('run.started', { threadID, runID, node: graphName })
    deps.events?.emit(threadID, 'status', { phase: 'running', runID }, runID)

    let status: 'success' | 'error' = 'success'
    let message: string | undefined
    try {
      const aborted = new Promise<never>(function (_resolve, reject) {
        controller.signal.addEventListener(
          'abort',
          function () {
            reject(new Error('run aborted'))
          },
          { once: true }
        )
      })
      if (deps.engine) {
        const record = (payload ?? {}) as Record<string, unknown>
        const nested =
          typeof record.input === 'object' && record.input !== null
            ? (record.input as Record<string, unknown>)
            : record
        const stored = deps.sessionState?.read(threadID) ?? null
        const cwd =
          typeof nested.cwd === 'string' && nested.cwd.trim()
            ? nested.cwd
            : (stored?.cwd ?? process.cwd())
        const mcpServers = Array.isArray(nested.mcpServers)
          ? nested.mcpServers
          : (stored?.mcpServers ?? [])
        const result = await Promise.race([
          deps.engine.run({
            threadID,
            runID,
            cwd,
            mcpServers,
            prompt: typeof nested.prompt === 'string' ? nested.prompt : '',
            systemText: typeof nested.systemText === 'string' ? nested.systemText : '',
            mode: typeof nested.mode === 'string' ? nested.mode : '',
            policy:
              nested.policy === null || typeof nested.policy === 'object'
                ? (nested.policy as ApprovalPolicyContext | null)
                : null,
            sessionID: stored?.sessionID ?? '',
            mcpFingerprint: stored?.mcpFingerprint ?? ''
          }),
          aborted
        ])
        deps.sessionState?.write({
          threadID,
          sessionID: result.sessionID,
          mcpFingerprint: result.mcpFingerprint,
          mcpServers,
          cwd
        })
        onChunk?.('values', {
          threadID,
          cwd,
          reply: result.reply,
          sessionID: result.sessionID,
          mcpFingerprint: result.mcpFingerprint
        })
      } else {
        const streamable = await graph.stream(payload, {
          // `run_id` 只用于事件归属：`session/update` 按 sessionId 广播，不打标时
          // 上一轮的尾巴会在新一轮的订阅里冒充新内容。
          configurable: { thread_id: threadID, run_id: runID },
          streamMode: ['values', 'updates']
        })
        // 只用 `AsyncIterable` 形态（不假设它是 generator），图换成别的实现也能跑
        const iterator = streamable[Symbol.asyncIterator]()
        for (;;) {
          const next = await Promise.race([iterator.next(), aborted])
          if (next.done) break
          const parsed = toReadChunk(next.value)
          onChunk?.(parsed.mode, parsed.value)
        }
      }
    } catch (error) {
      status = 'error'
      message = error instanceof Error ? error.message : String(error)
    } finally {
      // 只清理**自己这一轮**：被替换的旧轮会在新轮登记之后才走到这里
      const ownsRun = registry.find(threadID)?.runID === runID
      if (ownsRun) registry.release(threadID, runID)
      const durationMs = Date.now() - startedAt
      /**
       * 失败归因只算一次：结构化日志、计数器、回给前端的状态事件读同一个词。
       * 三处分头写正则迟早会漂成三种说法，排查时又要重新对齐。
       */
      const errorKind = status === 'error' ? classifyRunFailure(message) : null
      // 三种结局分开计数：`status=error` 里还要把「用户取消」拆出去，否则失败率永远偏高
      if (status === 'error') {
        if (errorKind === 'cancelled') deps.metrics?.inc('runs.cancelled')
        else deps.metrics?.inc('runs.failed')
      } else {
        deps.metrics?.inc('runs.settled')
      }
      if (status === 'error') {
        // 单独的 run.failed 行：`run.settled` 里 success / error 混着，筛失败还要多写一步
        deps.logEvent?.('run.failed', {
          threadID,
          runID,
          node: graphName,
          errorKind,
          durationMs,
          error: toErrorExcerpt(message)
        })
      }
      deps.logEvent?.('run.settled', {
        threadID,
        runID,
        status,
        durationMs,
        node: graphName,
        ...(errorKind ? { errorKind } : {})
      })
      deps.touchThread?.(threadID)
      // 回合已结束却还有待审批/待追问 → 这次不会再有人回执，按取消结掉避免永久挂起。
      // 只在「这轮仍是该 thread 的当前轮」时做；被抢占的旧轮不能结掉新轮的票据。
      if (ownsRun) deps.cancelOpenGates?.(threadID)
      const statusEvent: {
        phase: string
        runID: string
        status: string
        message?: string
        /** 失败归因（`provider` / `tool` / `permission` / `connection` / `unknown`） */
        errorKind?: string
      } = { phase: 'settled', runID, status }
      if (message) statusEvent.message = message
      if (errorKind) statusEvent.errorKind = errorKind
      deps.events?.emit(threadID, 'status', statusEvent, runID)
    }
    return message === undefined ? { runID, status } : { runID, status, message }
  }

  private nextRunID(): string {
    return this.deps.newRunID ? this.deps.newRunID() : randomUUID()
  }
}

export { RunService }
export type {
  CompiledGraphLike,
  RunLogEvent,
  RunOutcome,
  RunServiceDeps,
  ThreadSessionStatePort,
  TurnEnginePort
}
