/**
 * 本轮注入的 MCP：corex 与本地工具面。新增服务器加一行 `MCP_SERVERS`，不改轮次编排。
 * 单项 `buildSpec` 抛错只跳过该服务器，不挡整轮。
 */
import { POST_BRIDGE_INFO } from '@/apis/agent-runtime'
import { GET_SIDECAR_STATUS } from '@/apis/directive'
import { buildCogitoMcpServer, resolveReadOnlyTools } from '@/features/agent/backends/local/mcp-profile'
import { readWikiApiConfig } from '@/features/knowledge/wiki-api-config'
import {
  COREX_ENV_DATA_DIR,
  COREX_ENV_SESSION,
  GOOSE_ACP_PREFIX,
  MCP_SERVER_COREX,
  MCP_SERVER_LOCAL,
  MCP_SWITCH_OFF
} from '@/features/agent/session/port/constant'
import { findCorexMcpTools } from '@/features/agent/session/port/repository'
import type {
  AcpMcpServer,
  BuiltinMcpSwitches,
  McpServerEntry
} from '@/features/agent/session/port/schema'
import { BridgeInfoSchema } from '@/shared/ipc/specs/bridge'

function isCorexToolsEnabled(): boolean {
  try {
    if (import.meta.env.VITE_COREX_MCP === MCP_SWITCH_OFF) return false
    if (findCorexMcpTools() === MCP_SWITCH_OFF) return false
  } catch (error) {
    console.warn('[agent/session] 读取 corex-mcp 开关失败，按默认开启处理:', error)
  }
  return true
}

function isLocalMcpEnabled(): boolean {
  try {
    return readWikiApiConfig().mcpEnabled
  } catch (error) {
    console.warn('[agent/session] 读取本地工具面开关失败，按开启处理:', error)
    return true
  }
}

async function buildCorexSpec(sessionID: string): Promise<AcpMcpServer | null> {
  const status = await GET_SIDECAR_STATUS()
  const command = status.mcpPath?.trim()
  const dataDir = status.dataDir?.trim()
  if (!command || !dataDir) {
    console.info('[agent/session] 未注入 corex-mcp：缺少 mcpPath 或 dataDir')
    return null
  }
  return {
    name: MCP_SERVER_COREX,
    command,
    args: [],
    env: [
      { name: COREX_ENV_DATA_DIR, value: dataDir },
      { name: COREX_ENV_SESSION, value: `${GOOSE_ACP_PREFIX}${sessionID}` }
    ]
  }
}

async function buildLocalSpec(sessionID: string, readOnly: boolean): Promise<AcpMcpServer | null> {
  const info = BridgeInfoSchema.parse(await POST_BRIDGE_INFO(`${GOOSE_ACP_PREFIX}${sessionID}`))
  const command = info.mcpPath.trim()
  if (!command || !info.url.trim() || !info.tokenFile.trim()) {
    console.info('[agent/session] 未注入 cogito-mcp：缺少 mcpPath 或桥信息')
    return null
  }
  return buildCogitoMcpServer({
    name: MCP_SERVER_LOCAL,
    mcpPath: command,
    bridgeUrl: info.url,
    tokenFile: info.tokenFile,
    sessionID: `${GOOSE_ACP_PREFIX}${sessionID}`,
    readOnly
  })
}

const MCP_SERVERS: McpServerEntry[] = [
  {
    name: MCP_SERVER_COREX,
    isEnabled: isCorexToolsEnabled,
    buildSpec(sessionID) {
      return buildCorexSpec(sessionID)
    }
  },
  {
    name: MCP_SERVER_LOCAL,
    isEnabled: isLocalMcpEnabled,
    buildSpec(sessionID, readOnly) {
      return buildLocalSpec(sessionID, readOnly)
    }
  }
]

async function findSessionMcpServers(
  threadID: string,
  options?: { readOnly?: boolean }
): Promise<AcpMcpServer[]> {
  const readOnly = resolveReadOnlyTools(threadID, options?.readOnly)
  const servers: AcpMcpServer[] = []
  for (const entry of MCP_SERVERS) {
    if (!entry.isEnabled()) {
      if (entry.name === MCP_SERVER_LOCAL) {
        console.info('[agent/session] 未注入 cogito-mcp：设置中已关闭 MCP 侧车')
      }
      continue
    }
    try {
      const spec = await entry.buildSpec(threadID, readOnly)
      if (spec) servers.push(spec)
    } catch (error) {
      console.warn(`[agent/session] MCP ${entry.name} 注入失败，已跳过:`, error)
    }
  }
  return servers
}

function readBuiltinMcpSwitches(): BuiltinMcpSwitches {
  return { local: isLocalMcpEnabled(), corex: isCorexToolsEnabled() }
}

export { findSessionMcpServers, MCP_SERVERS, readBuiltinMcpSwitches }
