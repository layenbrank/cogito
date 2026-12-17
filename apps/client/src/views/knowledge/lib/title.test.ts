import { describe, expect, it } from 'vitest'

import { findDocTitle, toSafeFileName } from '@/views/knowledge/lib/title.ts'
import {
  formatTagList,
  parseFrontMatterEntries,
  parseTagList,
  setFrontMatterEntry,
  unquoteYamlValue
} from '@/views/knowledge/lib/front-matter-edit.ts'
import { splitHighlightSegments } from '@/views/knowledge/lib/highlight-text.ts'

describe('title helpers', () => {
  it('prefers frontmatter title, then leading H1, then filename without .md', () => {
    expect(findDocTitle('---\ntitle: "可读标题"\ntype: concept\n---\n# 旧标题\n', 'wiki/a.md')).toBe(
      '可读标题'
    )
    expect(findDocTitle('# 正文标题\n', 'notes/a.md')).toBe('正文标题')
    expect(findDocTitle('', 'raw/sources/未命名笔记.md')).toBe('未命名笔记')
  })

  it('sanitizes file-name characters and trims dots/length', () => {
    expect(toSafeFileName('  周报: Q3/Q4 *终稿*  ')).toBe('周报 Q3 Q4 终稿')
    expect(toSafeFileName('...')).toBe('')
    expect(toSafeFileName('a'.repeat(100))).toHaveLength(80)
  })
})

describe('front-matter editing helpers', () => {
  it('sets and replaces a field while preserving other lines', () => {
    const start = 'type: concept\ntags: [a, b]'
    expect(setFrontMatterEntry(start, 'title', '新标题')).toBe(
      'type: concept\ntags: [a, b]\ntitle: 新标题'
    )
    expect(setFrontMatterEntry(start, 'type', 'note')).toBe(
      'type: note\ntags: [a, b]'
    )
  })

  it('parses entries, quoted values and tag lists', () => {
    expect(parseFrontMatterEntries('title: "Hello: world"\ntags: [a, "b c"]')).toEqual([
      { key: 'title', value: '"Hello: world"' },
      { key: 'tags', value: '[a, "b c"]' }
    ])
    expect(unquoteYamlValue('"Hello: world"')).toBe('Hello: world')
    expect(parseTagList('[a, "b c"]')).toEqual(['a', 'b c'])
    expect(formatTagList(['a', 'b c'])).toBe('[a, b c]')
  })
})

describe('search highlight segments', () => {
  it('marks all query tokens case-insensitively', () => {
    const segments = splitHighlightSegments('Roadmap for Road', 'road')
    expect(segments).toEqual([
      { text: 'Road', isMatch: true },
      { text: 'map for ', isMatch: false },
      { text: 'Road', isMatch: true }
    ])
  })

  it('returns plain text for empty query', () => {
    expect(splitHighlightSegments('hello', '   ')).toEqual([
      { text: 'hello', isMatch: false }
    ])
  })
})
