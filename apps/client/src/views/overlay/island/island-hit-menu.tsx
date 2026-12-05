/**
 * 灵动岛命中行的右键菜单项。
 *
 * 纯数据构造（不碰 UI 状态），便于单测：给一条 `Hit` 就能断言菜单项。
 * - 「打开 / 在资源管理器中显示」复用 `Hit.run` / `Hit.reveal`（文件命中的 reveal 是 Rust
 *   `search:revealFile`，带索引白名单校验），所以这里不自己拼路径；
 * - 复制类全在前端完成：文件命的 `id` 是绝对路径、`subtitle` 是所在目录。
 *
 * 刻意**不做**「复制链接」以外的 URL 猜测：`web` 域的 `id` 是 `url:/match:/suggest:` 前缀
 * 的内部键，不是可直接打开的地址；只有 `url:` 那条的 `title` 才是规范化后的地址。
 */
import { Icon } from '@iconify/react/offline'

import type { MenuItem } from '@/components/contextmenu'
import type { Hit } from '@/features/command-bar/types'

interface IslandHitMenuActions {
  onOpen: () => void
  /** 只有带 `reveal` 的命中（文件类）才有 */
  onReveal?: () => void
  onCopy: (text: string, label: string) => void
}

function glyph(name: string) {
  return (
    <Icon
      icon={name}
      aria-hidden
      className="size-4"
    />
  )
}

function findHitMenuItems(hit: Hit, actions: IslandHitMenuActions): MenuItem[] {
  const items: MenuItem[] = [
    {
      key: 'open',
      label: '打开',
      shortcut: 'Enter',
      icon: glyph('lucide:corner-down-left'),
      onSelect: actions.onOpen
    }
  ]

  if (actions.onReveal) {
    items.push({
      key: 'reveal',
      label: '在文件资源管理器中显示',
      shortcut: 'Alt+Enter',
      icon: glyph('lucide:folder-symlink'),
      onSelect: actions.onReveal
    })
  }

  // 文件类：`id` = 绝对路径，`subtitle` = 所在目录
  if (hit.domain === 'file') {
    const dir = hit.subtitle
    items.push(
      { key: 'sep-file', type: 'divider' },
      {
        key: 'copy-path',
        label: '复制路径',
        icon: glyph('lucide:clipboard-copy'),
        onSelect: function () {
          actions.onCopy(hit.id, '路径')
        }
      }
    )
    if (dir) {
      items.push({
        key: 'copy-dir',
        label: '复制所在文件夹',
        icon: glyph('lucide:folder-cog'),
        onSelect: function () {
          actions.onCopy(dir, '文件夹路径')
        }
      })
    }
    items.push({
      key: 'copy-name',
      label: '复制名称',
      icon: glyph('lucide:type'),
      onSelect: function () {
        actions.onCopy(hit.title, '名称')
      }
    })
    return items
  }

  items.push(
    { key: 'sep-text', type: 'divider' },
    {
      key: 'copy-name',
      label: '复制名称',
      icon: glyph('lucide:type'),
      onSelect: function () {
        actions.onCopy(hit.title, '名称')
      }
    }
  )

  // `url:` 那条的 title 就是地址本身（`match:` / `suggest:` 拿不到解析后的地址，不给这条）
  if (hit.domain === 'web' && hit.id.startsWith('url:')) {
    items.push({
      key: 'copy-url',
      label: '复制链接',
      icon: glyph('lucide:link'),
      onSelect: function () {
        actions.onCopy(hit.title, '链接')
      }
    })
  }

  return items
}

export { findHitMenuItems }
export type { IslandHitMenuActions }
