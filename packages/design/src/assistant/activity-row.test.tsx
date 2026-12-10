/**
 * Activity Row：全工具统一的一行（28px）。
 * 锁三件事：结构槽位、右侧统计/耗时/状态、可折叠行的 aria 语义。
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import { ActivityRow } from './activity-row'

vi.mock('@iconify/react/offline', function () {
  return {
    Icon: function StubIcon(props: { icon: string; className?: string }) {
      return (
        <span
          data-icon={props.icon}
          className={props.className}
        />
      )
    }
  }
})

function markup(props: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    <ActivityRow
      icon="lucide:file-pen-line"
      verb="写入文件"
      target="src/app.ts"
      stats={[
        { key: 'added', label: '+12', tone: 'success' },
        { key: 'removed', label: '−3', tone: 'danger' }
      ]}
      duration="1.2s"
      status="failed"
      {...props}>
      <div data-slot="fixture-detail">详情</div>
    </ActivityRow>
  )
}

describe('ActivityRow', function () {
  it('一行排：图标 / 动词 / 对象 / 统计 / 耗时 / 状态', function () {
    const html = markup()
    expect(html).toContain('data-slot="activity-row"')
    expect(html).toContain('data-status="failed"')
    expect(html).toContain('data-icon="lucide:file-pen-line"')
    expect(html).toContain('写入文件')
    expect(html).toContain('src/app.ts')
    expect(html).toContain('+12')
    expect(html).toContain('−3')
    expect(html).toContain('1.2s')
    expect(html).toContain('data-icon="lucide:x"')
    // 行高与其它工具行同一口径
    expect(html).toContain('h-7')
    expect(html.indexOf('写入文件')).toBeLessThan(html.indexOf('src/app.ts'))
  })

  it('有详情时可折叠：初始 aria-expanded=false', function () {
    const html = markup()
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('aria-label="写入文件 src/app.ts（失败）"')
  })

  it('没有详情时不渲染折叠箭头，也不可展开', function () {
    const html = renderToStaticMarkup(
      <ActivityRow
        icon="lucide:file-text"
        verb="读取文件"
        target="src/app.ts"
        status="done"
      />
    )
    expect(html).not.toContain('aria-expanded')
    expect(html).not.toContain('lucide:chevron-right')
  })

  it('defaultOpen 让失败行直接展开', function () {
    const html = markup({ defaultOpen: true })
    expect(html).toContain('aria-expanded="true"')
  })
})
