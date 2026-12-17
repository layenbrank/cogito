/**
 * 工具审批与结构化追问的回执路由（`/threads/:id/approvals|elicitations`）。
 *
 * ## 为什么是「挂住 ACP 回包 + 独立回执」而不是 `interrupt()`
 *
 * `session/request_permission` 是在 `session/prompt` **还没返回**时从 goose 推上来的，
 * 用 `interrupt()` 会把当前节点打断、丢掉那次 `await`；resume 只能重发 prompt，
 * 等于把已经算了一半的回合扔掉。所以闸门挂住回包，等用户点完再写回。
 *
 * ## 越权与幂等
 *
 * - 票据不属于该 thread → 404（**不**回「存在但越权」，避免跨线程探测）；
 * - 已结案的票据再回执 → 同样 404（客户端重复点击不该报 500）；
 * - `optionId` 不在可选集合内 → 400（前端 bug，要能看出来）。
 */

import type { Express, Request, Response } from 'express'

import type { ApprovalHub } from '@/application/gates/approvals'
import type { ElicitationDecision, ElicitationHub } from '@/application/gates/elicitations'
import { sendError } from '@/http/errors'

interface GateRouteDeps {
  approvals: ApprovalHub | null
  elicitations: ElicitationHub | null
}

function toReadThreadID(req: Request): string {
  return String(req.params.threadId ?? '')
}

function toReadParam(req: Request, name: string): string {
  return String((req.params as Record<string, unknown>)[name] ?? '')
}

function mountGateRoutes(app: Express, deps: GateRouteDeps): void {
  const approvals = deps.approvals
  const elicitations = deps.elicitations

  app.get('/threads/:threadId/approvals', function (req: Request, res: Response) {
    if (!approvals) {
      sendError(res, 'approvals_unavailable', '审批通道还没就绪')
      return
    }
    res.json({ approvals: approvals.pending(toReadThreadID(req)) })
  })

  app.post('/threads/:threadId/approvals/:requestId', function (req: Request, res: Response) {
    if (!approvals) {
      sendError(res, 'approvals_unavailable', '审批通道还没就绪')
      return
    }
    const body = (req.body ?? {}) as { optionId?: string | null; cancelled?: boolean }
    const optionId = body.cancelled === true ? null : (body.optionId ?? null)
    const result = approvals.settleFor(toReadThreadID(req), toReadParam(req, 'requestId'), optionId)
    if (result === 'not_found') {
      sendError(res, 'approval_not_found', '这张审批票不存在或已结案')
      return
    }
    if (result === 'invalid_option') {
      sendError(res, 'invalid_option', '这个回执不在可选集合里')
      return
    }
    res.json({ ok: true, optionId })
  })

  // 结构化追问（`elicitation/create`）：与审批同一套「停下来等人」，只是回执形状不同。
  app.get('/threads/:threadId/elicitations', function (req: Request, res: Response) {
    if (!elicitations) {
      sendError(res, 'elicitations_unavailable', '追问通道还没就绪')
      return
    }
    res.json({ elicitations: elicitations.pending(toReadThreadID(req)) })
  })

  app.post('/threads/:threadId/elicitations/:requestId', function (req: Request, res: Response) {
    if (!elicitations) {
      sendError(res, 'elicitations_unavailable', '追问通道还没就绪')
      return
    }
    const body = (req.body ?? {}) as {
      action?: unknown
      content?: Record<string, unknown>
    }
    // 宿主侧统一映射：UI 的 cancel 与 ACP 的 decline 同义（不中止整轮，只是这张表不填）；
    // 认不出的 action 一律 decline（fail-closed，绝不放行）。
    const action = body.action === 'accept' ? 'accept' : 'decline'
    const decision: ElicitationDecision =
      action === 'accept' ? { action: 'accept', content: body.content ?? {} } : { action }
    const settled = elicitations.settleFor(
      toReadThreadID(req),
      toReadParam(req, 'requestId'),
      decision
    )
    if (!settled) {
      sendError(res, 'elicitation_not_found', '这张追问票不存在或已结案')
      return
    }
    res.json({ ok: true, action })
  })
}

export { mountGateRoutes }
export type { GateRouteDeps }
