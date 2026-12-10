/**
 * 模型端口的节拍与空用量占位。
 * ACP 的 `usage_update` 报的是上下文窗口占用，不是本次运行的 token 账，所以这里不编造数字。
 */
import type { ChatUsage } from '@cogito/chat/ports'

/** 目标推进的租约续期节拍：远小于 `TURN_LEASE_MS`（10 分钟），长任务也不会被判成中断 */
const GOAL_LEASE_RENEW_MS = 30_000

const RUN_USAGE: ChatUsage = {}

export { GOAL_LEASE_RENEW_MS, RUN_USAGE }
