/**
 * 领域错误：跨层携带「失败语义」的唯一类型。
 *
 * 现状是 40 条路由各自拼 `{ error, message }`，同一个含义（线程不存在 / goose 未就绪）
 * 有 9 种形状，客户端只能按文案猜。这里把「错误码 + HTTP 状态」定成稳定契约：
 * 客户端按 `code` 分支，文案可以随时改。
 *
 * 为什么状态码映射放在 domain：application 层报错时用它表达「这是什么失败」，
 * 路由层只负责序列化。映射表在这里是唯一事实源，路由不再各自决定 404 还是 409。
 */

/**
 * 稳定错误码：出现在 HTTP 响应体里，**改名等于破坏契约**。
 *
 * 取值为 snake_case；新增只追加，不复用旧名表达新含义。
 */
const ERROR_CODES = [
  // ── 线程 ───────────────────────────────────────────────────────────────
  /** 线程没在 agentd 登记（重启后客户端未重新 POST /threads 也会命中） */
  'thread_not_found',
  /** `thread_id` 缺失 */
  'thread_id_required',
  /** `thread_id` 形状不合法（字符集/长度） */
  'thread_id_invalid',
  /** `thread_id` 过长 */
  'thread_id_too_long',
  /** 登记表满了且全在忙：客户端应稍后重试 */
  'thread_limit_reached',

  // ── 轮次 / 租约 ────────────────────────────────────────────────────────
  /** 同一 thread 已有活跃轮，且当前调用方无权抢占 */
  'run_active',
  /** 请求里的 runID 与当前这一轮不符（迟到的取消 / 旧轮回调） */
  'run_mismatch',
  /** 另一个客户端持有写者租约 */
  'writer_lease_held',

  // ── 补历史 ─────────────────────────────────────────────────────────────
  /** 同一线程正在补历史 */
  'replay_in_flight',
  /** goose 侧 `session/load` 失败 */
  'replay_failed',

  // ── 请求体 / 游标 ──────────────────────────────────────────────────────
  /** 请求体形状不合法（zod 边界） */
  'input_invalid',
  /** 单轮运行不接受 workflow resume command */
  'command_unsupported',
  /** 字段值不合法（信任边界） */
  'validation_failed',
  /** `?after=` 不是合法游标 */
  'after_invalid',
  /** `?epoch=` 不是合法标识 */
  'epoch_invalid',

  // ── 工作目录 ───────────────────────────────────────────────────────────
  'cwd_required',
  'cwd_invalid',
  'cwd_too_long',
  'cwd_not_absolute',
  'cwd_not_allowed',
  'cwd_not_found',
  'cwd_not_directory',
  /** 允许根本身取不到（配置错 / 目录被删）：不是客户端能改的 */
  'cwd_root_unavailable',

  // ── MCP ────────────────────────────────────────────────────────────────
  'mcp_servers_invalid',
  'mcp_servers_too_many',
  'mcp_server_invalid',
  'mcp_server_name_invalid',
  'mcp_server_duplicate',
  'mcp_command_invalid',
  'mcp_command_not_found',
  'mcp_command_not_allowed',
  'mcp_command_not_absolute',
  'mcp_args_invalid',
  'mcp_args_too_many',
  'mcp_env_invalid',
  'mcp_env_name_invalid',
  'mcp_env_value_invalid',
  'mcp_env_too_many',

  // ── goose ──────────────────────────────────────────────────────────────
  /** goose 未托管 / 未就绪 */
  'goose_unavailable',
  /** goose 方法调用失败 */
  'goose_request_failed',
  /** ACP cancel 失败 */
  'goose_cancel_failed',
  /** `POST /goose/invoke` 缺 method */
  'method_required',
  /** 方法不在白名单里 */
  'method_not_allowed',
  /** `session/set_config_option` 缺 modeId */
  'mode_id_required',
  /** configId 不在白名单里 */
  'config_id_not_allowed',
  /** config 请求体形状不合法 */
  'config_invalid',

  // ── 目标 ───────────────────────────────────────────────────────────────
  /** 目标存储未装配 */
  'goal_unavailable',
  /** 目标请求不合法 */
  'goal_invalid',
  /** 目标 runID 与当前目标不符 */
  'goal_run_mismatch',
  /** 目标处理内部失败 */
  'goal_failed',
  /** 未知 action */
  'goal_action_invalid',
  /** 任务 id 不在当前目标里 */
  'task_not_found',
  /** 工作流 id 不存在或没有挂起的人工闸门 */
  'workflow_not_found',

  // ── 任务状态（todo / plan） ───────────────────────────────────
  /** 任务状态存储未装配 */
  'tasks_unavailable',
  /** 任务状态请求不合法 */
  'tasks_invalid',

  // ── 闸门（审批 / 追问） ────────────────────────────────────────────────
  /** 审批通道未装配 */
  'approvals_unavailable',
  /** 追问通道未装配 */
  'elicitations_unavailable',
  /** 票据不存在 / 不属于该线程 / 已结案 */
  'approval_not_found',
  'elicitation_not_found',
  /** 回执不在可选集合内 */
  'invalid_option',

  // ── 事件流 ─────────────────────────────────────────────────────────────
  /** 事件通道未装配 */
  'events_unavailable',

  // ── 通用 ───────────────────────────────────────────────────────────────
  /** bearer 缺失或错误 */
  'unauthorized',
  /** 路径不存在 */
  'not_found',
  /** 兜底：未预期异常，对外不暴露内部细节 */
  'internal'
] as const

type ErrorCode = (typeof ERROR_CODES)[number]

/**
 * code → HTTP 状态：唯一映射表（`Record` 保证新增 code 时有编译期提醒）。
 *
 * 约定：**同一个 code 永远同一个状态**。要表达「有时 404 有时 409」就说明其实是两个 code。
 */
const STATUS_BY_CODE: Record<ErrorCode, number> = {
  thread_not_found: 404,
  thread_id_required: 400,
  thread_id_invalid: 400,
  thread_id_too_long: 400,
  thread_limit_reached: 429,

  run_active: 409,
  run_mismatch: 409,
  writer_lease_held: 409,

  replay_in_flight: 409,
  replay_failed: 502,

  input_invalid: 400,
  command_unsupported: 400,
  validation_failed: 400,
  after_invalid: 400,
  epoch_invalid: 400,

  cwd_required: 400,
  cwd_invalid: 400,
  cwd_too_long: 400,
  cwd_not_absolute: 400,
  cwd_not_allowed: 400,
  cwd_not_found: 400,
  cwd_not_directory: 400,
  cwd_root_unavailable: 500,

  mcp_servers_invalid: 400,
  mcp_servers_too_many: 400,
  mcp_server_invalid: 400,
  mcp_server_name_invalid: 400,
  mcp_server_duplicate: 400,
  mcp_command_invalid: 400,
  mcp_command_not_found: 400,
  mcp_command_not_allowed: 403,
  mcp_command_not_absolute: 400,
  mcp_args_invalid: 400,
  mcp_args_too_many: 400,
  mcp_env_invalid: 400,
  mcp_env_name_invalid: 400,
  mcp_env_value_invalid: 400,
  mcp_env_too_many: 400,

  goose_unavailable: 503,
  goose_request_failed: 502,
  goose_cancel_failed: 502,
  method_required: 400,
  method_not_allowed: 403,
  mode_id_required: 400,
  config_id_not_allowed: 400,
  config_invalid: 400,

  goal_unavailable: 503,
  goal_invalid: 400,
  goal_run_mismatch: 409,
  goal_failed: 500,
  goal_action_invalid: 400,
  task_not_found: 404,
  workflow_not_found: 404,

  tasks_unavailable: 503,
  tasks_invalid: 400,

  approvals_unavailable: 503,
  elicitations_unavailable: 503,
  approval_not_found: 404,
  elicitation_not_found: 404,
  invalid_option: 400,

  events_unavailable: 503,

  unauthorized: 401,
  not_found: 404,
  internal: 500
}

/**
 * 可安全外传的业务错误。
 *
 * `message` 是**给用户看的**（中文、可操作），不是堆栈；需要机器判断的放 `details`。
 */
class ApiError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = STATUS_BY_CODE[code]
    if (details) this.details = details
  }
}

function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError
}

/**
 * 任意异常 → `ApiError`。
 *
 * 未知异常一律归 `internal`：路由层据此回 500，而不把内部消息（可能含路径、SQL）
 * 当成用户可读文案外传。原始异常由调用方负责留痕（`logger.error`）。
 */
function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  return new ApiError('internal', 'agentd 内部错误')
}

export { ApiError, ERROR_CODES, STATUS_BY_CODE, isApiError, toApiError }
export type { ErrorCode }
