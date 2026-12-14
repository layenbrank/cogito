/**
 * 目标 HTTP 面：读取 / 启动 / 状态迁移 / 任务状态 / 决策幂等键。
 *
 * 路由自身不跑图，所以用一个空图；重点锁住：
 * - runID 不匹配时旧轮不能改写新目标；
 * - 终态不能被“暂停”覆盖；
 * - 每次变更都广播 `goal` 帧。
 */
import type { Server } from 'node:http'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { assembleAgentServer } from '@/agent-server'
import { openDb } from '@/infrastructure/db'
import type { AgentdDb } from '@/infrastructure/db'
import { EventHub } from '@/application/events/hub'
import type { RunEvent } from '@/application/events/hub'
import { GoalStore } from '@/infrastructure/db/goal-store'
import { SERVICE_NAME, httpApp } from '@/server'
import type { AgentdStatus } from '@/server'

const TOKEN = 'test-token-goal-0123456789'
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

const emptyGraph = {
  stream: function () {
    return Promise.resolve(
      (async function* () {
        // 目标路由不跑图
      })()
    )
  },
  getState: function () {
    return Promise.resolve({ values: {} })
  }
}

interface Harness {
  base: string
  events: RunEvent[]
  db: AgentdDb
}

async function startServer(): Promise<Harness> {
  const db = openDb(':memory:')
  const goals = new GoalStore(db)
  const hub: EventHub = new EventHub()
  const collected: RunEvent[] = []
  const original = hub.emit
  hub.emit = function (...args: Parameters<typeof original>) {
    const event = original.apply(hub, args)
    collected.push(event)
    return event
  }
  const agentServer = assembleAgentServer({
    graph: emptyGraph,
    events: hub,
    goals,
    // 只验状态机与回包：自驱会抢先把 active 推成 paused，断言就变成时序竞态
    autoDriveGoals: false
  })
  const app = httpApp({
    token: TOKEN,
    status: buildStatus,
    onShutdown: function () {},
    mount: function (target) {
      agentServer.mount(target)
    }
  })
  const base = await new Promise<string>(function (resolve, reject) {
    const server = app.listen(0, '127.0.0.1', function () {
      running.push(server)
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
    server.on('error', reject)
  })
  return { base, events: collected, db }
}

function headers(): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
}

async function call(
  base: string,
  path: string,
  init?: { method?: string; body?: unknown }
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method: init?.method ?? 'GET',
    headers: headers(),
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) })
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function postThread(base: string, threadID: string): Promise<void> {
  const created = await call(base, '/threads', { method: 'POST', body: { thread_id: threadID } })
  expect(created.status).toBe(200)
}

describe('agentd/goal：HTTP 面', function () {
  let base: string
  let events: RunEvent[]
  let db: AgentdDb

  beforeEach(async function () {
    const harness = await startServer()
    base = harness.base
    events = harness.events
    db = harness.db
  })

  afterEach(function () {
    db.close()
    while (running.length > 0) running.pop()?.close()
  })

  it('未启动时读取返回空快照', async function () {
    await postThread(base, 'th-goal')
    const result = await call(base, '/threads/th-goal/goal')
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ goal: null, tasks: [] })
  })

  it('start 建目标并广播 goal 帧', async function () {
    await postThread(base, 'th-goal')
    const result = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: {
        action: 'start',
        runID: 'run-1',
        spec: {
          objective: '修完执行链路',
          turnBudget: 3,
          tasks: [{ id: 't1', title: '读现状', status: 'pending' }]
        }
      }
    })

    expect(result.status).toBe(200)
    expect(result.body.goal).toMatchObject({
      threadID: 'th-goal',
      runID: 'run-1',
      status: 'active',
      turnBudget: 3
    })
    expect(result.body.tasks).toHaveLength(1)
    expect(events.some(function (event) { return event.kind === 'goal' })).toBe(true)
  })

  it('runID 不匹配：旧轮不能改写新目标（409）', async function () {
    await postThread(base, 'th-goal')
    await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'start', runID: 'run-1', spec: { objective: '目标' } }
    })

    const stale = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'transition', runID: 'old-run', status: 'complete' }
    })
    expect(stale.status).toBe(409)
    const body = stale.body as { error: { code: string } }
    expect(body.error.code).toBe('goal_run_mismatch')
  })

  it('终态不能被暂停覆盖，但可以显式恢复', async function () {
    await postThread(base, 'th-goal')
    await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'start', runID: 'run-1', spec: { objective: '目标' } }
    })

    const done = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'transition', runID: 'run-1', status: 'complete' }
    })
    expect((done.body.goal as { status: string }).status).toBe('complete')

    const paused = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'transition', runID: 'run-1', status: 'paused' }
    })
    expect(paused.status).toBe(409)

    const resumed = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'transition', runID: 'run-1', status: 'active' }
    })
    expect(resumed.status).toBe(200)
    expect((resumed.body.goal as { status: string }).status).toBe('active')
  })

  it('任务状态可更新；未知任务 404', async function () {
    await postThread(base, 'th-goal')
    await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: {
        action: 'start',
        runID: 'run-1',
        spec: { objective: '目标', tasks: [{ id: 't1', title: '做', status: 'pending' }] }
      }
    })

    const ok = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'task', runID: 'run-1', taskID: 't1', status: 'completed' }
    })
    expect(ok.status).toBe(200)
    expect((ok.body.tasks as { status: string }[])[0]?.status).toBe('completed')

    const missing = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'task', runID: 'run-1', taskID: 'nope', status: 'completed' }
    })
    expect(missing.status).toBe(404)
  })

  it('决策幂等键只认第一次', async function () {
    await postThread(base, 'th-goal')
    await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'start', runID: 'run-1', spec: { objective: '目标' } }
    })

    const first = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'decision', runID: 'run-1', decisionID: 'd1' }
    })
    const second = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'decision', runID: 'run-1', decisionID: 'd1' }
    })
    expect(first.body.created).toBe(true)
    expect(second.body.created).toBe(false)
  })

  it('clear 清空目标，并广播空快照', async function () {
    await postThread(base, 'th-goal')
    await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'start', runID: 'run-1', spec: { objective: '目标' } }
    })

    const cleared = await call(base, '/threads/th-goal/goal', {
      method: 'POST',
      body: { action: 'clear' }
    })
    expect(cleared.status).toBe(200)
    expect(cleared.body).toEqual({ goal: null, tasks: [] })

    const read = await call(base, '/threads/th-goal/goal')
    expect(read.body).toEqual({ goal: null, tasks: [] })
  })

  it('未装配 GoalStore 时回 503', async function () {
    const db2 = openDb(':memory:')
    const agentServer = assembleAgentServer({ graph: emptyGraph })
    const app = httpApp({
      token: TOKEN,
      status: buildStatus,
      onShutdown: function () {},
      mount: function (target) {
        agentServer.mount(target)
      }
    })
    const otherBase = await new Promise<string>(function (resolve, reject) {
      const server = app.listen(0, '127.0.0.1', function () {
        running.push(server)
        const address = server.address()
        const port = typeof address === 'object' && address !== null ? address.port : 0
        resolve(`http://127.0.0.1:${port}`)
      })
      server.on('error', reject)
    })

    await postThread(otherBase, 'th-no-goal')
    const result = await call(otherBase, '/threads/th-no-goal/goal')
    expect(result.status).toBe(503)
    db2.close()
  })
})


