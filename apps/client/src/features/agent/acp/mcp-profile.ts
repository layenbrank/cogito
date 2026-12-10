import { isReadOnlyTurn } from '@/features/agent/effective-approval'
import type { AgentMode } from '@/features/persist'

/**
 * cogito-mcp 的**会话级工具面档**。
 *
 * plan / ask 是只读人设：写工具根本不出现在 `tools/list` 里，模型不会调用，
 * 也就不会收到“用户拒绝”的 `DECLINED_RESPONSE` 而放弃取证。
 *
 * 为什么用环境变量而不是命令行参数：
 * - goose 的会话复用指纹包含 env（`fingerprintMcpServers`），切到执行模式时 env 变了，
 *   agentd 会自动重开会话 —— 不会把只读工具面带进执行轮；
 * - 命令行参数同样进指纹，但 env 更贴近“本次会话的配置”，也不需要改 MCP 的启动命令。
 */
const READ_ONLY_ENV = 'COGITO_READ_ONLY'

interface CogitoMcpServerSpec {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

interface BuildCogitoMcpInput {
  name: string
  /** cogito-mcp 可执行文件绝对路径 */
  mcpPath: string
  bridgeUrl: string
  tokenFile: string
  /** 形如 `goose-acp:<sessionID>`，桥侧据此做会话绑定 */
  sessionID: string
  readOnly: boolean
}

/**
 * 本轮要不要拿掉写工具。调用方已经算过（例如定时任务的只读档）就用那个结果；
 * 没算过则按会话模式（`isReadOnlyTurn`）。
 */
function resolveReadOnlyTools(
  threadID: string,
  explicit?: boolean,
  agentMode?: AgentMode
): boolean {
  if (explicit !== undefined) return explicit
  return isReadOnlyTurn(threadID, agentMode)
}

function buildCogitoMcpServer(input: BuildCogitoMcpInput): CogitoMcpServerSpec {
  const env = [
    { name: 'COGITO_BRIDGE_URL', value: input.bridgeUrl },
    { name: 'COGITO_BRIDGE_TOKEN_FILE', value: input.tokenFile },
    { name: 'COGITO_SESSION_ID', value: input.sessionID }
  ]
  if (input.readOnly) env.push({ name: READ_ONLY_ENV, value: '1' })
  return {
    name: input.name,
    command: input.mcpPath,
    args: [],
    env
  }
}

export { READ_ONLY_ENV, buildCogitoMcpServer, resolveReadOnlyTools }
export type { BuildCogitoMcpInput, CogitoMcpServerSpec }
