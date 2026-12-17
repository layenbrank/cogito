/**
 * 共享 chat 层：领域类型 + 端口接口 + assistant-ui 适配器。
 *
 * 环境无关是硬约束：本包只能依赖 React / assistant-ui，不得引入 Node、Electron、`chrome.*`。
 * 端口由 app 各自实现，当前只有 `apps/studio`：
 * - `apps/studio`：历史走主进程 IPC（Drizzle），模型走 MessagePort（agent 运行时：
 *   个人模型用自带 Key，组织模型用登录令牌，链路与工具/审批完全一致）
 * - `apps/extension`：暂未接入本包
 *
 * 事件相关类型（消息 parts 粒度）的唯一源在 `@cogito/agent-protocol/events`；
 * 本文件保留 `Chat*` 别名以兼容既有消费者（extension / studio 不改源码）。
 */
import type {
  AgentEvent,
  ApprovalOption,
  ApprovalOptionKind,
  Command,
  ElicitationSchema,
  PlanEntry,
  SchemaField,
  SessionMode,
  Usage
} from '@cogito/agent-protocol/events'

/** 会话（线程）元数据 */
interface ChatThread {
  id: string
  title: string
  pinned: boolean
  /** epoch ms */
  updatedAt: number
  providerID: string | null
  /** 归属的工作区（app 侧用它分组会话）；未绑定 / 区已删时为 null */
  workspaceID: string | null
}

/**
 * 一条消息的持久化行 —— assistant-ui 的存储契约，列名不可改名：
 * `{ id, parent_id, format, content }`（见 drizzle/schema/chat.ts）。
 * `content` 是该 `format` 对应适配器 encode 出的不透明字符串。
 */
interface ChatStoredMessage {
  id: string
  parentID: string | null
  format: string
  content: string
}

/** 历史端口：会话与消息的读写（studio / extension 各实现一份） */
interface ChatHistoryPort {
  /** 置顶优先、最近活动在前 */
  findThreads(): Promise<ChatThread[]>
  findThread(id: string): Promise<ChatThread | null>
  createThread(input?: {
    title?: string
    providerID?: string | null
    workspaceID?: string | null
  }): Promise<ChatThread>
  updateThread(
    id: string,
    patch: { title?: string; pinned?: boolean; workspaceID?: string | null }
  ): Promise<ChatThread>
  deleteThread(id: string): Promise<void>
  /** 按时间升序返回整条会话 */
  findMessages(input: { threadID: string }): Promise<ChatStoredMessage[]>
  appendMessage(input: { threadID: string } & ChatStoredMessage): Promise<void>
  updateMessage(input: { id: string; format?: string; content?: string }): Promise<void>
  /** 删除消息（含其后继分支，由实现方决定级联语义） */
  deleteMessages(input: { ids: string[] }): Promise<void>
}

/** 模型目标：由 app 注入（当前选中的 provider / 模型） */
interface ChatTarget {
  providerID: string
  model: string
}

/** 随用户消息发出的图片。data 是 data URL，共享层不解释像素 */
interface ChatImage {
  mediaType: string
  data: string
}

interface ChatRunMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  /**
   * 随消息一起发出的附件/引用名单（文件名或路径）。
   * 共享层只传递标签，怎么解释（工作区相对路径 / 上传文件 id）由 app 决定。
   * 图片不放这里：图片内容在 `images`。
   */
  attachments?: readonly string[]
  /** 只有用户消息会带。模型看不看得见由 app 在发送前决定 */
  images?: readonly ChatImage[]
  /**
   * 消息自定义元数据（`ThreadMessage.metadata.custom` 原样透传）。
   *
   * 共享层**不解释**里面的键，怎么用由 app 决定 —— 目前 app 用它带「这条消息
   * 是用哪个模式发的」快照，重新生成时据此复现原模式而不是当前模式。
   */
  metadata?: Readonly<Record<string, unknown>>
}

interface ChatRunInput {
  messages: ChatRunMessage[]
  /**
   * 宿主侧扩展（模型能力、审批策略、沙箱根…）。
   * 形状由各 app 自己定义与校验 —— 共享层只负责把它原样传给端口实现。
   */
  host?: Record<string, unknown>
}

type ChatUsage = Usage

/** 审批选项类别：与 assistant-ui 的 `ToolApprovalOptionKind` 同义（两边都要能用） */
type ChatApprovalOptionKind = ApprovalOptionKind

/** 一次审批能给出的决定。`id` 是宿主给的不透明标识（ACP 即 `optionId`） */
type ChatApprovalOption = ApprovalOption

/** 计划条目（ACP `plan` 更新带来的整份计划；缺省字段表示未标注） */
type ChatPlanEntry = PlanEntry

/** 权限模式：goose 原生 4 档（不是 studio 的 `ask|auto|readonly`） */
type ChatMode = SessionMode

/** 可选项名单（斜杠命令 / agent mention）：端口只传名字与说明，怎么触发由 app 定 */
type ChatCommand = Command

/** 追问表单字段：JSON Schema 的一个子集，够渲染输入控件即可 */
type ChatSchemaField = SchemaField

type ChatElicitationSchema = ElicitationSchema

/** 追问回执（UI → 宿主）：`action: 'cancel'` 时不带 `content` */
interface ChatElicitationResponse {
  elicitationId: string
  action: 'accept' | 'cancel'
  /** `accept` 时按 `schema.fields` 填的值 */
  content?: Record<string, unknown>
}

/** 模型流事件（纯数据，跨进程/跨网络都用这一套）；唯一源见 `@cogito/agent-protocol/events` */
type ChatStreamEvent = AgentEvent

/** 工具审批回执（渲染进程 → 宿主）：由 UI 决定是否放行 */
interface ChatToolApproval {
  toolCallId: string
  approved: boolean
  /** 选中的具体选项（ACP 即 `optionId`）；只有多选项审批才带 */
  optionId?: string
}

/** 模型端口：一次生成的事件流（实现方必须响应 `signal` 中止） */
interface ChatModelPort {
  /** 当前选中的 provider/模型；未配置时返回 null，由适配器抛可展示的错误。异步：配置来自 IPC/Dexie */
  findTarget(): Promise<ChatTarget | null>
  run(input: ChatRunInput & ChatTarget, signal: AbortSignal): AsyncIterable<ChatStreamEvent>
  /**
   * 回答一次工具审批（事件流里出现过 `tool-approval-request`）。
   * 实现方须把它转到**发起这次审批的那次运行**；返回 `false` 表示这次审批已经不在等待中
   * （运行结束 / 工具已跑完），调用方据此如实提示用户，而不是假报成功。
   */
  respondToApproval?(input: ChatToolApproval): boolean
  /**
   * 审批卡的实时状态：`'pending'` 等人答复、`boolean` 已拍板、`null` 既无票据也无回执。
   *
   * 宿主不提供时，UI 退回「只按消息快照渲染」—— 历史重建出来的旧卡仍会显示成待审批。
   */
  findApprovalState?(toolCallId: string): 'pending' | boolean | null
  /**
   * 回答一次结构化追问（事件流里出现过 `elicitation-request`）。
   * 与审批同理：返回 `false` 表示这次追问已经不在等待中，调用方据此如实提示用户。
   */
  respondToElicitation?(input: ChatElicitationResponse): boolean
}

/** 给联合类型每个成员补上字段（分发式条件类型） */
type WithRunID<T> = T extends unknown ? T & { runID: string } : never

/**
 * MessagePort 传输的请求（渲染进程 → 主进程）。
 * 只有 studio（Electron）用这套信封；extension 走 HTTPS + AI SDK 数据流，不涉及。
 */
type ChatPortRequest =
  | ({ kind: 'start'; runID: string } & ChatTarget & ChatRunInput)
  | { kind: 'abort'; runID: string }
  | ({ kind: 'tool-approval'; runID: string } & ChatToolApproval)

/**
 * MessagePort 传输的事件（主进程 → 渲染进程）：共享事件形状 + 运行 id。
 * 一个端口上可能同时跑多个运行，用 `runID` 区分。
 */
type ChatPortEvent = WithRunID<ChatStreamEvent>

export type {
  ChatApprovalOption,
  ChatApprovalOptionKind,
  ChatCommand,
  ChatElicitationResponse,
  ChatElicitationSchema,
  ChatHistoryPort,
  ChatImage,
  ChatMode,
  ChatModelPort,
  ChatPlanEntry,
  ChatPortEvent,
  ChatPortRequest,
  ChatRunInput,
  ChatRunMessage,
  ChatSchemaField,
  ChatStoredMessage,
  ChatStreamEvent,
  ChatTarget,
  ChatThread,
  ChatToolApproval,
  ChatUsage
}
