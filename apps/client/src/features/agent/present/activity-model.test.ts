import { describe, expect, it } from 'vitest'

import { splitToolSections, toSectionSummary, toToolActivity, toTurnDetail } from './activity-model'

describe('toToolActivity', function () {
  it('读文件：归到「探索」，对象取路径，行数进统计', function () {
    const meta = toToolActivity({
      toolName: 'cogito_workspace_read',
      args: { path: 'src/app.ts' },
      result: { totalLines: 120 }
    })
    expect(meta.kind).toBe('read')
    expect(meta.icon).toBe('lucide:file-text')
    expect(meta.target).toBe('src/app.ts')
    expect(meta.stats).toEqual([{ key: 'lines', label: '120 行' }])
    expect(meta.failed).toBe(false)
  })

  it('跑命令：对象是命令本身，耗时转成秒', function () {
    const meta = toToolActivity({
      toolName: 'cogito_terminal_run',
      args: { command: 'npm test', cwd: '/work' },
      result: { elapsedMs: 8200 }
    })
    expect(meta.kind).toBe('run')
    expect(meta.icon).toBe('lucide:square-terminal')
    expect(meta.target).toBe('npm test')
    expect(meta.stats).toEqual([{ key: 'elapsed', label: '8.2s' }])
  })

  it('写文件：归到「编辑」，失败标记透传', function () {
    const meta = toToolActivity({
      toolName: 'cogito_workspace_write',
      args: { path: 'src/a.ts', contents: 'one\ntwo' },
      result: { ok: true },
      isError: true
    })
    expect(meta.kind).toBe('edit')
    expect(meta.icon).toBe('lucide:file-pen-line')
    expect(meta.target).toBe('src/a.ts')
    expect(meta.failed).toBe(true)
  })

  it('搜索：对象取 pattern，结果条数进统计', function () {
    const meta = toToolActivity({
      toolName: 'cogito_workspace_search',
      args: { pattern: 'startImplement' },
      result: { count: 4 }
    })
    expect(meta.kind).toBe('search')
    expect(meta.target).toBe('startImplement')
    expect(meta.stats).toEqual([{ key: 'hits', label: '4 处' }])
  })

  it('浏览器读取：单独归到「浏览」，对象去协议头，元素数进统计', function () {
    const meta = toToolActivity({
      toolName: 'cogito_browser_read',
      args: { mode: 'outline' },
      result: { url: 'https://example.com/docs/', title: 'Docs', total: 12 }
    })
    expect(meta.kind).toBe('browser')
    expect(meta.icon).toBe('lucide:compass')
    expect(meta.target).toBe('example.com/docs')
    expect(meta.stats).toEqual([{ key: 'elements', label: '12 元素' }])
  })

  it('浏览器操作：失败原因不影响目标（取 selector），耗时进统计', function () {
    const meta = toToolActivity({
      toolName: 'cogito_browser_act',
      args: { action: 'click', selector: '#submit' },
      result: { ok: false, reason: '没有匹配的元素', elapsedMs: 320 }
    })
    expect(meta.kind).toBe('browser')
    expect(meta.target).toBe('#submit')
    expect(meta.stats).toEqual([{ key: 'elapsed', label: '320ms' }])
    expect(meta.failed).toBe(false)
  })

  it('子任务等待：wait 也归到「子任务」，状态与等待时长进统计', function () {
    const meta = toToolActivity({
      toolName: 'cogito_agent_wait',
      args: { jobID: 'job-1' },
      result: { jobID: 'job-1', status: 'running', timedOut: true, waitedMs: 30000 }
    })
    expect(meta.kind).toBe('subagent')
    expect(meta.target).toBe('job-1')
    expect(meta.stats).toContainEqual({ key: 'subagent', label: '执行中', tone: 'warning' })
    expect(meta.stats).toContainEqual({ key: 'waited', label: '等 30.0s' })
  })

  it('定点替换：参数里没有 diff 时，±行从结果的 matches 汇总', function () {
    const meta = toToolActivity({
      toolName: 'cogito_workspace_patch',
      args: { path: 'src/a.ts', edits: [{ newText: 'b' }] },
      result: {
        matches: [
          { line: 3, addedLines: 2, removedLines: 1 },
          { line: 9, addedLines: 3, removedLines: 0 }
        ]
      }
    })
    expect(meta.kind).toBe('edit')
    expect(meta.stats).toEqual([
      { key: 'added', label: '+5', tone: 'success' },
      { key: 'removed', label: '−1', tone: 'danger' }
    ])
  })

  it('命令等超时仍未静下来：标注「仍在运行」而不是当成已完成', function () {
    const meta = toToolActivity({
      toolName: 'cogito_terminal_run',
      args: { command: 'npm run dev' },
      result: { isRunning: true, elapsedMs: 20000 }
    })
    expect(meta.stats).toEqual([
      { key: 'running', label: '仍在运行', tone: 'warning' },
      { key: 'elapsed', label: '20.0s' }
    ])
  })
})

describe('toSectionSummary', function () {
  it('同类合成分区：名称 / 步数 / 聚合 +/- 行', function () {
    const metas = [
      toToolActivity({
        toolName: 'cogito_workspace_write',
        args: { path: 'a.ts', old_string: 'a', new_string: 'b' },
        result: null
      }),
      toToolActivity({
        toolName: 'cogito_workspace_write',
        args: { path: 'b.ts', old_string: 'a', new_string: 'b' },
        result: null
      })
    ]
    const summary = toSectionSummary(metas)
    expect(summary.label).toBe('编辑')
    expect(summary.icon).toBe('lucide:file-pen-line')
    expect(summary.meta).toBe('2 步')
    expect(summary.stats.some((stat) => stat.key === 'added')).toBe(true)
    expect(summary.stats.some((stat) => stat.key === 'removed')).toBe(true)
  })

  it('混合分类叫「动作」，失败数单独统计', function () {
    const metas = [
      toToolActivity({
        toolName: 'cogito_workspace_read',
        args: { path: 'a.ts' },
        result: null
      }),
      toToolActivity({
        toolName: 'cogito_terminal_run',
        args: { command: 'npm test' },
        result: null,
        isError: true
      })
    ]
    const summary = toSectionSummary(metas)
    expect(summary.label).toBe('动作')
    expect(summary.meta).toBe('2 步')
    expect(summary.stats).toContainEqual({ key: 'failed', label: '1 失败', tone: 'danger' })
  })
})

describe('toTurnDetail', function () {
  it('按语义分区合并，并带上编辑的 ±行与失败数', function () {
    const metas = [
      toToolActivity({
        toolName: 'cogito_workspace_read',
        args: { path: 'a.ts' },
        result: { totalLines: 10 }
      }),
      toToolActivity({
        toolName: 'cogito_workspace_write',
        args: { path: 'a.ts', old_string: 'a', new_string: 'b' },
        result: null
      }),
      toToolActivity({
        toolName: 'cogito_terminal_run',
        args: { command: 'npm test' },
        result: { elapsedMs: 1200 },
        isError: true
      })
    ]
    const detail = toTurnDetail(metas)
    expect(detail).toContain('探索 1')
    expect(detail).toContain('编辑 1 (+1 −1)')
    expect(detail).toContain('运行 1')
    expect(detail).toContain('1 失败')
  })

  it('没有活动时返回空串（外壳继续用库给的当前步骤文案）', function () {
    expect(toTurnDetail([])).toBe('')
  })
})

describe('splitToolSections', function () {
  it('按出现顺序切成语义段：读 → 写 → 再读两段', function () {
    const parts = [
      { type: 'tool-call', toolName: 'cogito_workspace_read', args: { path: 'a.ts' } },
      { type: 'tool-call', toolName: 'cogito_workspace_write', args: { path: 'a.ts' } },
      { type: 'tool-call', toolName: 'cogito_workspace_read', args: { path: 'b.ts' } },
      { type: 'tool-call', toolName: 'grep', args: { pattern: 'x' } }
    ]
    const slices = splitToolSections(parts, [0, 1, 2, 3])
    expect(slices.map((slice) => slice.label)).toEqual(['探索', '编辑', '探索'])
    expect(slices.map((slice) => slice.indices)).toEqual([[0], [1], [2, 3]])
    expect(slices[2]?.meta).toBe('2 步')
  })

  it('非工具 part 跳过，不产生空段', function () {
    const parts = [{ type: 'text' }, { type: 'tool-call', toolName: 'grep', args: {} }]
    const slices = splitToolSections(parts, [0, 1])
    expect(slices).toHaveLength(1)
    expect(slices[0]?.indices).toEqual([1])
  })

  it('同段混着读与搜时，图标跟首个动作（不退回 activity 兜底图标）', function () {
    const parts = [
      { type: 'tool-call', toolName: 'cogito_workspace_read', args: { path: 'a.ts' } },
      { type: 'tool-call', toolName: 'grep', args: { pattern: 'x' } }
    ]
    const slices = splitToolSections(parts, [0, 1])
    expect(slices).toHaveLength(1)
    expect(slices[0]?.label).toBe('探索')
    expect(slices[0]?.icon).toBe('lucide:file-text')
  })
})
