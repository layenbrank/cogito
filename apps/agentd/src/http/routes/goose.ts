/**
 * goose 管理面的路由（`/goose/*`）。
 *
 * ## 这一组为什么可以最先从 `agent-server.ts` 里搬走
 *
 * 它不碰 thread / run / 事件流：只做「白名单透传 + 入参校验」，
 * 依赖只有 goose 端口、allowlist、validation。反过来，如果继续留在协议壳里，
 * 任何人都能顺手在这些端点上加业务逻辑 —— 那才是真正的风险。
 *
 * ## 三层防线（顺序不能换）
 *
 * 1. **方法白名单**（`isAllowedGooseMethod`）：`session/prompt` / `session/new` 刻意不在表里，
 *    前者必须走 `/runs` 才有单飞与事件流，后者有具名端点要跟 thread 绑定；
 * 2. **配置项白名单**（`isAllowedSessionConfigID`）：不认识的一律拒，不透传成「万能配置写口」；
 * 3. **信任边界**（`validateCwd` / `validateMcpServers`）：路径必须在允许根内、命令必须在白名单里。
 */

import type { Express, Request, Response } from 'express'

import { isAllowedGooseMethod } from '@/goose/allowlist'
import { isAllowedSessionConfigID, validateCwd, validateMcpServers } from '@/domain/validation'
import type { ValidationLimits } from '@/domain/validation'
import { asyncHandler } from '@/http/middleware/async-handler'
import { sendError } from '@/http/errors'
import { GOOSE_CONFIG_BODY, GOOSE_INVOKE_BODY, GOOSE_MODE_BODY } from '@/http/dto/goose'

/** 这一组只需要 goose 的「发请求」能力 */
interface GooseRoutePort {
  request(method: string, params?: unknown): Promise<unknown>
  cancel(sessionId: string): Promise<void>
}

interface GooseRouteDeps {
  goose: GooseRoutePort | null
  limits: ValidationLimits | null
}

/** 任意路由参数（goose 这组用 `:sessionId`，没有 thread 语义） */
function toReadParam(req: Request, name: string): string {
  return String((req.params as Record<string, unknown>)[name] ?? '')
}

function mountGooseRoutes(app: Express, deps: GooseRouteDeps): void {
  const goose = deps.goose

  /** 把 `_goose/unstable/*` 的读接口套成 GET；未就绪一律 503（前端据此显示「正在启动」而不是空白）。 */
  function gooseGet(path: string, method: string, params?: Record<string, unknown>): void {
    app.get(path, function (_req: Request, res: Response) {
      if (!goose) {
        sendError(res, 'goose_unavailable', 'goose 还没就绪')
        return
      }
      goose.request(method, params ?? {}).then(
        function (result) {
          res.json(result ?? {})
        },
        function (error: unknown) {
          sendError(res, 'goose_request_failed', String(error))
        }
      )
    })
  }

  gooseGet('/goose/providers', '_goose/unstable/providers/list')
  gooseGet('/goose/extensions', '_goose/unstable/config/extensions/list')
  gooseGet('/goose/diagnostics', '_goose/unstable/diagnostics/get')
  gooseGet('/goose/defaults', '_goose/unstable/defaults/read')
  gooseGet('/goose/sessions', 'session/list')

  /**
   * 白名单透传：前端要用的 `_goose/unstable/*` 方法走这一条。
   *
   * 不在表里一律 403，不能让透传变成万能代理。
   */
  app.post('/goose/invoke', function (req: Request, res: Response) {
    if (!goose) {
      sendError(res, 'goose_unavailable', 'goose 还没就绪')
      return
    }
    const parsed = GOOSE_INVOKE_BODY.safeParse(req.body ?? {})
    if (!parsed.success) {
      sendError(res, 'method_required', '缺 method')
      return
    }
    if (!isAllowedGooseMethod(parsed.data.method)) {
      sendError(res, 'method_not_allowed', '这个方法不在透传白名单里', {
        method: parsed.data.method
      })
      return
    }
    goose.request(parsed.data.method, parsed.data.params ?? {}).then(
      function (result) {
        res.json(result ?? {})
      },
      function (error: unknown) {
        sendError(res, 'goose_request_failed', String(error))
      }
    )
  })

  app.post(
    '/goose/sessions',
    asyncHandler(async function (req: Request, res: Response): Promise<void> {
      if (!goose) {
        sendError(res, 'goose_unavailable', 'goose 还没就绪')
        return
      }
      const body = (req.body ?? {}) as { cwd?: unknown; mcpServers?: unknown }
      const cwd = await validateCwd(body.cwd, deps.limits?.allowedRoots ?? [])
      if (!cwd.ok) {
        sendError(res, cwd.code, cwd.message)
        return
      }
      const servers = await validateMcpServers(body.mcpServers, {
        allowedCommands: deps.limits?.mcpAllowedCommands ?? [],
        allowBareCommand: deps.limits?.allowBareMcpCommand ?? false,
        allowArbitraryCommand: deps.limits?.allowArbitraryMcpCommand ?? false
      })
      if (!servers.ok) {
        sendError(res, servers.code, servers.message)
        return
      }
      try {
        const result = await goose.request('session/new', {
          cwd: cwd.value,
          mcpServers: servers.value
        })
        res.json(result ?? {})
      } catch (error) {
        sendError(res, 'goose_request_failed', String(error))
      }
    })
  )

  app.post('/goose/sessions/:sessionId/mode', function (req: Request, res: Response) {
    if (!goose) {
      sendError(res, 'goose_unavailable', 'goose 还没就绪')
      return
    }
    const parsed = GOOSE_MODE_BODY.safeParse(req.body ?? {})
    if (!parsed.success) {
      sendError(res, 'mode_id_required', '缺 modeId')
      return
    }
    // 权限档是 `configOptions` 里的一项（`configId: 'mode'`）；`session/set_mode` 是陷阱：
    // goose 会宽容返回 `{}` 但**不改状态**，于是“设了 approve 却仍然直接执行”。
    goose
      .request('session/set_config_option', {
        sessionId: toReadParam(req, 'sessionId'),
        configId: 'mode',
        value: parsed.data.modeId
      })
      .then(
        function (result) {
          res.json(result ?? {})
        },
        function (error: unknown) {
          sendError(res, 'goose_request_failed', String(error))
        }
      )
  })

  app.post('/goose/sessions/:sessionId/config', function (req: Request, res: Response) {
    if (!goose) {
      sendError(res, 'goose_unavailable', 'goose 还没就绪')
      return
    }
    const body = (req.body ?? {}) as { configId?: unknown; value?: unknown }
    // 与 `/mode` 对齐：不认识的 configId 一律拒绝，不透传成「万能配置写口」
    if (!isAllowedSessionConfigID(body.configId)) {
      sendError(res, 'config_id_not_allowed', '这个 configId 不在白名单里', {
        configId: body.configId
      })
      return
    }
    const parsed = GOOSE_CONFIG_BODY.safeParse(req.body ?? {})
    if (!parsed.success) {
      sendError(res, 'config_invalid', 'config 请求体形状不合法')
      return
    }
    goose
      .request('session/set_config_option', {
        sessionId: toReadParam(req, 'sessionId'),
        configId: parsed.data.configId,
        value: parsed.data.value
      })
      .then(
        function (result) {
          res.json(result ?? {})
        },
        function (error: unknown) {
          sendError(res, 'goose_request_failed', String(error))
        }
      )
  })

  app.post('/goose/sessions/:sessionId/cancel', function (req: Request, res: Response) {
    if (!goose) {
      sendError(res, 'goose_unavailable', 'goose 还没就绪')
      return
    }
    goose.cancel(toReadParam(req, 'sessionId')).then(
      function () {
        res.status(202).json({ ok: true })
      },
      function (error: unknown) {
        sendError(res, 'goose_cancel_failed', String(error))
      }
    )
  })
}

export { mountGooseRoutes }
export type { GooseRouteDeps, GooseRoutePort }
