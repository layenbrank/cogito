/**
 * 浏览器工具路由：`GET /browser/status` + `POST /browser/call`。
 *
 * 谁调它：宿主侧（Rust `bridge/app_tools.rs`）在收到 `cogito_browser_read|act|wait`
 * 时转发过来。原因：工具目录与审批在 Rust/前端；agentd 再经 JSON 行 RPC 转给
 * 独立 `browser-worker`（Playwright SEA 侧车）。桥本身的形状（`{ok,value|error}`）保持不变，
 * 模型侧不用改。
 *
 * 鉴权由外层 `bearerAuth` 统一做（`server.ts` 里 `/health` 之后就是它），
 * 所以这里只管形状。
 */

import type { Express, Request, Response } from 'express'

import { browserStatus, callBrowserTool, handles } from '@/browser/call'

interface CallBody {
  name?: unknown
  arguments?: unknown
}

export function mountBrowserRoutes(app: Express): void {
  app.get('/browser/status', function (_req: Request, res: Response) {
    void browserStatus().then(function (status) {
      res.json(status)
    })
  })

  app.post('/browser/call', function (req: Request, res: Response) {
    const body = (req.body ?? {}) as CallBody
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) {
      res.status(400).json({ ok: false, error: '缺少 name' })
      return
    }
    if (!handles(name)) {
      res.status(400).json({ ok: false, error: `${name} 不由 agentd 执行（宿主侧负责）` })
      return
    }
    // 工具级失败一律 200 + ok:false：调用方（Rust 桥）只按这个字段判成败，
    // 用 4xx/5xx 会把「页面里没这个元素」误报成传输故障。
    void callBrowserTool(name, body.arguments ?? {}).then(
      function (value) {
        res.json({ ok: true, value })
      },
      function (error: unknown) {
        res.json({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    )
  })
}
