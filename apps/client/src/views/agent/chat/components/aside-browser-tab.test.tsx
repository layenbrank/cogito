import '@testing-library/jest-dom/vitest'
import { DndContext } from '@dnd-kit/core'
import { SortableContext } from '@dnd-kit/sortable'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { BrowserTab } from '@/apis/browser'
import { AsideBrowserTab } from './aside-browser-tab'

const TAB: BrowserTab = {
  label: 'browser-a',
  url: 'https://void.cloud/guide/quickstart',
  title: 'Quickstart | Void',
  device: null,
  loaded: true
}

function renderTab(overrides: Partial<ComponentProps<typeof AsideBrowserTab>> = {}) {
  const props = {
    tab: TAB,
    active: true,
    menuOpen: false,
    canCloseOthers: true,
    onActivate: vi.fn(),
    onClose: vi.fn(),
    onDuplicate: vi.fn(),
    onCloseOthers: vi.fn(),
    onCloseAll: vi.fn(),
    onMenuOpenChange: vi.fn(),
    isClickSuppressed: function () {
      return false
    },
    ...overrides
  }
  render(
    <DndContext>
      <SortableContext items={[TAB.label]}>
        <AsideBrowserTab {...props} />
      </SortableContext>
    </DndContext>
  )
  return props
}

describe('AsideBrowserTab', function () {
  /**
   * 这条是回归重点：曾经容器里塞了标题 Button + 关闭 Button + 更多 Button，
   * 三个 ghost 按钮各带一层 hover 底色，鼠标进去同时出现三层反馈。
   * 现在标题是纯文本、菜单是零宽 aria-hidden 锚点。
   */
  it('一个标签里只有一个真按钮：关闭', function () {
    renderTab()

    const tab = screen.getByRole('tab')
    const buttons = within(tab).getAllByRole('button')

    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveAccessibleName('关闭标签页')
    // 标题不再是被嵌套的按钮，而是纯文本
    expect(within(tab).getByText('Quickstart | Void').tagName).toBe('SPAN')
  })

  it('点标签激活，点关闭只关闭（stopPropagation 不激活）', function () {
    const props = renderTab()

    fireEvent.click(screen.getByRole('tab'))
    expect(props.onActivate).toHaveBeenCalledWith('browser-a')
    expect(props.onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '关闭标签页' }))
    expect(props.onClose).toHaveBeenCalledWith('browser-a')
    expect(props.onActivate).toHaveBeenCalledTimes(1)
  })

  it('Enter 激活、右键开菜单', function () {
    const props = renderTab()

    fireEvent.keyDown(screen.getByRole('tab'), { key: 'Enter' })
    expect(props.onActivate).toHaveBeenCalledWith('browser-a')

    fireEvent.contextMenu(screen.getByRole('tab'))
    expect(props.onMenuOpenChange).toHaveBeenCalledWith('browser-a', true)
  })

  it('拖拽尾随的那一下 click 不激活标签', function () {
    const props = renderTab({
      isClickSuppressed: function () {
        return true
      }
    })

    fireEvent.click(screen.getByRole('tab'))
    expect(props.onActivate).not.toHaveBeenCalled()
  })
})
