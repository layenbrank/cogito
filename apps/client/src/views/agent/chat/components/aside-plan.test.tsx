/**
 * 计划面板：「目标推进」是带轮次菜单的次按钮。
 *
 * 回归点（真实崩溃）：base-ui 的 `Menu.GroupLabel` 必须包在 `Menu.Group` 里，
 * 菜单里的 `DropdownMenuLabel` 单写在 `DropdownMenuContent` 下会抛
 * `Base UI: MenuGroupContext is missing`，点开菜单整页被 React Router ErrorBoundary 打崩。
 * 这里只盯**交互契约**：点开菜单不崩、选轮次后写预算并开始执行；
 * 计划数据 / 档案 / fs 全部打桩，不跑 IPC。
 */
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'


const mock = vi.hoisted(function () {
  return {
    messages: [
      {
        id: 'message-1',
        role: 'assistant',
        content: [{ type: 'text', text: '# 计划\n\n1. 第一步\n2. 第二步' }]
      }
    ],
    draft: {
      title: '测试计划',
      overview: '把功能做完',
      steps: ['第一步', '第二步'],
      body: '# 计划\n\n1. 第一步\n2. 第二步'
    },
    writeBudget: vi.fn()
  }
})

vi.mock('@assistant-ui/react', function () {
  return {
    useAui: function () {
      return { thread: { getState: function () { return { messages: mock.messages } } } }
    },
    useAuiState: function (selector: (state: { thread: { messages: unknown[] } }) => unknown) {
      return selector({ thread: { messages: mock.messages } })
    }
  }
})

vi.mock('./use-session-thread-id', function () {
  return { useSessionThreadID: function () { return 'thread-1' } }
})

vi.mock('@/features/agent/plan', function () {
  return { findLatestPlan: function () { return null } }
})

vi.mock('@/features/agent/plan-draft', function () {
  return { findPanelDraft: function () { return mock.draft } }
})

vi.mock('@/features/agent/plan-file', function () {
  return {
    listPlanFiles: async function () { return [] },
    readPlanFile: async function () { return { title: '', overview: '', body: '' } },
    savePlanToWorkspace: async function () { return 'plan.md' }
  }
})

vi.mock('@/features/agent/plan-store', function () {
  return {
    isPlanStale: function () { return false },
    digestPlan: function () { return 'digest' },
    savePlan: vi.fn(),
    setPlanStatus: vi.fn(),
    usePlanRecord: function () { return null }
  }
})

vi.mock('@/features/agent/goal-run', function () {
  return {
    GOAL_BUDGET_OPTIONS: [3, 6, 12],
    readNextGoalBudget: function () { return 6 },
    subscribeGoalBudget: function () { return function () {} },
    useGoalRun: function () { return null },
    writeNextGoalBudget: mock.writeBudget
  }
})

vi.mock('@/features/agent/workspace/active', function () {
  return {
    useActiveWorkspace: function () {
      return { workspace: { title: '工作区' }, rootPath: 'D:/workspace' }
    }
  }
})

vi.mock('@cogito/design/assistant/agent-plan', function () {
  return { AgentPlan: function () { return null } }
})

vi.mock('@cogito/design/assistant/markdown-text', function () {
  return { MarkdownContent: function () { return null } }
})

vi.mock('@iconify/react/offline', function () {
  return { Icon: function () { return null } }
})

vi.mock('sonner', function () {
  return { toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }
})

const { AsidePlan } = await import('./aside-plan')

describe('AsidePlan 目标推进', function () {
  beforeEach(function () {
    mock.writeBudget.mockClear()
  })

  it('单步计划：点开轮次菜单不崩，选轮次后写预算并开始执行', async function () {
    mock.draft.steps = ['第一步']
    const onStartImplement = vi.fn()
    render(
      <AsidePlan
        isPlanMode
        onStartImplement={onStartImplement}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /目标推进/ }))
    // 菜单能开（这里就是 GroupLabel 崩溃的回归点），且列出三档轮次
    expect(await screen.findByRole('menuitem', { name: /3 轮/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /6 轮/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('menuitem', { name: /12 轮/ }))

    expect(mock.writeBudget).toHaveBeenCalledWith(12)
    expect(onStartImplement).toHaveBeenCalledWith('goal', 12)
  })

  it('分步计划：没有假轮次选项，点了就是按步数推进', function () {
    mock.draft.steps = ['第一步', '第二步', '第三步']
    const onStartImplement = vi.fn()
    render(
      <AsidePlan
        isPlanMode
        onStartImplement={onStartImplement}
      />
    )

    // 三步计划：按钮直接写「目标推进 · 3 轮」，不再弹菜单
    const button = screen.getByRole('button', { name: /目标推进 · 3 轮/ })
    fireEvent.click(button)

    expect(mock.writeBudget).not.toHaveBeenCalled()
    expect(onStartImplement).toHaveBeenCalledWith('goal')
  })
})
