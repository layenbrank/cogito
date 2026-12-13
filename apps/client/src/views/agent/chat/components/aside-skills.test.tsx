/**
 * 右栏技能面板：卡片列表 → 点一下引用 / 搜索过滤 / 重新扫描。
 *
 * 回归点：卡片是整卡可点（不是行尾小按钮），引用的路径必须按主文件夹折算
 * （`toAgentPath`），否则 agent 在会话 cwd 里找不到技能；「重新扫描」要真的重打 IPC。
 */
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const GET_WORKSPACE_SKILLS = vi.fn()
const attachWorkspaceFile = vi.fn()

vi.mock('@iconify/react/offline', function () {
  return { Icon: function () { return null } }
})

vi.mock('sonner', function () {
  return { toast: { success: vi.fn(), error: vi.fn() } }
})

vi.mock('@/apis/workspace-skills', function () {
  return {
    WorkspaceSkills: { GET_WORKSPACE_SKILLS },
    GET_WORKSPACE_SKILLS
  }
})

vi.mock('@/features/agent/attachment.ts', function () {
  return { attachWorkspaceFile }
})

vi.mock('@/features/agent/workspace/active.ts', function () {
  return {
    useActiveWorkspace: function () {
      return { folderPaths: ['D:/ws'], primaryRootPath: 'D:/ws' }
    }
  }
})

const { AsideSkills } = await import('./aside-skills')

const SKILLS = [
  {
    id: 's1',
    name: 'coding-conventions',
    description: '编码规范',
    path: 'D:/ws/.github/skills/coding-conventions/SKILL.md',
    relative: '.github/skills/coding-conventions/SKILL.md'
  },
  {
    id: 's2',
    name: 'testing-gates',
    description: '测试分层与门禁',
    path: 'D:/ws/.github/skills/testing-gates/SKILL.md',
    relative: '.github/skills/testing-gates/SKILL.md'
  }
]

function renderPanel() {
  render(
    <AsideSkills
      // 组件只把 aui 透传给 attachWorkspaceFile，这里给个占位即可
      aui={{} as never}
    />
  )
}

describe('AsideSkills', function () {
  beforeEach(function () {
    GET_WORKSPACE_SKILLS.mockReset()
    GET_WORKSPACE_SKILLS.mockResolvedValue(SKILLS)
    attachWorkspaceFile.mockReset()
    attachWorkspaceFile.mockResolvedValue(undefined)
  })

  it('列出技能，点卡片按主文件夹折算路径引用', async function () {
    renderPanel()

    const card = await screen.findByRole('button', { name: /coding-conventions/ })
    expect(screen.getByRole('button', { name: /testing-gates/ })).toBeInTheDocument()

    fireEvent.click(card)

    await waitFor(function () {
      expect(attachWorkspaceFile).toHaveBeenCalledTimes(1)
    })
    expect(attachWorkspaceFile.mock.calls[0]?.[1]).toBe(
      '.github/skills/coding-conventions/SKILL.md'
    )
  })

  it('搜索按名称过滤', async function () {
    renderPanel()

    await screen.findByRole('button', { name: /coding-conventions/ })
    fireEvent.change(screen.getByLabelText('搜索技能'), { target: { value: 'testing' } })

    expect(screen.queryByRole('button', { name: /coding-conventions/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /testing-gates/ })).toBeInTheDocument()
  })

  it('重新扫描重新打 IPC', async function () {
    renderPanel()

    await screen.findByRole('button', { name: /coding-conventions/ })
    expect(GET_WORKSPACE_SKILLS).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '重新扫描技能' }))

    await waitFor(function () {
      expect(GET_WORKSPACE_SKILLS).toHaveBeenCalledTimes(2)
    })
  })

  it('没有技能时给空态提示', async function () {
    GET_WORKSPACE_SKILLS.mockResolvedValue([])
    renderPanel()

    expect(await screen.findByText('还没有技能')).toBeInTheDocument()
  })
})
