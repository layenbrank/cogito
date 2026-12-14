import { beforeEach, describe, expect, it } from 'vitest'

import { openDb } from '@/infrastructure/db'
import { TaskStore } from '@/infrastructure/db/task-store'

function openTestStore(): { store: TaskStore; close: () => void } {
  const db = openDb(':memory:')
  return {
    store: new TaskStore(db, function () {
      return 1_700_000_000_000
    }),
    close: function () {
      db.close()
    }
  }
}

describe('agentd/task-store：一份任务状态', function () {
  let store: TaskStore
  let close: () => void

  beforeEach(function () {
    const created = openTestStore()
    store = created.store
    close = created.close
  })

  it('写入后读回，缺省字段被补齐', function () {
    const state = store.write('th1', {
      objective: '把三种模式收敛成一种',
      status: 'running',
      todos: [{ id: 't1', content: '读现状' }]
    })
    expect(state.todos[0]).toEqual({ id: 't1', content: '读现状', status: 'pending' })
    expect(state.plan).toBeNull()
    expect(store.read('th1')?.objective).toBe('把三种模式收敛成一种')
    close()
  })

  it('非法状态被拒绝，且不覆盖已有值', function () {
    store.write('th1', { status: 'running' })
    expect(function () {
      store.write('th1', { status: '不存在的状态' })
    }).toThrow(/任务状态不合法/)
    expect(store.read('th1')?.status).toBe('running')
    close()
  })

  it('render 带目标 / 待办 / 计划，并标明进行中与已跳过', function () {
    store.write('th1', {
      objective: '重构执行链路',
      status: 'running',
      todos: [
        { id: 't1', content: '读现状', status: 'completed' },
        { id: 't2', content: '写实现', status: 'in_progress' },
        { id: 't3', content: '补测试', status: 'pending' }
      ],
      plan: {
        title: '三步走',
        steps: [
          { id: 's1', title: '第一步', status: 'completed' },
          { id: 's2', title: '第二步', status: 'skipped' }
        ]
      }
    })
    const text = store.render('th1')
    expect(text).toContain('<task-state status="running">')
    expect(text).toContain('目标：重构执行链路')
    expect(text).toContain('- [x] 1. 读现状')
    expect(text).toContain('- [>] 2. 写实现')
    expect(text).toContain('待办（1/3）')
    expect(text).toContain('2. [-] 第二步')
    expect(text).toContain('</task-state>')
    close()
  })

  it('待办过多时只展开前 20 项并报剩余数量', function () {
    const todos = Array.from({ length: 25 }, function (_value, index) {
      return { id: `t${index}`, content: `第 ${index} 项` }
    })
    store.write('th1', { status: 'running', todos })
    const text = store.render('th1')
    expect(text).toContain('待办（0/25）')
    expect(text).toContain('…另有 5 项未列出')
    close()
  })

  it('clear 后读回 null，render 为空串', function () {
    store.write('th1', { status: 'running', objective: 'x' })
    store.clear('th1')
    expect(store.read('th1')).toBeNull()
    expect(store.render('th1')).toBe('')
    close()
  })

  it('空状态不产生注入文本', function () {
    store.write('th1', { status: 'idle' })
    expect(store.render('th1')).toBe('')
    close()
  })
})
