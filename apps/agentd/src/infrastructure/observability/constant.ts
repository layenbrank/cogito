/**
 * 结构化日志的行前缀与服务名。
 *
 * 前缀必须稳定：Tauri 父进程按 `AGENTD_EVENT ` 拆行，和握手行 `AGENTD_READY` 分开。
 * pino 只负责 JSON；这一层把前缀加回去。
 */

/** stdout 上每条 pino JSON 的前缀（写入时后面再跟一个空格）。 */
const AGENTD_EVENT_PREFIX = 'AGENTD_EVENT'

/** pino `base.service`。 */
const SERVICE_NAME = 'cogito-agentd'

export { AGENTD_EVENT_PREFIX, SERVICE_NAME }
