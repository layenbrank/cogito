/**
 * Explorer 扁平列表的展开 / 收起动画：新增行先包进 `explorer-grow` 块播高度过渡，
 * 删除时旧行**暂留**在 DOM 里播完再消失。
 *
 * 只盯这两个契约，不测 CSS（过渡本身是 `grid-template-rows`）：
 * 块在动画期存在、动画结束后行回到普通列表；删除动画期行不会瞬间消失。
 */
import '@testing-library/jest-dom/vitest'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileTreeNode } from '@/views/workspace/overlay/file-tree-node'

vi.mock('@iconify/react/offline', function () {
  return { Icon: function () { return null } }
})

class ResizeObserverStub {
  observe() {}
  disconnect() {}
}

vi.stubGlobal('ResizeObserver', ResizeObserverStub)

const { ExplorerFlatList } = await import('./explorer-flat-list')
const { flattenExplorerRows } = await import('./explorer-rows')

const dir: FileTreeNode = {
  title: 'docs',
  key: 'docs',
  isDirectory: true,
  isLoaded: true,
  children: [
    { title: 'a.ts', key: 'docs/a.ts', isLeaf: true },
    { title: 'b.ts', key: 'docs/b.ts', isLeaf: true }
  ]
}
const other: FileTreeNode = { title: 'readme.md', key: 'readme.md', isLeaf: true }

function renderTree(expanded: boolean) {
  const nodes = [dir, other]
  const rows = flattenExplorerRows(nodes, new Set(expanded ? ['docs'] : []))
  return render(
    <ExplorerFlatList
      rows={rows}
      rootKey="root"
      activeKey={null}
      isExpanded={function () {
        return expanded
      }}
      onSelect={function () {}}
      onExpandChange={function () {}}
    />
  )
}

describe('ExplorerFlatList 展开动效', function () {
  beforeEach(function () {
    vi.useFakeTimers()
  })

  afterEach(function () {
    vi.useRealTimers()
  })

  it('展开：先挂动画块，播完并回普通列表', async function () {
    const { container, rerender } = renderTree(false)
    expect(container.querySelector('[data-slot="explorer-grow"]')).toBeNull()

    rerender(
      <ExplorerFlatList
        rows={flattenExplorerRows([dir, other], new Set(['docs']))}
        rootKey="root"
        activeKey={null}
        isExpanded={function () {
          return true
        }}
        onSelect={function () {}}
        onExpandChange={function () {}}
      />
    )

    const block = container.querySelector('[data-slot="explorer-grow"]')
    expect(block).not.toBeNull()
    expect(screen.getByText('a.ts')).toBeInTheDocument()

    await act(async function () {
      vi.advanceTimersByTime(400)
    })
    expect(container.querySelector('[data-slot="explorer-grow"]')).toBeNull()
    expect(screen.getByText('a.ts')).toBeInTheDocument()
  })

  it('收起：旧行留在 DOM 播完动画再消失', async function () {
    const { container, rerender } = renderTree(true)

    rerender(
      <ExplorerFlatList
        rows={flattenExplorerRows([dir, other], new Set())}
        rootKey="root"
        activeKey={null}
        isExpanded={function () {
          return false
        }}
        onSelect={function () {}}
        onExpandChange={function () {}}
      />
    )

    const block = container.querySelector('[data-slot="explorer-grow"]')
    expect(block).not.toBeNull()
    expect(block?.getAttribute('data-state')).toBe('closed')
    expect(screen.getByText('a.ts')).toBeInTheDocument()

    await act(async function () {
      vi.advanceTimersByTime(400)
    })
    expect(container.querySelector('[data-slot="explorer-grow"]')).toBeNull()
    expect(screen.queryByText('a.ts')).toBeNull()
  })
})
