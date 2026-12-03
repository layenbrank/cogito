/**
 * goose 管理面的请求体契约（`/goose/*`）。
 *
 * 这些端点只做「形状 + 白名单」两层：形状在这里，语义白名单在
 * `goose/allowlist.ts`（方法名）与 `validation.ts`（session config id、cwd、MCP 命令）。
 * 越过这两层的一律拒绝 —— 透传端点不能变成万能代理。
 */

import { z } from 'zod'

/** 非空字符串：空串与纯空白都算缺失 */
const NON_EMPTY = z.string().trim().min(1)

/** `POST /goose/invoke`：白名单方法的透传 */
const GOOSE_INVOKE_BODY = z.object({
  method: NON_EMPTY,
  /** 原样转发给 goose；形状由被调方法决定 */
  params: z.unknown().optional()
})

/** `POST /goose/sessions`：新建会话（cwd / mcpServers 由 validation 层校验） */
const GOOSE_SESSION_BODY = z.object({
  cwd: z.string().optional(),
  mcpServers: z.array(z.unknown()).optional()
})

/** `POST /goose/sessions/:id/mode`：权限档是 `configOptions` 里 `configId: 'mode'` 那一项 */
const GOOSE_MODE_BODY = z.object({
  modeId: NON_EMPTY
})

/** `POST /goose/sessions/:id/config`：configId 白名单在 `isAllowedSessionConfigID` */
const GOOSE_CONFIG_BODY = z.object({
  configId: NON_EMPTY,
  value: z.unknown()
})

export { GOOSE_CONFIG_BODY, GOOSE_INVOKE_BODY, GOOSE_MODE_BODY, GOOSE_SESSION_BODY }
