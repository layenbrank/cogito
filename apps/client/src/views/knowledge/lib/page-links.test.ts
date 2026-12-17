import { describe, expect, it } from 'vitest'

import { findMentionSnippet, findPageLinks } from '@/views/knowledge/lib/page-links.ts'

describe('page links inbound context', () => {
  it('collects inbound entries with cleaned mention snippets', () => {
    const pages = [
      {
        relative: 'wiki/concepts/a.md',
        title: 'A',
        content: '## 正文\n\n这里引用 [[B|别名B]] 来说明。\n'
      },
      {
        relative: 'wiki/concepts/b.md',
        title: 'B',
        content: '# B\n'
      }
    ]
    const links = findPageLinks(pages, 'wiki/concepts/b.md')
    expect(links.inbound).toEqual(['A'])
    expect(links.inboundEntries).toEqual([
      { title: 'A', snippet: '这里引用 别名B 来说明。' }
    ])
  })

  it('returns an empty snippet when the mention line is unavailable', () => {
    expect(findMentionSnippet('no link here', 'B')).toBe('')
  })

  it('returns inboundEntries for a page with no links', () => {
    const links = findPageLinks([{ relative: 'wiki/b.md', title: 'B', content: 'x' }], 'wiki/b.md')
    expect(links.inboundEntries).toEqual([])
  })
})
