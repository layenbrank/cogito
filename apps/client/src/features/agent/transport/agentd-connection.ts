/**
 * goose 配置面的传输层：配置 API 只需要 `agent.request(method, params)`，底层走 agentd 的
 * `/goose/invoke`。这里定义最小 `GooseConnection` 形状，客户端不再依赖 ACP SDK 类型。
 *
 * 旧版（建 wss、initialize、反向请求路由、退出清会话）已全部收进 agentd，这里只剩「发请求」。
 */

import { forgetEndpoint, invokeGoose } from './agentd-rpc'

/** 配置面唯一需要的连接能力；参数/返回仍是 goose 方法原样。 */
interface GooseConnection {
  agent: {
    request<T = unknown>(method: string, params?: unknown): Promise<T>
  }
}

/** 会话层与配置面共用的句柄形状；`needsProviderAuth` / `canLoadSession` 已无消费者但保留。 */
interface AgentdHandle {
  connection: GooseConnection
  needsProviderAuth: boolean
  canLoadSession: boolean
}

let cached: AgentdHandle | null = null

function buildConnection(): GooseConnection {
  return {
    agent: {
      request<T = unknown>(method: string, params?: unknown): Promise<T> {
        return invokeGoose(method, (params ?? {}) as Record<string, unknown>) as Promise<T>
      }
    }
  }
}

/**
 * 拿一个「A2 形状」的连接。
 *
 * agentd 未就绪时**不抛**：调用方（如设置页）本来就会自己 `waitGooseReady`，
 * 这里抛只会多一层重复错误文案。
 */
function findAcpHandle(): Promise<AgentdHandle> {
  if (cached) return Promise.resolve(cached)
  cached = {
    connection: buildConnection(),
    // 组织网关的 provider 由 Rust 侧声明式注册（`cogito:provider:ensure`），不需要交互式 auth
    needsProviderAuth: false,
    // 会话连续性由 agentd 的 checkpoint 负责，不再依赖 goose 的 `session/load`
    canLoadSession: true
  }
  return Promise.resolve(cached)
}

/** agentd 重启后必须重建（令牌变了）。 */
function clearAcpHandle(): void {
  cached = null
  forgetEndpoint()
}

export { clearAcpHandle, findAcpHandle }
export type { AgentdHandle, GooseConnection }
