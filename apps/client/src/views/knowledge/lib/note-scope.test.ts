import { describe, expect, it } from 'vitest'

import {
  NOTES_ROOT_REL,
  filterByNoteScope,
  findNoteTargetDir,
  isNoteSourcePath,
  toNoteDisplayPath
} from '@/views/knowledge/lib/note-scope.ts'

describe('note-scope', function () {
  it('只识别 raw/sources 及其子路径', function () {
    expect(isNoteSourcePath('raw/sources/note.md')).toBe(true)
    expect(isNoteSourcePath('raw\\sources\\folder\\note.md')).toBe(true)
    expect(isNoteSourcePath('raw/sources')).toBe(true)
    expect(isNoteSourcePath('wiki/notes/note.md')).toBe(false)
    expect(isNoteSourcePath('raw/parsed/source.md')).toBe(false)
  })

  it('默认隐藏 source 之外的文档与命中', function () {
    const docs = [
      { id: 'a', relPath: 'raw/sources/n.md' },
      { id: 'b', relPath: 'wiki/notes/n.md' },
      { id: 'c', relPath: 'raw/sources/sub/m.md' }
    ]
    expect(
      filterByNoteScope(docs, false).map(function (doc) {
        return doc.id
      })
    ).toEqual(['a', 'c'])
    expect(filterByNoteScope(docs, true)).toHaveLength(3)
  })

  it('目标目录只落在 source 内', function () {
    expect(findNoteTargetDir(null)).toBe(NOTES_ROOT_REL)
    expect(findNoteTargetDir('raw/sources/topic')).toBe('raw/sources/topic')
    expect(findNoteTargetDir('wiki/notes')).toBe(NOTES_ROOT_REL)
  })

  it('展示路径去掉 source 前缀', function () {
    expect(toNoteDisplayPath('raw/sources/topic/n.md')).toBe('topic/n.md')
    expect(toNoteDisplayPath('raw/sources')).toBe('')
    expect(toNoteDisplayPath('wiki/a.md')).toBe('wiki/a.md')
  })
})
