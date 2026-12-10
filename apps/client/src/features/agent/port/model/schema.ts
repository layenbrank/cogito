/**
 * 模型端口的形状。没有 IO。
 */
import type { ChatRunInput } from '@cogito/chat/ports'

/** 宿主扩展：本轮运行要用哪个会话（thread = 本地会话行） */
interface AgentRunHost {
  threadID: string
  workspaceID: string | null
}

/**
 * 端口覆盖：给「另一个宿主」（磁贴内 dock）用。
 *
 * dock 的会话不挂在聊天页上，所以不能读全局场景；系统提示与收尾副作用都改由调用方给。
 */
interface ModelPortOverrides {
  /** 覆盖系统提示（不传则按当前场景 + 能力地图） */
  findSystemText?: (input: ChatRunInput) => string
  /**
   * 覆盖本轮要发的话：把「可见消息」与「发给模型的组合提示词」解耦。
   * 一键动作只在输入框里显示一句短标签，真正带全文/选区/定义的提示词走这里。
   * 不传则直接用最后一条用户消息的文本（`visibleText`）。
   */
  findUserText?: (input: ChatRunInput, visibleText: string) => string
  /** 回合正常收尾（未取消）时的钩子；传了就不再走 directive / plan 的全局副作用 */
  onFinish?: (capturedText: string, host: AgentRunHost) => void
}

export type { AgentRunHost, ModelPortOverrides }
