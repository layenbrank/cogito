/**
 * 左栏会话行的交互契约。
 *
 * 回归点（2026-12-13 重做）：
 * - 删除**不再**直接调 onRemoveSession：先进入行内确认（`isConfirmingRemove`），
 *   确认后才删；取消回到行原样。以前是 ⋯ → 移除 → 居中对话框 → 确认，四步。
 * - 右键整行要能出菜单（重命名 / 置顶 / 移除），与 ⋯ 菜单同一份动作。
 * - 悬停预览挂在 PreviewCard 上（不是手拼的 Popover），点击必开。
 */
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { SidebarSession } from './use-sidebar-branches'

vi.mock('@iconify/react/offline', function () {
  return {
    Icon: function (props: { icon: string; 'aria-label'?: string }) {
      return (
        <span
          role="img"
          aria-label={props['aria-label']}
          data-icon={props.icon}
        />
      )
    }
  }
})

const { SidebarSessionRow } = await import('./sidebar-session-row')

const BRANCH = {
  id: 'ws-1',
  title: 'cogito',
  color: '#7c3aed',
  paths: ['D:/ws/cogito', 'D:/ws/cogito/docs']
}

const SESSION: SidebarSession = {
  id: 's1',
  title: '重排右栏上下文卡',
  pinned: true,
  draft: false,
  workspaceID: 'ws-1',
  updatedAt: Date.now() - 60_000,
  order: 0,
  isRunning: false,
  unread: false
}

function renderRow(overrides: Record<string, unknown> = {}) {
  const handlers = {
    onActivate: vi.fn(),
    onRename: vi.fn(),
    onTogglePinned: vi.fn(),
    onRequestRemove: vi.fn(),
    onCancelRemove: vi.fn(),
    onConfirmRemove: vi.fn()
  }
  render(
    <SidebarSessionRow
      branch={BRANCH}
      session={SESSION}
      isActive={false}
      isConfirmingRemove={false}
      {...handlers}
      {...overrides}
    />
  )
  return handlers
}

describe('SidebarSessionRow', function () {
  it('点行标题激活会话，悬停预览挂在 PreviewCard 上', function () {
    const handlers = renderRow()
    const title = screen.getByRole('button', { name: /^重排右栏上下文卡/ })
    expect(title).toHaveAttribute('data-slot', 'preview-card-trigger')
    fireEvent.click(title)
    expect(handlers.onActivate).toHaveBeenCalledTimes(1)
  })

  it('删除按钮只请求确认，不直接删', function () {
    const handlers = renderRow()
    fireEvent.click(screen.getByRole('button', { name: '移除会话 重排右栏上下文卡' }))
    expect(handlers.onRequestRemove).toHaveBeenCalledTimes(1)
    expect(handlers.onConfirmRemove).not.toHaveBeenCalled()
  })

  it('确认态整行变成提问：取消回原样，移除才真删', function () {
    const handlers = renderRow({ isConfirmingRemove: true })
    expect(screen.getByText(/移除「重排右栏上下文卡」？/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(handlers.onCancelRemove).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(handlers.onConfirmRemove).toHaveBeenCalledTimes(1)
    expect(handlers.onRequestRemove).not.toHaveBeenCalled()
  })

  it('右键整行出菜单，菜单里同样先请求确认', async function () {
    const handlers = renderRow()
    fireEvent.contextMenu(screen.getByRole('button', { name: /^重排右栏上下文卡/ }))

    fireEvent.click(await screen.findByRole('menuitem', { name: /重命名/ }))
    expect(handlers.onRename).toHaveBeenCalledTimes(1)

    fireEvent.contextMenu(screen.getByRole('button', { name: /^重排右栏上下文卡/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /取消置顶/ }))
    expect(handlers.onTogglePinned).toHaveBeenCalledTimes(1)

    fireEvent.contextMenu(screen.getByRole('button', { name: /^重排右栏上下文卡/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /移除会话/ }))
    await waitFor(function () {
      expect(handlers.onRequestRemove).toHaveBeenCalledTimes(1)
    })
  })

  it('未读与运行中标记落在左侧缩进里；激活中的行不显示未读点', function () {
    const { unmount } = render(
      <SidebarSessionRow
        branch={BRANCH}
        session={{ ...SESSION, unread: true }}
        isActive={false}
        isConfirmingRemove={false}
        onActivate={function () {}}
        onRename={function () {}}
        onTogglePinned={function () {}}
        onRequestRemove={function () {}}
        onCancelRemove={function () {}}
        onConfirmRemove={function () {}}
      />
    )
    expect(screen.getByLabelText('有未读回复')).toBeInTheDocument()
    unmount()

    renderRow({ session: { ...SESSION, isRunning: true } })
    // 正在跑的那一行只显示转圈（未读点让位），而且两个标记都走同一个状态槽
    expect(screen.getByLabelText('正在生成')).toBeInTheDocument()
    expect(screen.queryByLabelText('有未读回复')).not.toBeInTheDocument()
  })

  it('激活中的行不再显示未读点', function () {
    renderRow({ session: { ...SESSION, unread: true }, isActive: true })
    expect(screen.queryByLabelText('有未读回复')).not.toBeInTheDocument()
  })
})
