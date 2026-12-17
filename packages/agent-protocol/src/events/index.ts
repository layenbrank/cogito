/**
 * 规范 agent 事件模型（纯数据，跨进程/跨网络/跨语言契约的 TypeScript 唯一源）。
 *
 * 形状与 assistant-ui 的 message parts 同构：一个 `AgentEvent` 就是一条可以累积成
 * 消息快照的增量/覆盖事件。宿主（agentd / 云端 service 投影）负责把底层协议
 * （ACP / compute step）翻译到这里；客户端适配器只消费这一套。
 *
 * `blockID` 用于把同一段文本（或同一段推理）的增量归组。
 */

/** 审批选项类别：与 assistant-ui 的 `ToolApprovalOptionKind` 同义（两边都要能用） */
type ApprovalOptionKind = 'allow-once' | 'allow-always' | 'reject-once' | 'reject-always'

/** 一次审批能给出的决定。`id` 是宿主给的不透明标识（ACP 即 `optionId`） */
interface ApprovalOption {
  id: string
  kind: ApprovalOptionKind
  label?: string
}

/** 计划条目（ACP `plan` 更新带来的整份计划；缺省字段表示未标注） */
interface PlanEntry {
  content: string
  status?: 'pending' | 'in_progress' | 'completed'
  priority?: 'high' | 'medium' | 'low'
}

/** 会话权限模式：goose 原生 4 档（不是 ui 的 `ask|auto|readonly`） */
type SessionMode = 'auto' | 'approve' | 'smart_approve' | 'chat'

/** 可选项名单（斜杠命令 / agent mention） */
interface Command {
  name: string
  description?: string
}

/** 追问表单字段：JSON Schema 的一个子集，够渲染输入控件即可 */
interface SchemaField {
  name: string
  type: 'string' | 'number' | 'integer' | 'boolean' | 'enum'
  required?: boolean
  default?: unknown
  description?: string
  enumValues?: readonly { value: string; label?: string }[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
}

interface ElicitationSchema {
  title?: string
  description?: string
  fields: readonly SchemaField[]
}

interface Usage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

/** 工具调用涉及的文件位置（自动化目录边界校验用；不用于渲染） */
interface ToolLocation {
  path: string
}

/** 一轮里工具调用的审批选项（ACP `options`；缺省时 UI 用允许 / 拒绝一对） */
type ToolApprovalOption = ApprovalOption

type AgentEvent =
  | {
      kind: 'text'
      blockID: string
      text: string
      /**
       * 覆盖语义：`text` 是这一块的**完整文本**，宿主应改写已有内容而不是接着追加。
       *
       * 只有「补历史」路径会给（goose `session/load` 重放的是每消息聚合文本）；
       * 正常流式一律是增量。不区分的话，重放会让正文翻倍。
       */
      replace?: boolean
    }
  | { kind: 'reasoning'; blockID: string; text: string; replace?: boolean }
  | { kind: 'tool-call'; toolCallId: string; toolName: string; input: unknown }
  | {
      kind: 'tool-approval-request'
      toolCallId: string
      toolName: string
      input: unknown
      /** 给用户看的一句话（工具自己给，缺失时由 UI 兜底） */
      prompt?: string
      /** 可选决定（ACP 的 `options`）；缺省时 UI 用允许 / 拒绝一对 */
      options?: readonly ToolApprovalOption[]
      /** 工具声明的目标位置（宿主从 ACP `toolCall.locations` 转来） */
      locations?: readonly ToolLocation[]
    }
  | { kind: 'plan'; entries: readonly PlanEntry[] }
  | {
      /** 结构化追问（ACP `elicitation/create` 的 form 模式）：UI 按 `schema` 渲染表单 */
      kind: 'elicitation-request'
      elicitationId: string
      schema: ElicitationSchema
      prompt?: string
    }
  | { kind: 'mode-update'; mode: SessionMode }
  | { kind: 'commands-update'; commands: readonly Command[] }
  /** 上下文窗口占用（不是 token 账本）：侧栏用量条用 */
  | { kind: 'context-usage'; used: number; size: number }
  | {
      kind: 'tool-result'
      toolCallId: string
      toolName: string
      output: unknown
      isError?: boolean
    }
  | {
      /** 工具执行中的进度（ACP `tool_call_update` 的 `in_progress`） */
      kind: 'tool-progress'
      toolCallId: string
      toolName: string
      output: unknown
    }
  | {
      /** 回执没被受理：发起这次审批的那次运行已经不在等待它了 */
      kind: 'tool-approval-failed'
      toolCallId: string
      message: string
    }
  | {
      /** 用户刚刚拍板了这次审批（宿主在回执被受理后立刻推送） */
      kind: 'tool-approval-settled'
      toolCallId: string
      approved: boolean
    }
  | { kind: 'finish'; finishReason: string; usage: Usage }
  | { kind: 'aborted'; usage?: Usage }
  | { kind: 'error'; message: string; usage?: Usage }

export type {
  AgentEvent,
  ApprovalOption,
  ApprovalOptionKind,
  Command,
  ElicitationSchema,
  PlanEntry,
  SchemaField,
  SessionMode,
  ToolApprovalOption,
  ToolLocation,
  Usage
}
