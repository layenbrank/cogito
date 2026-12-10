/**
 * Goose 方法名、配置键、MCP 服务器名、会话前缀、超时。
 *
 * 桌面侧有两条通道写同一批键：agentd 白名单 `invokeGoose`，以及还握着 ACP
 * 连接时的 `connection.agent.request`。键名只留这一份。
 */

const GOOSE_CONFIG_READ = '_goose/unstable/config/read'
const GOOSE_CONFIG_UPSERT = '_goose/unstable/config/upsert'
const GOOSE_DEFAULTS_READ = '_goose/unstable/defaults/read'
const GOOSE_DEFAULTS_SAVE = '_goose/unstable/defaults/save'

const GOOSE_PROVIDERS_LIST = '_goose/unstable/providers/list'
const GOOSE_PROVIDERS_CONFIG_READ = '_goose/unstable/providers/config/read'
const GOOSE_PROVIDERS_CONFIG_SAVE = '_goose/unstable/providers/config/save'
const GOOSE_PROVIDERS_INVENTORY_REFRESH = '_goose/unstable/providers/inventory/refresh'
const GOOSE_PROVIDERS_READINESS_CHECK = '_goose/unstable/providers/readiness/check'

const GOOSE_TOOLS_LIST = '_goose/unstable/tools/list'
const GOOSE_TOOLS_PERMISSIONS_SET = '_goose/unstable/tools/permissions/set'

/** 已开会话里立刻改思考档 */
const GOOSE_SESSION_SET_CONFIG_OPTION = 'session/set_config_option'
const GOOSE_THINKING_CONFIG_ID = 'thinking_effort'

const CONFIG_TEMPERATURE = 'GOOSE_TEMPERATURE'
/** 自动压缩阈值：goose 侧读的就是这个全局键 */
const CONFIG_AUTO_COMPACT_THRESHOLD = 'GOOSE_AUTO_COMPACT_THRESHOLD'
/** Desktop 同款 0.8：占用到 80% 就压 */
const AUTO_COMPACT_THRESHOLD = 0.8
/** 允许用户调整的区间：太低会把刚建立的上下文立刻压掉，太高等于不压 */
const AUTO_COMPACT_RANGE = { min: 0.5, max: 0.95 } as const
/** 思考强度：goose 全局键，枚举 off/low/medium/high/max（与 cogito 五档同名） */
const CONFIG_THINKING_EFFORT = 'GOOSE_THINKING_EFFORT'
const THINKING_EFFORTS = ['off', 'low', 'medium', 'high', 'max'] as const

const MCP_SERVER_COREX = 'corex'
/**
 * 本地工具面的 server 名是 `local` 而不是 `cogito`：goose 用 `<server>__` 拼工具全名，
 * 叫 `cogito` 会得到 `cogito__cogito_workspace_read`。
 */
const MCP_SERVER_LOCAL = 'local'
/** 桥侧会话绑定前缀，拼在 ACP session id 前面 */
const GOOSE_ACP_PREFIX = 'goose-acp:'
const COREX_ENV_DATA_DIR = 'COREX_DATA_DIR'
const COREX_ENV_SESSION = 'COREX_MCP_SESSION'
/** 偏好与 `VITE_COREX_MCP` 用 `'0'` 表示关掉 */
const MCP_SWITCH_OFF = '0'

const READY_TIMEOUT_MS = 30_000
const READY_FALLBACK_POLL_MS = 1_000
/** 补历史请求的最小间隔：同一 thread 反复刷新时不要每次都拉一遍完整历史 */
const REPLAY_THROTTLE_MS = 60_000
const REPLAY_ERROR_LIMIT = 200
const INVENTORY_POLL_MS = 100
const INVENTORY_TIMEOUT_MS = 30_000
/** 已写入用量的 runID 只留最近这么多条；再旧的交给唯一索引挡重复 */
const USAGE_RUN_LIMIT = 500

export {
  AUTO_COMPACT_RANGE,
  AUTO_COMPACT_THRESHOLD,
  CONFIG_AUTO_COMPACT_THRESHOLD,
  CONFIG_TEMPERATURE,
  CONFIG_THINKING_EFFORT,
  COREX_ENV_DATA_DIR,
  COREX_ENV_SESSION,
  GOOSE_ACP_PREFIX,
  GOOSE_CONFIG_READ,
  GOOSE_CONFIG_UPSERT,
  GOOSE_DEFAULTS_READ,
  GOOSE_DEFAULTS_SAVE,
  GOOSE_PROVIDERS_CONFIG_READ,
  GOOSE_PROVIDERS_CONFIG_SAVE,
  GOOSE_PROVIDERS_INVENTORY_REFRESH,
  GOOSE_PROVIDERS_LIST,
  GOOSE_PROVIDERS_READINESS_CHECK,
  GOOSE_SESSION_SET_CONFIG_OPTION,
  GOOSE_THINKING_CONFIG_ID,
  GOOSE_TOOLS_LIST,
  GOOSE_TOOLS_PERMISSIONS_SET,
  INVENTORY_POLL_MS,
  INVENTORY_TIMEOUT_MS,
  MCP_SERVER_COREX,
  MCP_SERVER_LOCAL,
  MCP_SWITCH_OFF,
  READY_FALLBACK_POLL_MS,
  READY_TIMEOUT_MS,
  REPLAY_ERROR_LIMIT,
  REPLAY_THROTTLE_MS,
  THINKING_EFFORTS,
  USAGE_RUN_LIMIT
}
