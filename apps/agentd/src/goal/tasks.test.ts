import { describe, expect, it } from 'vitest'

import { MAX_GOAL_TASKS, hasOpenTasks, parseGoalPlan, selectNextTask } from '@/goal/tasks'

describe('agentd/goal/tasks：清单解析', function () {
  it('优先读 fenced json，并归一化 id / 依赖', function () {
    const text = [
      '计划如下：',
      '```json',
      '{"tasks":[{"id":"T1","title":"读现状"},{"id":"t2","title":"写实现","dependsOn":["T1"]}]}',
      '```'
    ].join('\n')
    const parsed = parseGoalPlan(text)
    expect(parsed?.source).toBe('json')
    expect(parsed?.tasks).toEqual([
      { id: 't1', title: '读现状', status: 'pending' },
      { id: 't2', title: '写实现', status: 'pending', dependsOn: ['t1'] }
    ])
  })

  it('取最后一个能解析的块（模型常先复述再给终稿）', function () {
    const text = [
      '```json\n{"tasks":[{"title":"旧"}]}\n```',
      '```json\n{"tasks":[{"title":"新"}]}\n```'
    ].join('\n\n')
    expect(parseGoalPlan(text)?.tasks).toEqual([
      { id: 't1', title: '新', status: 'pending' }
    ])
  })

  it('裸 JSON（没有围栏）也认', function () {
    const parsed = parseGoalPlan('{"tasks":[{"id":"a","title":"跑测试"}]}')
    expect(parsed?.tasks[0]).toMatchObject({ id: 'a', title: '跑测试' })
  })

  it('重名 id 自动改名，避免一次改多行', function () {
    const parsed = parseGoalPlan(
      '```json\n{"tasks":[{"id":"t1","title":"A"},{"id":"t1","title":"B"}]}\n```'
    )
    expect(parsed?.tasks.map(function (task) {
      return task.id
    })).toEqual(['t1', 't1-2'])
  })

  it('markdown 清单兜底：取最长的一段连续清单', function () {
    const text = [
      '- 说明一句',
      '',
      '1. 读代码',
      '2. 改实现',
      '- [ ] 跑测试',
      '',
      '补充：- 不算'
    ].join('\n')
    const parsed = parseGoalPlan(text)
    expect(parsed?.source).toBe('list')
    expect(parsed?.tasks.map(function (task) {
      return task.title
    })).toEqual(['读代码', '改实现', '跑测试'])
  })

  it('任务数量上限', function () {
    const items = Array.from({ length: MAX_GOAL_TASKS + 5 }, function (_item, index) {
      return { id: `t${index + 1}`, title: `任务 ${index + 1}` }
    })
    const parsed = parseGoalPlan(`\`\`\`json\n${JSON.stringify({ tasks: items })}\n\`\`\``)
    expect(parsed?.tasks).toHaveLength(MAX_GOAL_TASKS)
  })

  it('解析不出清单返回 null（不臆造任务）', function () {
    expect(parseGoalPlan('我先看看仓库结构。')).toBeNull()
    expect(parseGoalPlan('')).toBeNull()
    expect(parseGoalPlan('```json\n{"foo":1}\n```')).toBeNull()
  })
})

describe('agentd/goal/tasks：调度', function () {
  it('依赖按顺序放行', function () {
    const pending = [
      { id: 't1', title: 'A', status: 'pending' as const },
      { id: 't2', title: 'B', status: 'pending' as const, dependsOn: ['t1'] }
    ]
    expect(selectNextTask(pending).ready?.id).toBe('t1')
    const afterFirst = [
      { id: 't1', title: 'A', status: 'completed' as const },
      { id: 't2', title: 'B', status: 'pending' as const, dependsOn: ['t1'] }
    ]
    expect(selectNextTask(afterFirst).ready?.id).toBe('t2')
  })

  it('依赖不存在的任务 / 依赖已 blocked → deadlocked', function () {
    const tasks = [
      { id: 't1', title: 'A', status: 'blocked' as const },
      { id: 't2', title: 'B', status: 'pending' as const, dependsOn: ['t1'] },
      { id: 't3', title: 'C', status: 'pending' as const, dependsOn: ['ghost'] }
    ]
    const selection = selectNextTask(tasks)
    expect(selection.ready).toBeNull()
    expect(selection.deadlocked.map(function (task) {
      return task.id
    })).toEqual(['t2', 't3'])
  })

  it('deferred 不算未完成，但也不再被选中', function () {
    const tasks = [
      { id: 't1', title: 'A', status: 'deferred' as const },
      { id: 't2', title: 'B', status: 'completed' as const }
    ]
    expect(selectNextTask(tasks).ready).toBeNull()
    expect(hasOpenTasks(tasks)).toBe(false)
  })
})
