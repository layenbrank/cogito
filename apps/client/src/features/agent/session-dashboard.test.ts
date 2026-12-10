import { describe, expect, it } from 'vitest'

import { buildSessionDashboard } from '@/features/agent/session-dashboard'

describe('buildSessionDashboard', function () {
  it('抽出正在跑的命令、摘要、计划进度和用量', function () {
    const dashboard = buildSessionDashboard({
      messages: [
        {
          role: 'user',
          createdAt: new Date('2026-12-10T04:05:00Z'),
          content: [{ type: 'text', text: '看一下仓库' }]
        },
        {
          role: 'assistant',
          createdAt: new Date('2026-12-10T04:06:00Z'),
          content: [{ type: 'tool-call', text: '' }]
        }
      ],
      commands: [
        { status: 'done', command: 'git status' },
        { status: 'running', command: 'pnpm test' }
      ],
      usage: { used: 1200, size: 8000 },
      plan: { done: 1, total: 4 },
      probe: { isRepo: true, branch: 'main' }
    })

    expect(dashboard.summary).toBe('看一下仓库')
    expect(dashboard.runningCommand).toEqual({ status: 'running', command: 'pnpm test' })
    expect(dashboard.toolCount).toBe(1)
    expect(dashboard.planSummary).toBe('1/4')
    expect(dashboard.usageLabel).toBe('1k / 8k')
    expect(dashboard.gitLabel).toBe('main')
    expect(dashboard.updatedLabel).toMatch(/^\d{2}:\d{2}$/)
  })

  it('没有计划、没有仓库、没有用量时给出空态', function () {
    const dashboard = buildSessionDashboard({
      messages: [],
      commands: [],
      usage: null,
      plan: null,
      probe: { isRepo: false, branch: null }
    })

    expect(dashboard.summary).toBe('进行中')
    expect(dashboard.runningCommand).toBeNull()
    expect(dashboard.planSummary).toBeNull()
    expect(dashboard.usageLabel).toBeNull()
    expect(dashboard.gitLabel).toBe('不是 git 仓库')
    expect(dashboard.updatedLabel).toBeNull()
  })

  it('用户句子超过 120 字时截断', function () {
    const text = '看'.repeat(121)
    const dashboard = buildSessionDashboard({
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      commands: [],
      usage: null,
      plan: null,
      probe: null
    })

    expect(dashboard.summary.endsWith('…')).toBe(true)
    expect(dashboard.summary.length).toBe(121)
    expect(dashboard.gitLabel).toBeNull()
  })
})
