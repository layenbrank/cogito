/**
 * 模型端口的对外表面。运行、路由、提示词、收尾都交给 service。
 */
import type { ChatElicitationResponse, ChatModelPort, ChatToolApproval } from '@cogito/chat/ports'

import {
  findApprovalState as findSessionApprovalState,
  respondToApproval as settleApproval,
  respondToElicitation as settleElicitation
} from '@/features/agent/port/session'

import type { ModelPortOverrides } from './schema'
import { findChatTarget } from './service/route'
import { runModelTurn } from './service/run'

function buildModelPort(overrides: ModelPortOverrides = {}): ChatModelPort {
  return {
    /**
     * 端口契约是 Promise，解析本身是同步的（provider/model 都在本地 store 里）；
     * 唯一的异步点是分层路由的本地探测（S11），本地不可用时这里就换成云 provider。
     */
    async findTarget() {
      return findChatTarget()
    },

    async *run(input, signal) {
      yield* runModelTurn(input, signal, overrides)
    },

    /**
     * 回执：返回 `false` 表示这次审批已经不在等待中（跑完了 / 工具已跑过）。
     * 如实上报而不是假报成功 —— UI 要据此把卡片收敛并提示用户重发。
     */
    respondToApproval(input: ChatToolApproval): boolean {
      return settleApproval(input)
    },

    /**
     * 审批卡的实时状态：`'pending'` 等答复、`boolean` 已拍板、`null` 历史旧卡（已失效）。
     * 卡片靠它决定「还能不能点」，不依赖消息快照里那个可能过期的 `approved`。
     */
    findApprovalState(toolCallId: string): 'pending' | boolean | null {
      return findSessionApprovalState(toolCallId)
    },

    respondToElicitation(input: ChatElicitationResponse): boolean {
      return settleElicitation(input)
    }
  }
}

export { buildModelPort }
