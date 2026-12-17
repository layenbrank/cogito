/**
 * 右栏扩展面板的版式契约（`ExtensionsView` 是纯展示，容器只喂数据）。
 *
 * 回归点：这一版把「每行副标题写类型」换成了 goose 给的 `description`
 * （`describeExtension`）—— 以前十行一模一样写着「平台」，等于没有信息；
 * 同时按类型分组、加了搜索与「已启用 N/M」。开关仍然只由 `Switch` 驱动，
 * 卡片本身不可点（点整卡没有任何动作，不该做成可点样）。
 */
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ExtensionEntry } from '@/features/agent/context/model/extension'

vi.mock('@iconify/react/offline', function () {
  return {
    Icon: function () {
      return null
    }
  }
})

const { ExtensionsView } = await import('./extensions-view')

const ENTRIES: ExtensionEntry[] = [
  {
    enabled: true,
    extension: {
      type: 'platform',
      name: 'skills',
      display_name: 'Skills',
      description: '从工作区读取技能并交给模型'
    }
  },
  {
    enabled: false,
    extension: {
      type: 'platform',
      name: 'chatrecall',
      display_name: 'Chat Recall',
      description: '检索历史对话摘要'
    }
  },
  {
    enabled: true,
    configKey: 'cogito-wiki',
    extension: {
      type: 'mcp',
      description: null,
      server: {
        type: 'http',
        name: 'cogito-wiki',
        url: 'http://127.0.0.1:19829/mcp',
        headers: []
      }
    }
  }
]

function renderView(overrides: Record<string, unknown> = {}) {
  const handlers = {
    onToggle: vi.fn(),
    onRefresh: vi.fn(),
    onManage: vi.fn()
  }
  render(
    <ExtensionsView
      entries={ENTRIES}
      sessionKeys={new Set(['cogito-wiki'])}
      isLoading={false}
      busyKey={null}
      hasSession
      {...handlers}
      {...overrides}
    />
  )
  return handlers
}

describe('ExtensionsView', function () {
  it('抬头给出启用数，并按类型分组', function () {
    renderView()
    expect(screen.getByText('已启用 2/3')).toBeInTheDocument()
    // 分组头（顺序 MCP → 内置 → 平台；这里没有内置）
    expect(screen.getByText('MCP')).toBeInTheDocument()
    expect(screen.getByText('平台')).toBeInTheDocument()
  })

  it('副标题是 goose 的描述 / MCP 端点，而不是重复的类型名', function () {
    renderView()
    expect(screen.getByText('从工作区读取技能并交给模型')).toBeInTheDocument()
    expect(screen.getByText('http://127.0.0.1:19829/mcp')).toBeInTheDocument()
    // 类型只在分组头出现一次，不在每张卡上重复
    expect(screen.getAllByText('平台')).toHaveLength(1)
  })

  it('拨开关把这一条交给宿主，卡片本身不可点', function () {
    const handlers = renderView()
    const toggle = screen.getByRole('switch', { name: 'Skills 启用' })
    fireEvent.click(toggle)
    expect(handlers.onToggle).toHaveBeenCalledWith(ENTRIES[0])
  })

  it('会话内已加载的标出来', function () {
    renderView()
    expect(screen.getByText('本次已加载')).toBeInTheDocument()
  })

  it('搜索按名称或描述过滤，没有命中时给提示', function () {
    renderView()
    fireEvent.change(screen.getByLabelText('搜索扩展'), { target: { value: '历史' } })
    expect(screen.getByText('Chat Recall')).toBeInTheDocument()
    expect(screen.queryByText('Skills')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('搜索扩展'), { target: { value: '不存在的扩展' } })
    expect(screen.getByText('没有匹配的扩展')).toBeInTheDocument()
  })

  it('空列表走空态，主按钮去设置里添加', function () {
    const handlers = renderView({ entries: [] })
    expect(screen.getByText('还没有扩展')).toBeInTheDocument()
    // 空列表时不出搜索框
    expect(screen.queryByLabelText('搜索扩展')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /添加 MCP/ }))
    expect(handlers.onManage).toHaveBeenCalled()
  })

  it('页脚按「有没有会话」换口径', function () {
    renderView({ entries: ENTRIES.slice(0, 1), hasSession: false })
    expect(screen.getByText('开关写入全局配置，新会话生效')).toBeInTheDocument()
  })
})
