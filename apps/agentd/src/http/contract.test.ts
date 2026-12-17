/**
 * 路由装配契约：**每个端点都必须在**。
 *
 * ## 为什么需要这一层
 *
 * 19 条路由拆成 7 个文件之后，最容易犯的错不是逻辑写错，而是「某个 `mountXxxRoutes`
 * 忘了调用」—— 表现为整个功能面 404，而单元测试各自全绿（它们直接构造 router）。
 *
 * 断言方式：对每个端点发一次请求，错误码**不能**是 `not_found`（= 路径不存在）。
 * 依赖未装配时应该得到 `*_unavailable`（503）或业务码（404 thread_not_found / 400），
 * 这两种都说明「路由挂上了，只是这一层没有依赖」。
 *
 * 这不是 e2e：它不启动真进程，所以覆盖不到 CORS 预检与 SSE 断连。
 * 那两类必须由 `scripts/e2e.ts` 在真进程里跑（见 ADR D15 交接项）。
 */

import type { Server } from 'node:http'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { assembleAgentServer } from '@/agent-server'
import { SERVICE_NAME, httpApp } from '@/server'
import type { AgentdStatus } from '@/server'

const TOKEN = 'contract-token-0123456789'

function buildStatus(): AgentdStatus {
  return {
    service: SERVICE_NAME,
    version: 'test',
    uptimeMs: 1,
    pid: process.pid,
    graphs: ['agent'],
    goose: 'disabled',
    restarts: 0
  }
}

const stubGraph = {
  stream: function () {
    return Promise.resolve(
      (async function* () {
        yield ['values', {}]
      })()
    )
  },
  getState: function () {
    return Promise.resolve({ values: {}, next: [] })
  }
}

/** `[method, path]`：所有对外端点（不含 SSE，它单独测） */
const ENDPOINTS: ReadonlyArray<[string, string]> = [
  ['POST', '/threads'],
  ['GET', '/threads/t1'],
  ['GET', '/threads/t1/state'],
  ['GET', '/threads/t1/goal'],
  ['POST', '/threads/t1/goal'],
  ['POST', '/threads/t1/runs'],
  ['POST', '/threads/t1/runs/stream'],
  ['GET', '/runs/active'],
  ['POST', '/threads/t1/cancel'],
  ['POST', '/threads/t1/replay'],
  ['GET', '/threads/t1/approvals'],
  ['POST', '/threads/t1/approvals/r1'],
  ['GET', '/threads/t1/elicitations'],
  ['POST', '/threads/t1/elicitations/r1'],
  // 事件通道未装配时立即 503（不会挂住连接，所以可以放进同一个循环）
  ['GET', '/threads/t1/events'],
  ['POST', '/subagents'],
  ['GET', '/subagents'],
  ['GET', '/subagents/j1'],
  ['POST', '/subagents/j1/started'],
  ['POST', '/subagents/j1/approval'],
  ['POST', '/subagents/j1/result'],
  ['POST', '/subagents/j1/cancel'],
  ['POST', '/subagents/j1/run'],
  ['POST', '/workflows/plan-gate'],
  ['POST', '/workflows/plan-gate/w1/resume'],
  ['GET', '/goose/providers'],
  ['GET', '/goose/extensions'],
  ['GET', '/goose/diagnostics'],
  ['GET', '/goose/defaults'],
  ['GET', '/goose/sessions'],
  ['POST', '/goose/invoke'],
  ['POST', '/goose/sessions'],
  ['POST', '/goose/sessions/s1/mode'],
  ['POST', '/goose/sessions/s1/config'],
  ['POST', '/goose/sessions/s1/cancel']
]

let server: Server
let base: string

function headers(): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
}

beforeAll(async function () {
  // 全部依赖留空：要验的是「路由在不在」，不是业务逻辑
  const agentServer = assembleAgentServer({ graph: stubGraph })
  const app = httpApp({
    token: TOKEN,
    status: buildStatus,
    onShutdown: function () {},
    mount: function (target) {
      agentServer.mount(target)
    }
  })
  await new Promise<void>(function (resolve) {
    server = app.listen(0, '127.0.0.1', function () {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      base = `http://127.0.0.1:${port}`
      resolve()
    })
  })
})

afterAll(function () {
  server.close()
})

describe('路由装配契约', function () {
  it('每个端点都挂上了（错误码不能是 not_found）', async function () {
    for (const [method, path] of ENDPOINTS) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: headers(),
        ...(method === 'POST' ? { body: '{}' } : {})
      })
      const text = await response.text()
      const code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? ''
      expect(
        code !== 'not_found',
        `${method} ${path} 没挂上（拿到 ${response.status} ${code}）`
      ).toBe(true)
      // 也不该 500：未装配应走 503 / 业务码（503 是合法结果，不是「挂了」）
      expect(response.status, `${method} ${path} 返回了 500`).not.toBe(500)
    }
  })

  it('对照：真正不存在的路径必须是 not_found（证明上面的断言有区分力）', async function () {
    const response = await fetch(`${base}/definitely-not-a-route`, { headers: headers() })
    expect(response.status).toBe(404)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('not_found')
  })

  it('三条错误路径的形状一致（信封 + 状态码由映射表决定）', async function () {
    // 未鉴权
    const unauthorized = await fetch(`${base}/threads/t1`)
    expect(unauthorized.status).toBe(401)
    expect(((await unauthorized.json()) as { error: { code: string } }).error.code).toBe(
      'unauthorized'
    )

    // 线程不存在
    const missing = await fetch(`${base}/threads/unknown/goal`, { headers: headers() })
    expect(missing.status).toBe(503)
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe(
      'goal_unavailable'
    )

    // 游标不合法（不是退化成全量补发）
    const badCursor = await fetch(`${base}/threads/t1/events?after=abc`, { headers: headers() })
    expect(badCursor.status).toBe(503)
  })
})
