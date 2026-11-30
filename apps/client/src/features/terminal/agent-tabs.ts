/**
 * agent 在嵌入式终端里跑命令时，Rust 会广播 `terminal://agent-run`。
 *
 * 前端据此开 / 选对应 tab，并把面板掀开 —— 用户总能看见 agent 正在跑什么，
 * 也可以直接在那个 shell 里接管（对齐 VS Code 的终端面板行为）。
 *
 * WebView 刷新后 zustand tabs 会丢，但 Rust PTY 可能仍在：`syncTerminals`
 * 用 `Terminal.GET_TERMINALS()` 把存活会话灌回 UI；有 agent 会话时再 restore 面板（reconnect）。
 *
 * **单飞 + generation**：这个函数会被 `main.tsx`、右栏挂载、`selectTab`、`openTerminal`、
 * `ensureTerminalTab`、「同步会话」按钮并发调用。早期没有去重，后一次 `Terminal.GET_TERMINALS()`
 * 的结果会覆盖前一次，`hydrateSession` 还会把刚被标成退出的 tab 翻回运行态 ——
 * 表现为「终端状态自己乱跳」。现在同一时刻只有一轮在跑；被 force 打断的旧轮直接丢弃结果。
 */
import { listen } from '@tauri-apps/api/event'

import { Terminal, type TerminalInfo } from '@/apis/terminal'
import { EVENTS } from '@/shared/ipc/channels'
import { useTerminalStore } from '@/stores/terminal'
import { reportCaught } from '@/utils/exception-report'

interface AgentRunEvent {
  /** Rust 侧派生的会话 id（`agent:<cwd>`），视图 attach 时用它 */
  id: string
  cwd: string
  command: string
}

interface SyncResult {
  sessions: TerminalInfo[]
  /** 是否恢复了 agent 会话并掀开面板 */
  recovered: boolean
}

interface SyncOptions {
  /** 已经有在跑的一轮时，丢掉它、重新 list（「同步会话」按钮用） */
  force?: boolean
}

function watchAgentTerm(): void {
  void listen<AgentRunEvent>(EVENTS.TERMINAL_AGENT_RUN, function (event) {
    useTerminalStore.getState().revealAgentTab(event.payload)
  }).catch(function (error) {
    // 监听失败只影响「自动切到终端」，命令本身照跑，所以降级成 warning
    reportCaught('terminal.agentRun.watch', error, 'warning')
  })
}

interface IdleClosedEvent {
  /** 被回收的会话 id（`agent:<cwd>` 或 `agent:<cwd>#<scope>`） */
  id: string
  cwd: string
  /** 系统行文案，Rust 已先写进 scrollback，这里只作日志 */
  text: string
}

/**
 * 闲置回收：Rust 把闲置的 agent 会话关掉后广播 `terminal://idle-closed`。
 *
 * 前端只把 tab 标成「已退出」——会话已经没了，再 kill 是幂等空转；
 * 「会话已结束（闲置）」那行由 Rust 先写进 scrollback，还挂着的 xterm 实时收到。
 */
function watchIdleExit(): void {
  void listen<IdleClosedEvent>(EVENTS.TERMINAL_IDLE_CLOSED, function (event) {
    const store = useTerminalStore.getState()
    const exists = store.tabs.some(function (tab) {
      return tab.id === event.payload.id
    })
    if (!exists || store.tabs.some(function (tab) { return tab.id === event.payload.id && tab.exited })) {
      return
    }
    store.markExited(event.payload.id, null)
  }).catch(function (error) {
    reportCaught('terminal.idleClosed.watch', error, 'warning')
  })
}

/** 冷启动时 Rust 侧车可能还没注册好命令：重试 4 次，仍失败返回 null */
async function listTerminalSessions(): Promise<TerminalInfo[] | null> {
  let attempt = 0
  let lastError: unknown = null
  while (attempt < 4) {
    try {
      return await Terminal.GET_TERMINALS()
    } catch (error) {
      lastError = error
      console.warn('[terminal] bootstrap 暂失败，重试中:', error)
      attempt += 1
      if (attempt >= 4) break
      await new Promise(function (resolve) {
        window.setTimeout(resolve, 250 * attempt)
      })
    }
  }
  reportCaught('terminal.bootstrapSessions', lastError, 'warning')
  return null
}

function applyListedSessions(listed: TerminalInfo[]): SyncResult {
  const store = useTerminalStore.getState()
  const listedIds = new Set(
    listed.map(function (session) {
      return session.id
    })
  )

  // list ↔ tabs：Rust 已不存在的 agent/restored tab 摘掉（不 kill，Hub 里本就没了）
  for (const tab of [...store.tabs]) {
    if ((tab.origin === 'agent' || tab.restored) && !listedIds.has(tab.id)) {
      store.removeTab(tab.id)
    }
  }

  for (const session of listed) {
    store.hydrateSession({
      id: session.id,
      cwd: session.cwd,
      pid: session.pid,
      origin: session.id.startsWith('agent:') ? 'agent' : 'user'
    })
  }

  const hasAgent = listed.some(function (session) {
    return session.id.startsWith('agent:')
  })
  // 后台同步只补「面板没开 / active 失效」，不抢用户正在看的页签
  if (hasAgent) {
    useTerminalStore.getState().restoreAgentPanel({ onlyIfHidden: true })
  }
  return { sessions: listed, recovered: hasAgent }
}

let bootstrapInFlight: Promise<SyncResult> | null = null
/** 每发起一轮 +1；跑完发现不是最新一轮就丢弃结果 */
let bootstrapGeneration = 0

/**
 * 启动 / 右栏 mount：把 Rust 存活会话灌回 tabs。
 * 有 `agent:` 会话时掀开面板（页面重载后仍可管理正在跑的命令）。
 */
function syncTerminals(options: SyncOptions = {}): Promise<SyncResult> {
  if (bootstrapInFlight && options.force !== true) return bootstrapInFlight

  const generation = ++bootstrapGeneration
  const task = (async function (): Promise<SyncResult> {
    const listed = await listTerminalSessions()
    if (listed === null) return { sessions: [], recovered: false }
    if (generation !== bootstrapGeneration) {
      // 有更新的一轮已经跑过：这批结果可能已经过时，直接丢弃
      console.debug('[terminal] bootstrap 结果过期，丢弃', { generation, latest: bootstrapGeneration })
      return { sessions: listed, recovered: false }
    }
    return applyListedSessions(listed)
  })().finally(function () {
    if (bootstrapInFlight === task) bootstrapInFlight = null
  })

  bootstrapInFlight = task
  return task
}

/**
 * 「进终端页时一定要看到一个**活的** shell」。
 *
 * 先把后台存活会话灌回来；当前 active 不是活会话时先切到别的活会话，
 * 一个活的都没有才新开一个空 shell —— 已退出的 tab 留着让用户自己关，
 * 不能抢占激活位（否则点「终端」只会看到一屏旧输出，像没反应）。
 */
async function ensureTerminalTab(cwd: string | null): Promise<void> {
  useTerminalStore.getState().openPanel()

  /** 把 active 落到某个活着的 tab；返回当前是否存在活 tab */
  function activateLiveTab(): boolean {
    const store = useTerminalStore.getState()
    const active = store.tabs.find(function (tab) {
      return tab.id === store.activeId
    })
    if (active && !active.exited) return true
    const live = store.tabs.find(function (tab) {
      return !tab.exited
    })
    if (!live) return false
    store.writeActive(live.id)
    return true
  }

  if (activateLiveTab()) {
    // 已有活会话：仍然同步一次，避免后台新会话缺席
    void syncTerminals()
    return
  }
  // 本地没有活会话：刷新后 tabs 可能是空的（PTY 还在 Rust 侧），先灌回来再判断
  await syncTerminals()
  if (activateLiveTab()) return
  if (!cwd) return
  useTerminalStore.getState().newTab(cwd)
}

export { ensureTerminalTab, syncTerminals, watchAgentTerm, watchIdleExit }
export type { AgentRunEvent, SyncOptions, SyncResult }
