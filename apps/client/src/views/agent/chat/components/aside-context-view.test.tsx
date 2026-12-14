/**
 * 上下文卡的版式契约（`AsideContextView` 是纯展示，容器只喂数据）。
 *
 * 回归点：右栏只有 280…340 宽，这一版重排过大半样式 ——
 * 收起时「已用 / 剩余」必须在同一行、展开后分段条紧跟数字、
 * 自动压缩收成一行控件（说明进 title），压缩按钮在没有会话时仍可点（原因交给 toast）。
 */
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@iconify/react/offline', function () {
  return {
    Icon: function () {
      return null
    }
  }
})

const { AsideContextView } = await import('./aside-context-view')

const BASE = {
  used: 11000,
  max: 128000,
  level: 'ok' as const,
  segments: [
    { label: '系统提示词', tokens: 2000, tint: 'bg-sky-500' },
    { label: '对话', tokens: 9000, tint: 'bg-emerald-500' }
  ],
  drilldown: [{ id: 'm1', label: '把上下文卡重做一遍', tokens: 1200, role: 'user' }],
  compactValue: 'default',
  compactItems: [
    { value: 'default', label: '默认 90%' },
    { value: '0.7', label: '70%' }
  ],
  compactPercent: 90,
  isCompacting: false,
  isCompactDisabled: false,
  compactHint: ''
}

function renderView(overrides: Record<string, unknown> = {}) {
  const handlers = {
    onToggleOpen: vi.fn(),
    onJumpToMessage: vi.fn(),
    onCompactValueChange: vi.fn(),
    onCompactNow: vi.fn()
  }
  render(
    <AsideContextView
      {...BASE}
      isOpen={false}
      isWindowFromPreference={false}
      usage={null}
      thinking={<span>思考强度位</span>}
      {...handlers}
      {...overrides}
    />
  )
  return handlers
}

describe('AsideContextView', function () {
  it('收起：已用 / 上限与剩余同一行，展开键说的是「展开」', function () {
    const handlers = renderView()
    expect(screen.getByText('11.0k')).toBeInTheDocument()
    expect(screen.getByText('/')).toBeInTheDocument()
    expect(screen.getByText('128.0k')).toBeInTheDocument()
    // 剩余与数字同属一行（同一个 flex 容器）
    expect(screen.getByText('剩余 117.0k').parentElement).toBe(
      screen.getByText('11.0k').parentElement
    )
    // 收起时不该出现分段图例
    expect(screen.queryByText('最占上下文')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /展开/ }))
    expect(handlers.onToggleOpen).toHaveBeenCalledTimes(1)
  })

  it('展开：分段图例与最占上下文出现，点一行滚到那条消息', function () {
    const handlers = renderView({ isOpen: true })
    expect(screen.getByText('最占上下文')).toBeInTheDocument()
    expect(screen.getByText('系统提示词')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /把上下文卡重做一遍/ }))
    expect(handlers.onJumpToMessage).toHaveBeenCalledWith('m1')
  })

  it('上一轮用量逐项写出来，单位不拆行', function () {
    renderView({
      usage: {
        inputTokens: 12045,
        outputTokens: 1234,
        cacheHitRate: 0.88,
        requests: 2,
        compactionRequests: 1
      }
    })
    expect(screen.getByText('输入 12.0k')).toBeInTheDocument()
    expect(screen.getByText('输出 1.2k')).toBeInTheDocument()
    expect(screen.getByText('缓存命中 88%')).toBeInTheDocument()
    expect(screen.getByText('2 次请求')).toBeInTheDocument()
    expect(screen.getByText('含压缩')).toBeInTheDocument()
  })

  it('自动压缩：改阈值交给宿主，压缩按钮按忙碌态置灰', function () {
    const handlers = renderView({ isCompactDisabled: true })
    expect(screen.getByText('自动压缩')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '压缩上下文' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '压缩上下文' }))
    expect(handlers.onCompactNow).not.toHaveBeenCalled()
  })

  it('没有会话时不置灰：点了让容器把原因说出来', function () {
    const handlers = renderView({ compactHint: '当前没有打开的会话' })
    const button = screen.getByRole('button', { name: '压缩上下文' })
    expect(button).toBeEnabled()
    expect(button).toHaveAttribute('title', '当前没有打开的会话')
    fireEvent.click(button)
    expect(handlers.onCompactNow).toHaveBeenCalledTimes(1)
  })

  it('思考强度由宿主注入，位置在自动压缩之前', function () {
    renderView({ isOpen: true })
    const thinking = screen.getByText('思考强度位')
    const compact = screen.getByText('自动压缩')
    expect(
      thinking.compareDocumentPosition(compact) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
})
