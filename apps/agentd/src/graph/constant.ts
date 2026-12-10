/**
 * 编排图的限额、goose 方法名、硬禁用配置与日志事件名。
 *
 * 白名单里已经有的方法从 `goose/allowlist.ts` 导入。
 * `tools/permissions/set` 不在透传面：它能把 `never_allow` 改回 `always_allow`。
 */

import { ACP_PROMPT_SET, ACP_SET_CONFIG, ACP_TOOLS_LIST } from '@/goose/allowlist'

/**
 * 进程内 session 表的上限。
 *
 * 单个 thread 会建多个 session（goose 重启、换 cwd 都会重建），再乘上线程上限，
 * 取 5000 既盖住正常使用，也不让长时间运行的表无限长。
 */
const MAX_TRACKED_SESSIONS = 5_000

/**
 * 单轮工具调用上限：超过就主动取消这一轮。
 *
 * 失控循环是单轮成本最高的事故形态（一次能烧掉整轮预算），而 ACP 没有「轮次预算」——
 * 只能在 `tool_call` 上数。80 远高于正常任务（常见 5–30），又能在跑飞时止损。
 */
const MAX_TOOL_CALLS = 80

/** 系统提示摘要只留前若干位十六进制，不存全文。 */
const HASH_HEX_LENGTH = 16

/** goose `permission.yaml` 的硬禁用档。`auto` 档只认这一条。 */
const NEVER_ALLOW = 'never_allow'

/** `session/set_config_option` 里权限档的 configId。 */
const SESSION_MODE_ID = 'mode'

/** `system-prompt/set` 按 key 追加，不替换整段系统提示。 */
const PROMPT_APPEND = 'append'

/** 附加系统提示的 key（`append` 模式下按它替换，而不是再堆一段）。 */
const PROMPT_KEY = 'cogito'

/**
 * 写工具权限。不进 `/goose/invoke` 白名单，只在建会话时由 agentd 内部调用。
 */
const ACP_TOOLS_DENY = '_goose/unstable/tools/permissions/set'

/** 工具面基线：数量与 schema 字节，用来看「关掉扩展能省多少」。 */
const EVENT_TOOLS_SURFACE = 'tools.surface'

/** 单轮工具调用越过上限，准备取消。 */
const EVENT_LOOP_GUARD = 'run.loop_guard'

const EVENT_TOOL_FAILED = 'tool.failed'
const EVENT_TOOL_COMPLETED = 'tool.completed'

/** 每轮结束的成本画像（日志 + `metrics` 事件共用这个名字）。 */
const EVENT_RUN_METRICS = 'run.metrics'

export {
  ACP_PROMPT_SET,
  ACP_SET_CONFIG,
  ACP_TOOLS_DENY,
  ACP_TOOLS_LIST,
  EVENT_LOOP_GUARD,
  EVENT_RUN_METRICS,
  EVENT_TOOL_COMPLETED,
  EVENT_TOOL_FAILED,
  EVENT_TOOLS_SURFACE,
  HASH_HEX_LENGTH,
  MAX_TOOL_CALLS,
  MAX_TRACKED_SESSIONS,
  NEVER_ALLOW,
  PROMPT_APPEND,
  PROMPT_KEY,
  SESSION_MODE_ID
}
