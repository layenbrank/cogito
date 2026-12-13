/**
 * 储藏列表：列表本身就是入口（不再藏进「⋯」），点一行就地展开文件清单，
 * 点文件把两侧 oid 交给宿主开 diff；行级菜单给应用 / 弹出 / 删除。
 */
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { StashEntry, StashFilesResult } from '@/apis/workspace-git'

vi.mock('@iconify/react/offline', function () {
  return { Icon: function () { return null } }
})

vi.mock('sonner', function () {
  return { toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }
})

const { StashesSection } = await import('./stashes-section')

const ok = function () {
  return Promise.resolve({ ok: true, message: 'ok' })
}

const SHOWN: StashFilesResult = {
  oid: 'aaaaaaaabbbbbbbb',
  parentOid: 'ccccccccdddddddd',
  untrackedOid: null,
  files: [
    {
      path: 'src/login.ts',
      status: 'M',
      added: 3,
      deleted: 1,
      baseOid: 'ccccccccdddddddd',
      headOid: 'aaaaaaaabbbbbbbb'
    }
  ]
}

const STASHES: StashEntry[] = [
  { index: 0, selector: 'stash@{0}', message: '改到一半的登录页', committedAt: Date.now() / 1000 - 60 },
  { index: 1, selector: 'stash@{1}', message: '临时调试代码', committedAt: Date.now() / 1000 - 7200 }
]

function renderSection() {
  const handlers = {
    onStashPush: vi.fn(ok),
    onStashApply: vi.fn(ok),
    onStashDrop: vi.fn(ok),
    onLoadFiles: vi.fn(function () {
      return Promise.resolve(SHOWN)
    }),
    onOpenFile: vi.fn()
  }
  render(
    <StashesSection
      stashes={STASHES}
      onStashPush={handlers.onStashPush}
      onStashApply={handlers.onStashApply}
      onStashDrop={handlers.onStashDrop}
      onLoadFiles={handlers.onLoadFiles}
      onOpenFile={handlers.onOpenFile}
    />
  )
  return handlers
}

describe('StashesSection', function () {
  it('列出每条储藏，表头 + 直接储藏（默认不含未跟踪）', function () {
    const handlers = renderSection()

    expect(screen.getByText('改到一半的登录页')).toBeInTheDocument()
    expect(screen.getByText('临时调试代码')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '储藏当前改动' }))
    expect(handlers.onStashPush).toHaveBeenCalledWith({})
  })

  it('点一条储藏展开文件清单，点文件带出两侧 oid', async function () {
    const handlers = renderSection()

    fireEvent.click(screen.getByRole('button', { name: /改到一半的登录页/ }))
    expect(handlers.onLoadFiles).toHaveBeenCalledWith('stash@{0}')

    const file = await screen.findByRole('button', { name: /login\.ts/ })
    fireEvent.click(file)
    expect(handlers.onOpenFile).toHaveBeenCalledWith({
      relative: 'src/login.ts',
      baseOid: 'ccccccccdddddddd',
      headOid: 'aaaaaaaabbbbbbbb'
    })
  })

  it('行菜单：应用保留、弹出删除、删除', async function () {
    const handlers = renderSection()

    fireEvent.click(screen.getByRole('button', { name: '储藏 stash@{0} 的操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /应用（保留储藏）/ }))
    await waitFor(function () {
      expect(handlers.onStashApply).toHaveBeenCalledWith(0, false)
    })

    fireEvent.click(screen.getByRole('button', { name: '储藏 stash@{1} 的操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /弹出（应用并删除）/ }))
    await waitFor(function () {
      expect(handlers.onStashApply).toHaveBeenCalledWith(1, true)
    })

    fireEvent.click(screen.getByRole('button', { name: '储藏 stash@{0} 的操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除' }))
    await waitFor(function () {
      expect(handlers.onStashDrop).toHaveBeenCalledWith(0)
    })
  })

  it('空列表给出下一步提示', function () {
    render(
      <StashesSection
        stashes={[]}
        onStashPush={ok}
        onStashApply={ok}
        onStashDrop={ok}
        onLoadFiles={function () {
          return Promise.resolve(SHOWN)
        }}
        onOpenFile={function () {}}
      />
    )
    expect(screen.getByText(/没有储藏/)).toBeInTheDocument()
  })
})
