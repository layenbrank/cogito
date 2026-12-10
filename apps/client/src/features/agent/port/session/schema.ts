/**
 * 会话端口的形状。没有 IO。
 */
import type {
  CreateElicitationRequest,
  RequestPermissionRequest,
  SessionUpdate
} from '@agentclientprotocol/sdk'
import type { TurnItem } from '@cogito/agent-runtime/agentd/turn'
import type { ChatStreamEvent } from '@cogito/chat/ports'

import type { AgentMode } from '@/features/persist'

/** ACP stdio MCP 条目（与 SDK 的 McpServer 同形） */
interface AcpMcpServer {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

/**
 * 一轮 prompt 的产出。
 *
 * `update` 是**原始** ACP 通知（映射成什么由调用方决定：新路径走 `stream.ts` 映射表，
 * 旧路径仍用自己的归一化）；`approval` / `elicitation` 已经带上 UI 要的形态，
 * 同时留着原始 params 给「自绘对话框」这类消费者。
 */
type ThreadRunItem =
  | { kind: 'update'; update: SessionUpdate }
  /**
   * 补历史重放（`session/load`）：`update` 形状与 `update` 项相同，但正文是每条消息的
   * **完整**文本 —— 调用方必须用 `{ ...context, replace: true }` 映射，否则正文翻倍。
   */
  | { kind: 'replay'; update: SessionUpdate }
  | { kind: 'approval'; event: ChatStreamEvent; params: RequestPermissionRequest }
  | { kind: 'elicitation'; event: ChatStreamEvent; params: CreateElicitationRequest }
  /**
   * 已经解析好的共享事件（不经 ACP 映射表）。
   *
   * 目前只有一处：审批回执落地后的 `tool-approval-settled`。它必须**立刻**到 UI，
   * 否则消息要等到 `tool-result` 才离开 requires-action，而工具可能跑几分钟。
   */
  | { kind: 'event'; event: ChatStreamEvent }
  | { kind: 'stop'; stopReason: string }

/** 正在跑的那一轮（本地侧只需要「能取消」与「能塞事件」）。 */
interface LiveRun {
  controller: AbortController
  /**
   * agentd 202 回包里的 runID（拿到之前是 null）。
   *
   * 取消必须点对点：不带 runID 的取消是 fire-and-forget，可能在下一轮开始后才到，
   * 把刚发出去的那一轮当场掐死（「停止后重发，一句没出就结束」）。
   */
  runIDRef: { current: string | null }
  /** 把「已拍板」立刻塞回这一轮的事件流（票据属于哪一轮，就塞哪一轮） */
  inject: (item: TurnItem) => void
}

interface ThreadSession {
  threadID: string
  /** agentd 里的 goose session id（首轮跑完从 `/threads/:id/state` 读回） */
  sessionID: string | null
  MCPServers: AcpMcpServer[]
  run: LiveRun | null
  /**
   * 这一轮的模式（消息快照算出来的）。
   *
   * 恢复订阅时只能用**当初那一轮**的模式：用户中途切了档，按现在的档判定会把
   * 正在跑的这轮审批成拒绝（F-013）。跑完清空。
   */
  agentMode: AgentMode | null
  /** 事件流游标：断线重连 / 恢复时从这里续读 */
  lastSeq: number
  /** 事件流所属的 agentd 进程；与 sync 不同说明 agentd 重启过，游标必须丢弃 */
  epoch: string | null
}

interface McpServerEntry {
  name: string
  isEnabled: () => boolean
  buildSpec: (sessionID: string, readOnly: boolean) => Promise<AcpMcpServer | null>
}

interface BuiltinMcpSwitches {
  local: boolean
  corex: boolean
}

interface ThreadPromptInput {
  text: string
  systemText?: string
  workspaceID?: string | null
  cwd?: string | null
  /** 本轮要用哪个 provider（goose 的 providerId，即本地 provider 行的 `kind`） */
  providerID?: string
  modelID?: string
  /**
   * 要不要给这一轮挂 MCP 工具（默认挂）。
   *
   * 内联改写传 `false`：那条链路上没有审批 UI，一旦模型真的要写东西，用户只看到
   * 「卡住」直到票据超时（F-015）。不挂工具是确定性方案，比在提示词里恳求模型别用可靠。
   */
  withTools?: boolean
  /**
   * 本轮的模式（消息快照算出来的）。
   *
   * 以前这一轮只认会话偏好：重新生成一条「执行」模式的老消息时，提示词要它动手、
   * 而审批与 goose 会话档还按**当前**（可能已改成计划）的档锁只读 → 写工具全被拒，
   * 表现为「模型说要做、然后什么也没发生」（F-013）。不传 = 按会话偏好。
   */
  agentMode?: AgentMode
  /**
   * 显式指定本轮工具面是否只读（缺省按模式推）。
   *
   * 定时任务的只读档不是 `plan` 模式，但同样不能拿到写工具：让它走同一条
   * `COGITO_READ_ONLY` 通道，比在审批层拒绝可靠 —— 后者会让模型收到
   * `DECLINED_RESPONSE` 后放弃取证。
   */
  readOnlyTools?: boolean
  signal?: AbortSignal
}

export type {
  AcpMcpServer,
  BuiltinMcpSwitches,
  LiveRun,
  McpServerEntry,
  ThreadPromptInput,
  ThreadRunItem,
  ThreadSession
}
