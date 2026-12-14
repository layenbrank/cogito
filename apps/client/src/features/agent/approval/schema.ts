/**
 * 审批子域的类型与校验。没有 IO。
 */
import type { ApprovalMode } from '@/features/persist'

import { APPROVAL_META } from './constant'

/** 一条等在父会话里的子任务审批 */
interface SubagentApproval {
  /** 与 ACP 票据同一个 id：回执靠它定位 */
  toolCallID: string
  /** 子会话 id（回执落在这一条线程上） */
  threadID: string
  jobID: string
  jobTitle: string
  toolName: string
  /** 工具参数原文：卡片自己决定怎么显示（命令 / 路径 / 标题） */
  input: unknown
  createdAt: number
}

function isApprovalMode(value: string): value is ApprovalMode {
  return Object.hasOwn(APPROVAL_META, value)
}

export { isApprovalMode }
export type { SubagentApproval }
