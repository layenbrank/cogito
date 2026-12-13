/**
 * 目录行的展开 / 收起动画：子树要**先留在 DOM 里**播完高度过渡再卸载，
 * 超过行数阈值时反而必须瞬时卸载（`node_modules` 一次铺开上千行）。
 *
 * 这里只盯状态机的两个契约，不测 CSS（过渡本身由 `grid-template-rows` 完成）：
 * - 收起后子树还在 → `data-state="closed"` → 等动画时长后才消失；
 * - 大目录收起立刻消失，不给主线程逐帧重排的机会。
 */
import '@testing-library/jest-dom/vitest'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileTreeNode } from './file-tree-node'

vi.mock('@iconify/react/offline', function () {
  return { Icon: function () { return null } }
})

const { FileTreeItem } = await import('./file-tree-item')

const noopFetch = function () {
  return Promise.resolve()
}
const noopSelect = function () {}

function makeFile(key: string): FileTreeNode {
  return { title: key.split('/').pop() ?? key, key, isLeaf: true }
}

function makeDir(key: string, children: FileTreeNode[]): FileTreeNode {
  return { title: key, key, isDirectory: true, isLoaded: true, children }
}

function renderTree(node: FileTreeNode, open: boolean) {
  return render(
    <FileTreeItem
      node={node}
      expandedKeys={open ? new Set([node.key]) : new Set()}
      onFetch={noopFetch}
      onSelect={noopSelect}
    />
  )
}

describe('FileTreeDirectoryItem 展开动效', function () {
  beforeEach(function () {
    vi.useFakeTimers()
  })

  afterEach(function () {
    vi.useRealTimers()
  })

  it('收起时子树留在 DOM 播完动画再卸载', async function () {
    const dir = makeDir('docs', [makeFile('docs/a.md')])
    const { container, rerender } = renderTree(dir, false)
    expect(screen.queryByText('a.md')).toBeNull()

    rerender(
      <FileTreeItem
        node={dir}
        expandedKeys={new Set(['docs'])}
        onFetch={noopFetch}
        onSelect={noopSelect}
      />
    )
    expect(screen.getByText('a.md')).toBeInTheDocument()

    rerender(
      <FileTreeItem
        node={dir}
        expandedKeys={new Set()}
        onFetch={noopFetch}
        onSelect={noopSelect}
      />
    )
    const closing = container.querySelector('[data-slot="file-tree-children"]')
    expect(closing).not.toBeNull()
    expect(closing?.getAttribute('data-state')).toBe('closed')

    await act(async function () {
      vi.advanceTimersByTime(400)
    })
    expect(container.querySelector('[data-slot="file-tree-children"]')).toBeNull()
  })

  it('超过行数阈值的大目录收起即卸载', function () {
    const children = Array.from({ length: 61 }, function (_, index) {
      return makeFile('huge/f' + index + '.ts')
    })
    const dir = makeDir('huge', children)
    const { container, rerender } = renderTree(dir, true)
    expect(container.querySelector('[data-slot="file-tree-children"]')).not.toBeNull()

    rerender(
      <FileTreeItem
        node={dir}
        expandedKeys={new Set()}
        onFetch={noopFetch}
        onSelect={noopSelect}
      />
    )
    expect(container.querySelector('[data-slot="file-tree-children"]')).toBeNull()
  })
})
