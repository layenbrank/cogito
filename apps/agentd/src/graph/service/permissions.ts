/**
 * 每个 goose 会话写一次硬禁用（`never_allow`）。
 *
 * goose 的 `auto` 档直接 Allow，不看后面任何审批。黑盒 shell 只能靠
 * `permission.yaml` 的 `never_allow` 拦住，所以这次写入必须发生在会话建立时，
 * 不能等用户去点「切审批档 / 切模式 / Goal」。
 */

import { listHardDenyToolNames } from '@cogito/agent-protocol/policy'

import { ACP_TOOLS_DENY, ACP_TOOLS_LIST, EVENT_TOOLS_SURFACE, NEVER_ALLOW } from '@/graph/constant'
import type { SyncHardDenyInput } from '@/graph/schema'

/**
 * 把「黑盒 shell / 原厂写工具」写成 `never_allow`，**每个会话一次**。
 *
 * ## 为什么必须在 agentd 做
 *
 * goose 的权限判定是「`user` 段 → 只读 annotation → `smart_approve` 段 → 默认问」，
 * 而 `auto` 档直接 Allow、根本不看后面任何一道 —— 所以黑盒 shell 在 `auto` 档下
 * **只能靠 permission.yaml 的 `never_allow` 拦**。旧实现把这次写入挂在客户端
 * 「切审批档 / 切模式 / Goal 启停」三个动作上：全新会话、全新安装，在用户碰过
 * 那三处之前，`permission.yaml` 里没有任何一条 `never_allow`... 而系统提示却
 * 已经告诉模型「shell 已被禁用」。把写入放到会话建立这一层，才是「不可遗漏」。
 *
 * 失败**不拦这一轮**：不进缓存，下一轮重试。
 */
async function syncHardDeny(input: SyncHardDenyInput): Promise<void> {
  if (input.synced.has(input.sessionId)) return
  try {
    const listed = (await input.client.request(ACP_TOOLS_LIST, {
      sessionId: input.sessionId
    })) as {
      tools?: Array<{ name?: unknown }>
    }
    const names: string[] = []
    for (const tool of listed.tools ?? []) {
      if (typeof tool.name === 'string' && tool.name.length > 0) names.push(tool.name)
    }
    // 工具面是**固定前缀成本**：工具数量与 schema 字节每轮都要随 system 一起走。
    // 没有这个基线，「关掉几个扩展能省多少」就只能猜。
    input.logEvent?.(EVENT_TOOLS_SURFACE, {
      threadID: input.threadID,
      gooseSessionId: input.sessionId,
      count: listed.tools?.length ?? 0,
      schemaBytes: Buffer.byteLength(JSON.stringify(listed.tools ?? []), 'utf8')
    })
    const denied = listHardDenyToolNames(names)
    if (denied.length > 0) {
      await input.client.request(ACP_TOOLS_DENY, {
        toolPermissions: denied.map(function (toolName) {
          return { toolName, permission: NEVER_ALLOW }
        })
      })
    }
    input.synced.add(input.sessionId)
  } catch (error) {
    console.warn(`[agent] 同步硬禁用失败（下一轮重试）：${String(error)}`)
  }
}

export { syncHardDeny }
