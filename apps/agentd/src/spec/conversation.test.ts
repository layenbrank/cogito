/**
 * 一条完整对话的跨层链路：真 SQLite + 真闸门 + 真事件流，图用 stub 模拟 goose。
 *
 * ## 这层在测什么（与既有测试的分工）
 *
 * - `threads.test.ts` / `events.test.ts` / `goal-routes.test.ts` 各自测一段；
 * - 这里测**拼起来之后**的行为：一轮对话从 `POST /runs` 到 `settled` 的事件序列、
 *   审批/追问在「图内部挂住 → HTTP 回执 → 图继续」这条链上真的通、取消能收住长工具。
 *
 * 这些是最容易在重构（本轮的 7 个 router + 3 个 application 服务）里被拼错的地方：
 * 每一段单测都绿，但「审批广播没接到 eventHub」这种接缝错误只有拼起来才看得见。
 *
 * ## 为什么用 stub 图而不是真 goose
 *
 * goose 是外部进程；这里的契约是「agentd 如何在图执行期间与闸门/事件流交互」，
 * 用 generator 精确控制时序（在 yield 之间插入 `ask`）。真 goose 的协议形状由
 * `goose/*.test.ts` 守着。
 */

import type { Server } from 'node:http'
import { tmpdir } from 'node:os'

import { afterEach, describe, expect, it } from 'vitest'

import { assembleAgentServer } from '@/agent-server'
import { ApprovalHub } from '@/application/gates/approvals'
import { openDb } from '@/infrastructure/db'
import { ElicitationHub } from '@/application/gates/elicitations'
import { EventHub } from '@/application/events/hub'
import type { RunEvent } from '@/application/events/hub'
import { GoalStore } from '@/infrastructure/db/goal-store'
import { SessionRegistry } from '@/application/threads/session-registry'
import { SERVICE_NAME, httpApp } from '@/server'
import type { AgentdStatus } from '@/server'

const TOKEN = 'conversation-token-0123456789'
/** `cwd` 会在路由层校验存在性：用真实目录 */
const CWD = tmpdir()
const running: Server[] = []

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

function headers(): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
}

/**
 * 图拿到的 payload 是 `{ ...input, threadID }`（`run-service.normalizeInput` 归一化后的形状），
 * 不是嵌套的 `{ input: { threadID } }`。两个位置都认，免得改一处漏一处。
 */
function toThreadID(input: unknown): string {
  const record = (input ?? {}) as { threadID?: string; input?: { threadID?: string } }
  return record.threadID ?? record.input?.threadID ?? ''
}

interface Harness {
  base: string
  events: RunEvent[]
  approvals: ApprovalHub
  elicitations: ElicitationHub
  /** goose 收到的 ACP cancel（取消路径必须真的打过去） */
  gooseCancels: string[]
  close(): void
}

interface HarnessOptions {
  /** 图本体；`receiveGate` 用来在「图内部」挂住等人回执 */
  stream(input: unknown, hooks: Harness): Promise<AsyncIterable<unknown>>
  getState?(threadID: string): Promise<{ values: Record<string, unknown> }>
}

async function startServer(options: HarnessOptions): Promise<Harness> {
  const db = openDb(':memory:')
  const hub = new EventHub()
  const collected: RunEvent[] = []
  const approvalHub = new ApprovalHub()
  const elicitationHub = new ElicitationHub()
  const gooseCancels: string[] = []
  const sessions = new SessionRegistry()
  /** 补历史：`session/load` 的重放是通知，没人听就丢 */
  const updateListeners: Array<(sessionId: string, update: unknown) => void> = []

  // 收全量事件（unshift 一个订阅者即可：eventHub 的 subscribe 是按 threadID 的，
  // 这里要跨线程，所以直接包一层 emit）
  const originalEmit = hub.emit
  hub.emit = function (...args: Parameters<typeof originalEmit>) {
    const event = originalEmit.apply(hub, args)
    collected.push(event)
    return event
  }

  const harness: Harness = {
    base: '',
    events: collected,
    approvals: approvalHub,
    elicitations: elicitationHub,
    gooseCancels,
    close: function () {
      db.close()
    }
  }

  const agentServer = assembleAgentServer({
    graph: {
      stream: function (input: unknown) {
        return options.stream(input, harness)
      },
      getState: function (payload: unknown) {
        const threadID = (payload as { configurable?: { thread_id?: string } }).configurable
          ?.thread_id
        if (options.getState) return options.getState(threadID ?? '')
        return Promise.resolve({ values: { sessionId: 'session-1', cwd: CWD } })
      }
    },
    approvals: approvalHub,
    elicitations: elicitationHub,
    events: hub,
    sessions,
    goals: new GoalStore(db),
    goose: {
      request: function (method: string) {
        if (method === 'session/load') {
          for (const listener of updateListeners) {
            // 正文要留下，`usage_update` 不是「缺的那段正文」，应被过滤
            listener('session-1', { sessionUpdate: 'agent_message_chunk', content: '旧正文' })
            listener('session-1', { sessionUpdate: 'usage_update' })
            listener('other-session', { sessionUpdate: 'agent_message_chunk' })
          }
        }
        return Promise.resolve({})
      },
      cancel: function (sessionId: string) {
        gooseCancels.push(sessionId)
        return Promise.resolve()
      },
      onSessionUpdate: function (listener: (sessionId: string, update: unknown) => void) {
        updateListeners.push(listener)
        return function () {
          const index = updateListeners.indexOf(listener)
          if (index >= 0) updateListeners.splice(index, 1)
        }
      }
    }
  })

  const app = httpApp({
    token: TOKEN,
    status: buildStatus,
    onShutdown: function () {},
    mount: function (target) {
      agentServer.mount(target)
    }
  })

  harness.base = await new Promise<string>(function (resolve, reject) {
    const server = app.listen(0, '127.0.0.1', function () {
      running.push(server)
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
    server.on('error', reject)
  })
  return harness
}

async function startThread(base: string, threadID: string): Promise<void> {
  const response = await fetch(`${base}/threads`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ thread_id: threadID })
  })
  expect(response.status).toBe(200)
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise<void>(function (resolve) {
      setTimeout(resolve, 20)
    })
  }
  return check()
}

/** 已收尾的轮次（`settled` 帧）：多轮用例靠它数「第几轮跑完了」 */
function settledCount(harness: Harness): number {
  return harness.events.filter(function (event) {
    return event.kind === 'status' && (event.payload as { phase?: string }).phase === 'settled'
  }).length
}

/**
 * 读 SSE 直到出现某个标记。长连接不会自己结束，所以必须有超时 + 主动 cancel，
 * 否则测试文件会挂在 `reader.read()` 上直到 runner 超时。
 */
async function readSseUntil(
  response: Response,
  needle: string,
  timeoutMs = 2500
): Promise<string> {
  const body = response.body
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  const deadline = new Promise<null>(function (resolve) {
    timer = setTimeout(function () {
      resolve(null)
    }, timeoutMs)
  })
  try {
    while (!text.includes(needle)) {
      const next = await Promise.race([reader.read(), deadline])
      if (next === null || next.done) break
      text += decoder.decode(next.value, { stream: true })
    }
    return text
  } finally {
    if (timer) clearTimeout(timer)
    void reader.cancel().catch(function () {
      // 已经断开：不用再收尾
    })
  }
}

afterEach(async function () {
  const pending = running.splice(0)
  await Promise.all(
    pending.map(function (server) {
      return new Promise<void>(function (resolve) {
        server.close(function () {
          resolve()
        })
      })
    })
  )
})

describe('一轮对话', function () {
  it('202 → running → settled，正文 update 带 runID，state 可读回', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          yield ['values', { step: 1 }]
          yield ['updates', { node: 'goose' }]
        })()
      }
    })
    await startThread(harness.base, 'c1')

    const response = await fetch(`${harness.base}/threads/c1/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: '你好', cwd: CWD } })
    })
    expect(response.status).toBe(202)
    const { run_id: runID } = (await response.json()) as { run_id: string }
    expect(runID).toBeTruthy()

    expect(
      await waitFor(function () {
        return harness.events.some(function (event) {
          return (
            event.kind === 'status' &&
            (event.payload as { phase?: string }).phase === 'settled'
          )
        })
      })
    ).toBe(true)

    const phases = harness.events
      .filter(function (event) {
        return event.kind === 'status'
      })
      .map(function (event) {
        return (event.payload as { phase: string }).phase
      })
    expect(phases).toEqual(['running', 'settled'])

    // 状态事件与这一轮绑定（前端靠它判断「刚收到的终态是不是别人的」）
    const settled = harness.events.find(function (event) {
      return event.kind === 'status' && (event.payload as { phase: string }).phase === 'settled'
    })
    expect(settled?.runID).toBe(runID)
    expect((settled?.payload as { status: string } | undefined)?.status).toBe('success')

    // 图状态可读回（客户端刷新后靠它恢复）
    const state = await fetch(`${harness.base}/threads/c1/state`, { headers: headers() })
    expect(state.status).toBe(200)
    const body = (await state.json()) as { status: string; values: { sessionId?: string } }
    expect(body.status).toBe('idle')
    expect(body.values.sessionId).toBe('session-1')

    harness.close()
  })

  it('流式端点：metadata → 图 chunk → end', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          yield ['values', { reply: '答案' }]
        })()
      }
    })
    await startThread(harness.base, 'c2')

    const response = await fetch(`${harness.base}/threads/c2/runs/stream`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'hi', cwd: CWD } })
    })
    expect(response.status).toBe(200)
    const text = await response.text()

    expect(text).toContain('event: metadata')
    expect(text).toContain('event: values')
    expect(text).toContain('event: end')
    expect(text).toContain('"status":"success"')

    harness.close()
  })
})

describe('闸门（图内部挂住 → HTTP 回执 → 图继续）', function () {
  it('审批：回执 optionId 后图拿到决定', async function () {
    const decisions: Array<string | null> = []
    const harness = await startServer({
      stream: async function (input, hooks) {
        const threadID = toThreadID(input)
        return (async function* () {
          const decision = await hooks.approvals.ask({
            threadID,
            sessionId: 'session-1',
            toolCall: { title: 'run shell' },
            options: [
              { optionId: 'allow', name: '允许', kind: 'allow_once' },
              { optionId: 'deny', name: '拒绝', kind: 'reject_once' }
            ]
          })
          decisions.push(decision?.optionId ?? null)
          yield ['values', { decided: decision?.optionId }]
        })()
      }
    })
    await startThread(harness.base, 'c3')

    const started = await fetch(`${harness.base}/threads/c3/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(started.status).toBe(202)

    // 闸门开票后，前端从事件流里看到 approval 帧
    expect(
      await waitFor(function () {
        return harness.events.some(function (event) {
          return event.kind === 'approval'
        })
      })
    ).toBe(true)

    const ticket = harness.approvals.pending('c3')[0]
    expect(ticket).toBeTruthy()
    const settled = await fetch(
      `${harness.base}/threads/c3/approvals/${ticket.requestId}`,
      { method: 'POST', headers: headers(), body: JSON.stringify({ optionId: 'allow' }) }
    )
    expect(settled.status).toBe(200)

    expect(await waitFor(function () {
      return decisions.length === 1
    })).toBe(true)
    expect(decisions[0]).toBe('allow')
    // 结案也要广播（其它窗口据此收起卡片）
    expect(
      harness.events.some(function (event) {
        return event.kind === 'approval_settled'
      })
    ).toBe(true)

    harness.close()
  })

  it('追问：accept + content 原样交给图', async function () {
    const received: Array<{ action: string; content?: Record<string, unknown> }> = []
    const harness = await startServer({
      stream: async function (input, hooks) {
        const threadID = toThreadID(input)
        return (async function* () {
          const answer = await hooks.elicitations.ask({
            threadID,
            sessionId: 'session-1',
            mode: 'form',
            message: '选一个',
            requestedSchema: { type: 'object' }
          })
          received.push(answer)
          yield ['values', { ok: true }]
        })()
      }
    })
    await startThread(harness.base, 'c4')

    await fetch(`${harness.base}/threads/c4/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })

    expect(
      await waitFor(function () {
        return harness.events.some(function (event) {
          return event.kind === 'elicitation'
        })
      })
    ).toBe(true)

    const ticket = harness.elicitations.pending('c4')[0]
    const settled = await fetch(
      `${harness.base}/threads/c4/elicitations/${ticket.requestId}`,
      {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ action: 'accept', content: { choice: 'a' } })
      }
    )
    expect(settled.status).toBe(200)

    expect(await waitFor(function () {
      return received.length === 1
    })).toBe(true)
    expect(received[0]).toEqual({ action: 'accept', content: { choice: 'a' } })

    harness.close()
  })

  it('越权回执 404（不泄漏「票存在但属于别的线程」）', async function () {
    const harness = await startServer({
      stream: async function (input, hooks) {
        const threadID = toThreadID(input)
        return (async function* () {
          const decision = await hooks.approvals.ask({
            threadID,
            sessionId: 'session-1',
            toolCall: {},
            options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }]
          })
          yield ['values', { decided: decision?.optionId ?? null }]
        })()
      }
    })
    await startThread(harness.base, 'c5')
    await startThread(harness.base, 'other')

    await fetch(`${harness.base}/threads/c5/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(
      await waitFor(function () {
        return harness.approvals.pending('c5').length > 0
      })
    ).toBe(true)

    const ticket = harness.approvals.pending('c5')[0]
    const denied = await fetch(
      `${harness.base}/threads/other/approvals/${ticket.requestId}`,
      { method: 'POST', headers: headers(), body: JSON.stringify({ optionId: 'allow' }) }
    )
    expect(denied.status).toBe(404)
    const body = (await denied.json()) as { error: { code: string } }
    expect(body.error.code).toBe('approval_not_found')

    harness.approvals.cancelThread('c5')
    harness.close()
  })
})

describe('取消', function () {
  it('带 runID 取消：settled 落地，且真的打了 ACP cancel', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          yield ['values', { step: 1 }]
          // 长工具：只有 ACP cancel 能让它提前结束
          await new Promise<void>(function (resolve) {
            setTimeout(resolve, 5000)
          })
          yield ['values', { step: 2 }]
        })()
      }
    })
    await startThread(harness.base, 'c6')

    const started = await fetch(`${harness.base}/threads/c6/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    const { run_id: runID } = (await started.json()) as { run_id: string }
    expect(
      await waitFor(function () {
        return harness.events.some(function (event) {
          return event.kind === 'status'
        })
      })
    ).toBe(true)

    const cancelled = await fetch(`${harness.base}/threads/c6/cancel`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ runID })
    })
    expect(cancelled.status).toBe(202)
    expect((await cancelled.json()) as { cancelled: boolean }).toEqual({
      cancelled: true,
      run_id: runID
    })

    expect(
      await waitFor(function () {
        return harness.events.some(function (event) {
          return (
            event.kind === 'status' &&
            (event.payload as { phase?: string }).phase === 'settled'
          )
        })
      })
    ).toBe(true)
    // 取消不只是关响应：ACP cancel 必须发给 goose
    expect(await waitFor(function () {
      return harness.gooseCancels.length > 0
    })).toBe(true)

    harness.close()
  })

  it('迟到的取消不能杀掉新一轮（runID 不匹配 → cancelled:false）', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          await new Promise<void>(function (resolve) {
            setTimeout(resolve, 5000)
          })
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 'c7')

    const first = await fetch(`${harness.base}/threads/c7/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'a', cwd: CWD } })
    })
    const { run_id: firstRunID } = (await first.json()) as { run_id: string }

    // 同一客户端重发 → 新一轮接管
    const second = await fetch(`${harness.base}/threads/c7/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'b', cwd: CWD } })
    })
    expect(second.status).toBe(202)

    const late = await fetch(`${harness.base}/threads/c7/cancel`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ runID: firstRunID })
    })
    expect((await late.json()) as { cancelled: boolean; reason: string }).toMatchObject({
      cancelled: false,
      reason: 'run_mismatch'
    })

    harness.approvals.cancelAll()
    harness.close()
  })
})

describe('模式', function () {
  it('权限档（mode）原样透传给图，不在这里改写', async function () {
    const payloads: unknown[] = []
    const harness = await startServer({
      stream: async function (input) {
        payloads.push(input)
        return (async function* () {
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 'm1')

    await fetch(`${harness.base}/threads/m1/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD, mode: 'approve' } })
    })

    expect(await waitFor(function () {
      return payloads.length === 1
    })).toBe(true)
    // 用户手发的一轮：mode 由客户端决定（`auto` / `approve` / `smart_approve`）
    expect(payloads[0]).toMatchObject({ mode: 'approve', threadID: 'm1', prompt: 'x' })

    harness.close()
  })

  it('补历史：只重放正文类 update，且只算当前 session', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 'm2')

    const response = await fetch(`${harness.base}/threads/m2/replay`, {
      method: 'POST',
      headers: headers(),
      body: '{}'
    })
    expect(response.status).toBe(200)
    // 推了 3 条：正文 + usage（过滤）+ 别的 session（过滤）→ 只算 1
    expect((await response.json()) as { replayed: number }).toEqual({ replayed: 1 })
    expect(
      harness.events.some(function (event) {
        return event.kind === 'replay'
      })
    ).toBe(true)

    harness.close()
  })

  it('有活跃轮时补历史直接 409（`session/load` 会把会话挂回连接，与 live 流交叉）', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          await new Promise<void>(function (resolve) {
            setTimeout(resolve, 5000)
          })
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 'm3')
    await fetch(`${harness.base}/threads/m3/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })

    const response = await fetch(`${harness.base}/threads/m3/replay`, {
      method: 'POST',
      headers: headers(),
      body: '{}'
    })
    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('run_active')

    harness.close()
  })
})

describe('事件流', function () {
  it('一轮里所有事件的 seq 严格递增（前端游标靠它）', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          yield ['values', { step: 1 }]
          yield ['updates', { node: 'goose' }]
        })()
      }
    })
    await startThread(harness.base, 'c8')

    await fetch(`${harness.base}/threads/c8/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(
      await waitFor(function () {
        return harness.events.some(function (event) {
          return event.kind === 'status' && (event.payload as { phase: string }).phase === 'settled'
        })
      })
    ).toBe(true)

    const seqs = harness.events.map(function (event) {
      return event.seq
    })
    for (let index = 1; index < seqs.length; index += 1) {
      expect(seqs[index]).toBeGreaterThan(seqs[index - 1])
    }

    harness.close()
  })
})

describe('多轮', function () {
  it('同一线程连跑两轮：revision 递增，第一轮收尾后租约已释放', async function () {
    const seen: string[] = []
    const harness = await startServer({
      stream: async function (input) {
        seen.push(toThreadID(input))
        return (async function* () {
          yield ['values', { ok: true }]
        })()
      }
    })
    await startThread(harness.base, 'm4')

    const first = await fetch(`${harness.base}/threads/m4/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: '第一轮', cwd: CWD } })
    })
    expect(first.status).toBe(202)
    expect((await first.json()) as { revision: number }).toMatchObject({ revision: 1 })
    expect(await waitFor(function () {
      return settledCount(harness) === 1
    })).toBe(true)

    // 关键：收尾必须真的释放租约，否则第二轮会被自己的上一轮锁成 409
    const second = await fetch(`${harness.base}/threads/m4/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: '第二轮', cwd: CWD } })
    })
    expect(second.status).toBe(202)
    expect((await second.json()) as { revision: number }).toMatchObject({ revision: 2 })
    expect(await waitFor(function () {
      return settledCount(harness) === 2
    })).toBe(true)

    expect(seen).toEqual(['m4', 'm4'])
    harness.close()
  })

  it('图抛错：终态 error，且同一线程可立即重跑（失败不能把线程锁死）', async function () {
    let attempt = 0
    const harness = await startServer({
      stream: async function () {
        attempt += 1
        const current = attempt
        return (async function* () {
          if (current === 1) throw new Error('boom')
          yield ['values', { ok: true }]
        })()
      }
    })
    await startThread(harness.base, 'm5')

    const first = await fetch(`${harness.base}/threads/m5/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(first.status).toBe(202)
    expect(await waitFor(function () {
      return settledCount(harness) === 1
    })).toBe(true)

    const settled = harness.events.find(function (event) {
      return event.kind === 'status' && (event.payload as { phase?: string }).phase === 'settled'
    })
    expect((settled?.payload as { status?: string } | undefined)?.status).toBe('error')

    const retry = await fetch(`${harness.base}/threads/m5/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: '重试', cwd: CWD } })
    })
    expect(retry.status).toBe(202)
    expect(await waitFor(function () {
      return settledCount(harness) === 2
    })).toBe(true)

    harness.close()
  })

  it('同一线程换 mode：第二轮图拿到新档位（不缓存旧值）', async function () {
    const modes: Array<string | undefined> = []
    const harness = await startServer({
      stream: async function (input) {
        modes.push((input as { mode?: string }).mode)
        return (async function* () {
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 'm6')

    await fetch(`${harness.base}/threads/m6/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD, mode: 'approve' } })
    })
    expect(await waitFor(function () {
      return settledCount(harness) === 1
    })).toBe(true)

    await fetch(`${harness.base}/threads/m6/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD, mode: 'smart_approve' } })
    })
    expect(await waitFor(function () {
      return settledCount(harness) === 2
    })).toBe(true)

    expect(modes).toEqual(['approve', 'smart_approve'])
    harness.close()
  })
})

describe('事件通道（SSE 长连接）', function () {
  it('补齐历史 → sync 帧 → 转实时尾部（settled 必须在 sync 之前补出来）', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          yield ['values', { step: 1 }]
        })()
      }
    })
    await startThread(harness.base, 's1')

    // 先真跑一轮，让事件日志里有历史（客户端刷新后靠补发恢复）
    await fetch(`${harness.base}/threads/s1/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(await waitFor(function () {
      return settledCount(harness) === 1
    })).toBe(true)

    const controller = new AbortController()
    try {
      const response = await fetch(`${harness.base}/threads/s1/events?after=0`, {
        headers: { ...headers(), accept: 'text/event-stream' },
        signal: controller.signal
      })
      expect(response.status).toBe(200)

      const text = await readSseUntil(response, 'event: sync')
      expect(text).toContain('event: run')
      // 终态帧必须先于 sync：客户端靠 sync.lastSeq 判断自己有没有缺段
      const settledAt = text.indexOf('"phase":"settled"')
      expect(settledAt).toBeGreaterThan(-1)
      expect(text.indexOf('event: sync')).toBeGreaterThan(settledAt)
      expect(text).toContain('"lastSeq":')
    } finally {
      controller.abort()
      harness.close()
    }
  })

  it('非法的 after 参数直接 400，不会开成一条挂住的连接', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 's2')

    const response = await fetch(`${harness.base}/threads/s2/events?after=not-a-number`, {
      headers: headers()
    })
    expect(response.status).toBe(400)
    const body = (await response.json()) as { error: { code: string } }
    // 专门的 `after_invalid`：客户端据此知道是游标坏了，而不是整条请求坏了
    expect(body.error.code).toBe('after_invalid')

    harness.close()
  })
})

describe('流式端点的异常路径', function () {
  it('图抛错：发 error 帧 + end(status=error)，连接不会挂住', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          // 跑出一帧再失败：真实故障几乎都发生在中途，而不是第一次 next 之前
          yield ['values', { step: 1 }]
          throw new Error('boom')
        })()
      }
    })
    await startThread(harness.base, 's3')

    const response = await fetch(`${harness.base}/threads/s3/runs/stream`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(response.status).toBe(200)

    const text = await readSseUntil(response, 'event: end')
    expect(text).toContain('event: metadata')
    // 错误必须显式告诉客户端，而不是只发一个 end 让它以为成功
    expect(text).toContain('event: error')
    expect(text).toContain('"status":"error"')

    harness.close()
  })
})

describe('并发写者', function () {
  it('同一线程 10 个并发请求：恰好 1 个 202，其余 409（claim 必须是原子的）', async function () {    const holder: { release: (() => void) | null } = { release: null }
    const gate = new Promise<void>(function (resolve) {
      holder.release = resolve
    })
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          await gate
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 'p1')

    // 每个请求带不同 client：走不了「同客户端重发」那条放行分支
    const responses = await Promise.all(
      Array.from({ length: 10 }, function (_item, index) {
        return fetch(`${harness.base}/threads/p1/runs`, {
          method: 'POST',
          headers: { ...headers(), 'x-cogito-client': `client-${index}` },
          body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
        })
      })
    )
    const statuses = responses.map(function (response) {
      return response.status
    })
    expect(statuses.filter(function (status) {
      return status === 202
    })).toHaveLength(1)
    expect(statuses.filter(function (status) {
      return status === 409
    })).toHaveLength(9)

    // 收尾：让唯一那一轮跑完，别让 gate 悬着
    holder.release?.()
    expect(await waitFor(function () {
      return settledCount(harness) === 1
    })).toBe(true)

    harness.close()
  })
})

describe('客户端断连', function () {
  it('流式连接断掉后这一轮被中止（不能继续烧 token）', async function () {
    const harness = await startServer({
      stream: async function () {
        return (async function* () {
          // 长轮次：只有主动中止才会提前结束
          await new Promise<void>(function (resolve) {
            setTimeout(resolve, 5000)
          })
          yield ['values', {}]
        })()
      }
    })
    await startThread(harness.base, 's4')

    const response = await fetch(`${harness.base}/threads/s4/runs/stream`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(response.status).toBe(200)
    // 读到 metadata 说明连接真的建立了，此时取消 body = 客户端断连
    await readSseUntil(response, 'event: metadata')

    // 断连 → 服务端 res.on('close') → cancelRun → ACP cancel 发给 goose
    expect(await waitFor(function () {
      return harness.gooseCancels.length > 0
    })).toBe(true)
    expect(await waitFor(function () {
      return settledCount(harness) === 1
    })).toBe(true)

    harness.close()
  })
})

describe('取消与未决闸门', function () {
  it('取消时未决审批按“取消”结案（fail-closed），不会默认放行', async function () {
    const decisions: Array<string | null> = []
    const harness = await startServer({
      stream: async function (input, hooks) {
        const threadID = toThreadID(input)
        return (async function* () {
          const decision = await hooks.approvals.ask({
            threadID,
            sessionId: 'session-1',
            toolCall: { title: 'run shell' },
            options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }]
          })
          decisions.push(decision?.optionId ?? null)
          yield ['values', { decided: decision?.optionId ?? null }]
        })()
      }
    })
    await startThread(harness.base, 'm7')

    const started = await fetch(`${harness.base}/threads/m7/runs`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ input: { prompt: 'x', cwd: CWD } })
    })
    expect(started.status).toBe(202)
    const { run_id: runID } = (await started.json()) as { run_id: string }

    expect(await waitFor(function () {
      return harness.approvals.pending('m7').length > 0
    })).toBe(true)

    const cancelled = await fetch(`${harness.base}/threads/m7/cancel`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ runID })
    })
    expect(cancelled.status).toBe(202)
    expect((await cancelled.json()) as { cancelled: boolean }).toMatchObject({ cancelled: true })

    // 闸门必须结案：图收到 fallback（null = 取消/拒绝），而不是永远挂着
    expect(await waitFor(function () {
      return decisions.length === 1
    })).toBe(true)
    expect(decisions[0]).toBeNull()
    expect(harness.approvals.pending('m7')).toEqual([])

    harness.close()
  })
})
