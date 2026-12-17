/**
 * 后台回合：ACP 消费与 UI AbortSignal 解耦。
 *
 * assistant-ui 在卸载 local runtime 时会 `detach()` → `AbortSignal`（`reason.detach === true`）。
 * 若把该信号直接交给 goose `cancellationSignal`，离开 Agent 页等于中止任务 —— 与「主进程未退出
 * 则会话应后台继续」冲突。
 *
 * 这里按 thread 登记一轮独立泵：UI 只是订阅者。`detach` 不取消 goose；用户点「停止」
 * （`AbortError.detach !== true`）才 abort。卸载后再打开走 `history.resume` 重放缓冲 + 续尾，
 * 刷新后由 agentd 事件日志恢复（不再经 Rust 事件 ring 镜像）。
 */
import type { ChatStreamEvent } from '@cogito/chat/ports'

import { markRunTerminal } from '@/features/agent/run/run-terminal'
import { callAgentdJson } from '@/features/agent/transport/agentd-rpc'
import { createTurnRegistry } from '@/features/agent/run'
import type { TurnFinishedHook, TurnPersister } from '@/features/agent/run'

type TurnListener = (event: ChatStreamEvent | null) => void

interface BackgroundTurn {
  threadID: string
  /** 回合事件缓冲（有上限），宿主事件流仍是权威来源 */
  events: ChatStreamEvent[]
  /**
   * `events` 因 CAP 从队首丢掉的条数。订阅方的 `index` 必须减去增量，
   * 否则会卡在 `index === length` 永远扫不到新事件（长回合冻流）。
   */
  dropped: number
  status: 'running' | 'done'
  cancel: AbortController
  listeners: Set<TurnListener>
  /** 是否有订阅者已经拿到终态事件（有则历史由 assistant-ui 落库，后台不再补写） */
  deliveredTerminal: boolean
  /** 建泵时绑定的 start：running 回合被再次订阅时校验是不是同一轮 */
  start: (signal: AbortSignal) => AsyncIterable<ChatStreamEvent>
  /** 建泵那一刻捕获的补写器：后续 rebind 不影响已开跑的回合 */
  persister: TurnPersister | null
}

const turnRegistry = createTurnRegistry()

const turns = turnRegistry.turns

/** 回合结束后短暂保留，方便 remount 的 `resume` 接到缓冲 */
const TURN_RETENTION_MS = 60_000

/**
 * 抢占旧回合的等待上限：超过就强行让位。
 *
 * 取消是协作式的 —— 正在跑的工具（dev server、大构建、卡住的网络请求）可能几分钟
 * 都不回应 `session/cancel`。以前这里 `while (running) await ...` 没有上限，
 * 于是「编辑后点更新」会永远挂在 `ensureBackgroundTurn` 里：界面不再刷新、
 * 也不报错，只有整页重载才恢复。给一个上限，宁可让旧回合在后台自行收尾。
 */
const SUPERSEDE_WAIT_MS = 6_000

/**
 * 回合事件缓冲条数上限。
 * 超出丢掉最旧，保留最近窗口供同步订阅 / 回退。
 */
const TURN_EVENT_CAP = 4_000

/**
 * 刷新恢复时的 running 集合：不落 localStorage 镜像。
 * 刷新后向 agentd 查询活跃运行回填；运行期随 mark/clear 同步更新。
 */
const persistedRunning = new Set<string>()

function replaceRunningTurns(ids: readonly string[]): void {
  persistedRunning.clear()
  for (const id of ids) {
    const key = id.trim()
    if (key) persistedRunning.add(key)
  }
}

function readRunningTurns(): string[] {
  return [...persistedRunning]
}

function markPersistedRunning(threadID: string): void {
  persistedRunning.add(threadID.trim())
}

function clearPersistedRunning(threadID: string): void {
  persistedRunning.delete(threadID.trim())
}

function hasPersistedRunningTurn(threadID: string): boolean {
  return persistedRunning.has(threadID.trim())
}

interface ActiveRunsResponse {
  runs?: Array<{ thread_id?: string; run_id?: string; started_at?: number }>
}

/** 启动时向 agentd 查询活跃运行回填内存集合；返回回填后的列表供会话列表水合 */
async function syncRunningTurnsFromHost(): Promise<string[] | null> {
  try {
    const response = await callAgentdJson<ActiveRunsResponse>('/runs/active')
    const ids = (response.runs ?? [])
      .map(function (run) {
        return typeof run.thread_id === 'string' ? run.thread_id : ''
      })
      .filter(function (id) {
        return id.length > 0
      })
    replaceRunningTurns(ids)
    return readRunningTurns()
  } catch (error) {
    console.warn('[acp/background-turn] 同步 running 集失败:', error)
    return null
  }
}

/** 无 UI 订阅终态时补写历史（由 `port/thread-history` 登记） */
function bindBackgroundTurnPersister(next: TurnPersister | null) {
  turnRegistry.bindPersister(next)
}

/**
 * 回合结束钩子：UI 已 detach 时也能收到「这一轮跑完了」。
 *
 * 目标推进靠它续跑 —— 用户在别的会话时，原线程仍然要一轮接一轮往下推。
 */
function onBackgroundTurnFinished(hook: TurnFinishedHook): () => void {
  return turnRegistry.subscribeFinished(hook)
}

function notifyTurnFinished(turn: BackgroundTurn): Promise<void> {
  return turnRegistry.notifyFinished(turn)
}

function isDetachAbort(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason
  return Boolean(
    reason !== null &&
      typeof reason === 'object' &&
      'detach' in reason &&
      (reason as { detach?: unknown }).detach === true
  )
}

/**
 * 用户点「停止」：assistant-ui `cancelRun` → `AbortError(detach: false)`。
 *
 * 注意：`performRoundtrip` 开新轮时会 `abort()` **无 reason**——那不能当作用户停止，
 * 否则会把仍在跑的 goose 泵掐成半截输出。仅显式 `detach === false` 才杀泵。
 */
function isUserStopAbort(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason
  return Boolean(
    reason !== null &&
      typeof reason === 'object' &&
      'detach' in reason &&
      (reason as { detach?: unknown }).detach === false
  )
}

function isTerminalEvent(event: ChatStreamEvent): boolean {
  return event.kind === 'finish' || event.kind === 'aborted' || event.kind === 'error'
}

function synthesizeMissingTerminal(cancel: AbortSignal): ChatStreamEvent {
  if (cancel.aborted) {
    return { kind: 'aborted', usage: {} }
  }
  return {
    kind: 'error',
    message: '回合异常结束：未收到终态（输出可能不完整）',
    usage: {}
  }
}

function bindUiCancel(uiSignal: AbortSignal | undefined, cancel: AbortController): () => void {
  if (!uiSignal) return function () {}

  // 窄化到非空后另存一份：嵌套的 onAbort 拿不到外层 if 的窄化结果
  const signal = uiSignal
  function onAbort() {
    // 仅用户停止才转发到 goose；detach / bare abort 只结束 UI 订阅
    if (!isUserStopAbort(signal)) return
    if (!cancel.signal.aborted) cancel.abort(signal.reason)
  }

  if (signal.aborted) {
    onAbort()
    return function () {}
  }

  signal.addEventListener('abort', onAbort)
  return function () {
    signal.removeEventListener('abort', onAbort)
  }
}

function waitForTurnEvent(turn: BackgroundTurn, timeoutMs?: number): Promise<void> {
  return new Promise(function (resolve) {
    const listener: TurnListener = function () {
      turn.listeners.delete(listener)
      resolve()
    }
    turn.listeners.add(listener)
    // 有上限：抢占旧回合时不能被一个不响应的工具无限拖住
    if (timeoutMs === undefined) return
    window.setTimeout(function () {
      turn.listeners.delete(listener)
      resolve()
    }, Math.max(0, timeoutMs))
  })
}

/** UI abort（detach / stop）要能打断无限 wait，否则订阅挂死、适配器落成「流异常」 */
function waitForUiAbort(signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return new Promise(function () {})
  if (signal.aborted) return Promise.resolve()
  return new Promise(function (resolve) {
    signal.addEventListener('abort', function () {
      resolve()
    }, { once: true })
  })
}

async function waitForTurnOrUiAbort(
  turn: BackgroundTurn,
  uiSignal: AbortSignal | undefined,
  timeoutMs?: number
): Promise<void> {
  await Promise.race([waitForTurnEvent(turn, timeoutMs), waitForUiAbort(uiSignal)])
}

function notifyTurn(turn: BackgroundTurn, event: ChatStreamEvent | null) {
  for (const listener of [...turn.listeners]) listener(event)
}

function forgetTurnLater(turn: BackgroundTurn) {
  window.setTimeout(function () {
    if (turns.get(turn.threadID) === turn && turn.status === 'done') {
      // retention 到期再丢缓冲，避免与仍在 yield 的订阅者竞态
      turn.events = []
      turns.delete(turn.threadID)
    }
  }, TURN_RETENTION_MS)
}

function pushLocalEvent(turn: BackgroundTurn, event: ChatStreamEvent) {
  turn.events.push(event)
  if (turn.events.length > TURN_EVENT_CAP) {
    const overflow = turn.events.length - TURN_EVENT_CAP
    turn.events.splice(0, overflow)
    turn.dropped += overflow
  }
}

/** 订阅游标对齐 CAP 裁剪；返回修正后的 index 与已对齐的 dropped 水位 */
function alignSubscribeIndex(
  index: number,
  seenDropped: number,
  turn: BackgroundTurn
): { index: number; seenDropped: number } {
  if (turn.dropped <= seenDropped) return { index, seenDropped }
  const delta = turn.dropped - seenDropped
  return {
    index: Math.max(0, index - delta),
    seenDropped: turn.dropped
  }
}

function dualWriteEvent(turn: BackgroundTurn, event: ChatStreamEvent) {
  // 收尾方式只在这里记一次：所有轮次（聊天 / 隐藏执行 / 目标续跑 / 自动化）都经过它
  if (event.kind === 'finish' || event.kind === 'aborted' || event.kind === 'error') {
    markRunTerminal(turn.threadID, event.kind)
  }
  // 工具进度是**易失**状态：只给当前订阅者看，不进回合缓冲。
  // 否则一条长命令的每一帧都会把真正的 tool-call / tool-result 挤出窗口，
  // 刷新后补历史就会缺卡；而进度本身丢了也无所谓（终态结果照样回来）。
  if (event.kind === 'tool-progress') return
  pushLocalEvent(turn, event)
}

function pushTurnEvent(threadID: string, event: ChatStreamEvent): boolean {
  const turn = turns.get(threadID.trim())
  if (!turn || turn.status !== 'running') return false
  dualWriteEvent(turn, event)
  notifyTurn(turn, event)
  return true
}

/** 中止某 thread 正在跑的后台泵，并等到 `status === 'done'`（含 drain）。
 * 无 running 回合时立即返回。编辑 / 重发 / steer / 目标续跑开新轮前调用。
 */
async function abortBackgroundTurn(threadID: string): Promise<void> {
  const key = threadID.trim()
  const existing = turns.get(key)
  if (!existing || existing.status !== 'running') return

  if (!existing.cancel.signal.aborted) {
    existing.cancel.abort({ name: 'AbortError', reason: 'superseded' })
  }

  // 等到 finally 把 status 标成 done（notify 会唤醒 waitForTurnEvent）
  const deadline = Date.now() + SUPERSEDE_WAIT_MS
  while (existing.status === 'running') {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      // 旧回合不肯收尾：把它从登记表里摘掉，让新一轮先跑起来。
      // 旧泵仍在后台，事件继续写自己的缓冲，但不再阻塞 UI 的发送链路。
      console.warn('[acp/background-turn] 旧回合未在时限内收尾，强行让位:', key)
      if (!existing.events.some(isTerminalEvent)) {
        const missing: ChatStreamEvent = { kind: 'aborted', usage: {} }
        pushLocalEvent(existing, missing)
        notifyTurn(existing, missing)
      }
      existing.status = 'done'
      if (turns.get(key) === existing) turns.delete(key)
      // 强行让位也要先把已有的输出落库：不落的话这一轮的回复就永远没了（F-018）
      if (!existing.deliveredTerminal && existing.persister) {
        try {
          await existing.persister(existing)
        } catch (error) {
          console.warn('[acp/background-turn] 强行让位时补写历史失败:', error)
        }
      }
      clearPersistedRunning(key)
      return
    }
    await waitForTurnEvent(existing, remaining)
  }
}

function spawnBackgroundPump(
  threadID: string,
  start: (signal: AbortSignal) => AsyncIterable<ChatStreamEvent>
): BackgroundTurn {
  const cancel = new AbortController()
  const turn: BackgroundTurn = {
    threadID,
    events: [],
    dropped: 0,
    status: 'running',
    cancel,
    listeners: new Set(),
    deliveredTerminal: false,
    start,
    persister: turnRegistry.getPersister()
  }
  turns.set(threadID, turn)
  markPersistedRunning(threadID)

  void (async function () {
    try {
      for await (const event of start(cancel.signal)) {
        dualWriteEvent(turn, event)
        notifyTurn(turn, event)
        if (isTerminalEvent(event)) break
      }
      // start 正常 return 却无终态：合成一条，禁止订阅方软收尾成「假完成」
      if (!turn.events.some(isTerminalEvent)) {
        console.warn('[acp/background-turn] 泵无终态结束，合成终端事件:', threadID)
        const missing = synthesizeMissingTerminal(cancel.signal)
        dualWriteEvent(turn, missing)
        notifyTurn(turn, missing)
      }
    } catch (error) {
      // 泵异常也要变成可重放的终态，否则 resume 会永远等 running
      console.warn('[acp/background-turn] 回合泵异常:', error)
      if (!turn.events.some(isTerminalEvent)) {
        const message = error instanceof Error ? error.message : String(error)
        const failed: ChatStreamEvent = { kind: 'error', message }
        dualWriteEvent(turn, failed)
        notifyTurn(turn, failed)
      }
    } finally {
      // 终态已在 events 里：立刻标 done（hasRunning / 测试依赖）
      turn.status = 'done'
      /**
       * 顺序很重要：**先落历史，再清「还在跑」的标记**（F-018）。
       *
       * 反过来时，用户正好在这两步之间刷新：`load()` 看到「没有 running 标记」，
       * 也就不去补写；而补写还没来得及发生 —— 回复永久丢失。
       */
      if (!turn.deliveredTerminal && turn.persister) {
        try {
          await turn.persister(turn)
        } catch (error) {
          console.warn('[acp/background-turn] 补写历史失败:', error)
        }
      }
      clearPersistedRunning(turn.threadID)
      notifyTurn(turn, null)
      // 先落历史再通知：续跑那一轮要能读到上一轮的消息
      await notifyTurnFinished(turn)
      forgetTurnLater(turn)
    }
  })()

  return turn
}

/**
 * 同一 thread 只允许一轮在跑。`start` 相同 → 复用旧泵（resume 订阅）；
 * `start` 不同 → 先 abort 旧泵再开新泵（编辑 / 重发 / 续跑），禁止静默把新输入接到旧泵。
 */
async function ensureBackgroundTurn(
  threadID: string,
  start: (signal: AbortSignal) => AsyncIterable<ChatStreamEvent>
): Promise<BackgroundTurn> {
  const existing = turns.get(threadID)
  if (existing && existing.status === 'running') {
    if (existing.start === start) return existing
    await abortBackgroundTurn(threadID)
  }

  return spawnBackgroundPump(threadID, start)
}

/**
 * 订阅（或新建）某 thread 的后台回合：先重放缓冲，再跟实时尾部。
 *
 * UI `detach` / bare abort 只会结束本生成器，**不会**停泵；显式停止（detach===false）
 * 才会 `cancel.abort()`。消费端因用户停止退出时，finally 仍保证泵被 abort。
 */
async function* consumeBackgroundTurn(
  threadID: string,
  uiSignal: AbortSignal | undefined,
  start: (signal: AbortSignal) => AsyncIterable<ChatStreamEvent>
): AsyncGenerator<ChatStreamEvent, void, unknown> {
  const turn = await ensureBackgroundTurn(threadID, start)
  const unbind = bindUiCancel(uiSignal, turn.cancel)

  try {
    let index = 0
    let seenDropped = 0
    while (true) {
      const aligned = alignSubscribeIndex(index, seenDropped, turn)
      index = aligned.index
      seenDropped = aligned.seenDropped
      while (index < turn.events.length) {
        const event = turn.events[index]
        index += 1
        if (isTerminalEvent(event)) turn.deliveredTerminal = true
        yield event
        if (isTerminalEvent(event)) return
      }
      if (turn.status === 'done') {
        // 防御：泵标 done 但缓冲仍无终态（竞态 / 旧数据）——再合成一条给 UI
        if (!turn.events.some(isTerminalEvent)) {
          const missing = synthesizeMissingTerminal(turn.cancel.signal)
          turn.deliveredTerminal = true
          yield missing
        }
        return
      }
      // detach / bare abort：立刻给 UI aborted，泵继续跑（resume 续播）。
      // 用户停止：不要抢先 return，等泵把 aborted/finish 推进缓冲。
      if (uiSignal?.aborted && !isUserStopAbort(uiSignal)) {
        yield { kind: 'aborted', usage: {} }
        return
      }
      if (uiSignal?.aborted && isUserStopAbort(uiSignal)) {
        // ui 已 abort：不能再 race waitForUiAbort（会立刻 resolve 忙等）；只等泵事件
        await waitForTurnEvent(turn, 30_000)
        continue
      }
      // notify 可能在挂 listener 前已发：再扫一次，禁止空 wait 冻死「生成中」
      if (index < turn.events.length) continue
      await waitForTurnOrUiAbort(turn, uiSignal)
    }
  } finally {
    const wasUserCancel = Boolean(uiSignal?.aborted && isUserStopAbort(uiSignal))
    unbind()
    // 用户停止：即使 listener 已卸，也要保证泵停掉（编辑/steer 的 abort 可能落在 unbind 后）
    if (
      wasUserCancel &&
      turn.status === 'running' &&
      !turn.cancel.signal.aborted
    ) {
      turn.cancel.abort(uiSignal?.reason)
    }
  }
}

/**
 * Remount / resume 续订。
 *
 * **有本地泵时只扫 `turn.events`**（与 consume 同构）：Nov 3 批写 append 后
 * Rust follow 常落后本地，空批 + waitForTurnEvent 会丢掉已发的 notify → 「生成中」冻死。
 * 仅内存泵已不在时才走 Rust cursor。
 */
async function* followBackgroundTurn(
  threadID: string,
  uiSignal: AbortSignal | undefined
): AsyncGenerator<ChatStreamEvent, void, unknown> {
  const local = turns.get(threadID)
  const cancel = local?.cancel ?? new AbortController()
  const unbind = bindUiCancel(uiSignal, cancel)

  try {
    if (local) {
      let index = 0
      let seenDropped = 0
      while (true) {
        const aligned = alignSubscribeIndex(index, seenDropped, local)
        index = aligned.index
        seenDropped = aligned.seenDropped
        while (index < local.events.length) {
          const event = local.events[index]
          index += 1
          if (isTerminalEvent(event)) local.deliveredTerminal = true
          yield event
          if (isTerminalEvent(event)) return
        }
        if (local.status === 'done') {
          if (!local.events.some(isTerminalEvent)) {
            const missing = synthesizeMissingTerminal(local.cancel.signal)
            local.deliveredTerminal = true
            yield missing
          }
          return
        }
        if (uiSignal?.aborted && !isUserStopAbort(uiSignal)) {
          yield { kind: 'aborted', usage: {} }
          return
        }
        if (uiSignal?.aborted && isUserStopAbort(uiSignal)) {
          await waitForTurnEvent(local, 30_000)
          continue
        }
        if (index < local.events.length) continue
        await waitForTurnOrUiAbort(local, uiSignal)
      }
    }

    // 刷新后的恢复不走这里：thread-history 直接用 agentd 事件日志 `resumeThreadRun`。
    yield synthesizeMissingTerminal(cancel.signal)
  } finally {
    unbind()
  }
}

/** orphan 落库用：直接取本回合缓冲（刷新恢复走 agentd 事件日志）。 */
async function findTurnEvents(turn: BackgroundTurn): Promise<ChatStreamEvent[]> {
  return turn.events
}

function hasRunningBackgroundTurn(threadID: string): boolean {
  const turn = turns.get(threadID.trim())
  return Boolean(turn && turn.status === 'running')
}

function findBackgroundTurn(threadID: string): BackgroundTurn | null {
  return turns.get(threadID.trim()) ?? null
}

/** 测试 / 清理：丢掉全部登记（不 abort goose；调用方需自行 cancel） */
function clearBackgroundTurns() {
  turnRegistry.clear()
  persistedRunning.clear()
}

/** goose 重置等：中止所有内存态后台泵（并行等待 done） */
async function abortAllBackgroundTurns(): Promise<void> {
  const ids = [...turns.keys()]
  await Promise.all(
    ids.map(function (id) {
      return abortBackgroundTurn(id)
    })
  )
}

export {
  abortAllBackgroundTurns,
  abortBackgroundTurn,
  bindBackgroundTurnPersister,
  clearBackgroundTurns,
  clearPersistedRunning,
  consumeBackgroundTurn,
  ensureBackgroundTurn,
  findBackgroundTurn,
  findTurnEvents,
  followBackgroundTurn,
  hasPersistedRunningTurn,
  hasRunningBackgroundTurn,
  isDetachAbort,
  isTerminalEvent,
  isUserStopAbort,
  onBackgroundTurnFinished,
  pushTurnEvent,
  readRunningTurns,
  syncRunningTurnsFromHost,
  turnRegistry
}
export type { BackgroundTurn }
