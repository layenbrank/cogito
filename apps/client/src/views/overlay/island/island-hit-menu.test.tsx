/**
 * 灵动岛右键菜单：只断言「菜单项集合 + 复制的内容」，
 * 图标组件用空实现替掉（避免测试拉起整包 iconify 数据）。
 */
import { describe, expect, it, vi } from 'vitest'

import type { MenuItem } from '@/components/contextmenu'
import type { Hit } from '@/features/command-bar/types'
import { findHitMenuItems } from '@/views/overlay/island/island-hit-menu.tsx'

vi.mock('@iconify/react/offline', function () {
  return {
    Icon: function () {
      return null
    }
  }
})

function makeHit(patch: Partial<Hit>): Hit {
  return {
    domain: 'tile',
    id: 'tile-1',
    title: '磁贴标题',
    score: 1,
    run: function () {},
    ...patch
  }
}

/** 触发某一项（菜单项里的 onSelect 只用到 selectInfo 的 key 之外无字段） */
function fire(items: MenuItem[], key: string) {
  const item = items.find(function (entry) {
    return entry.key === key
  })
  expect(item, `缺少菜单项 ${key}`).toBeDefined()
  const select = item?.onSelect as ((info: unknown) => void) | undefined
  select?.({})
}

function keys(items: MenuItem[]): Array<string | undefined> {
  return items.map(function (item) {
    return item.key
  })
}

describe('island hit menu', function () {
  it('文件命中：打开 / 定位 / 复制路径 / 复制所在文件夹 / 复制名称', function () {
    const copied: string[] = []
    const open = vi.fn()
    const reveal = vi.fn()
    const items = findHitMenuItems(
      makeHit({
        domain: 'file',
        id: 'D:\\work\\notes.md',
        title: 'notes.md',
        subtitle: 'D:\\work',
        reveal: function () {}
      }),
      {
        onOpen: open,
        onReveal: reveal,
        onCopy: function (text) {
          copied.push(text)
        }
      }
    )

    expect(keys(items)).toEqual([
      'open',
      'reveal',
      'sep-file',
      'copy-path',
      'copy-dir',
      'copy-name'
    ])

    fire(items, 'open')
    fire(items, 'reveal')
    fire(items, 'copy-path')
    fire(items, 'copy-dir')
    fire(items, 'copy-name')

    expect(open).toHaveBeenCalledTimes(1)
    expect(reveal).toHaveBeenCalledTimes(1)
    expect(copied).toEqual(['D:\\work\\notes.md', 'D:\\work', 'notes.md'])
  })

  it('没有 reveal 的命中不给「在资源管理器中显示」', function () {
    const items = findHitMenuItems(makeHit({ domain: 'tile' }), {
      onOpen: function () {},
      onCopy: function () {}
    })
    expect(keys(items)).toEqual(['open', 'sep-text', 'copy-name'])
  })

  it('web 只对 url: 命中给「复制链接」，复制的是规范化后的地址', function () {
    const copied: string[] = []
    const actions = {
      onOpen: function () {},
      onCopy: function (text: string) {
        copied.push(text)
      }
    }

    const urlHit = findHitMenuItems(
      makeHit({ domain: 'web', id: 'url:cogito.app', title: 'https://cogito.app' }),
      actions
    )
    expect(keys(urlHit)).toContain('copy-url')
    fire(urlHit, 'copy-url')
    expect(copied).toEqual(['https://cogito.app'])

    const matchHit = findHitMenuItems(
      makeHit({ domain: 'web', id: 'match:bing:foo', title: '在 Bing 搜索「foo」' }),
      actions
    )
    expect(keys(matchHit)).not.toContain('copy-url')
  })
})
