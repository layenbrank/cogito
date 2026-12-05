import { describe, expect, it } from 'vitest'

import { findHitTint } from '@/features/command-bar/tint'
import type { Hit } from '@/features/command-bar/types'

function makeHit(patch: Partial<Hit>): Hit {
  return {
    domain: 'file',
    id: 'id',
    title: 'title',
    score: 1,
    run: function () {},
    ...patch
  }
}

describe('findHitTint', function () {
  it('文件按扩展名图标分流', function () {
    expect(findHitTint(makeHit({ icon: 'lucide:folder' }))?.badge).toContain('amber')
    expect(findHitTint(makeHit({ icon: 'lucide:file-code' }))?.badge).toContain('sky')
    expect(findHitTint(makeHit({ icon: 'lucide:file-image' }))?.badge).toContain('fuchsia')
    expect(findHitTint(makeHit({ icon: 'lucide:file-archive' }))?.badge).toContain('orange')
  })

  it('未知文件类型保持中性', function () {
    expect(findHitTint(makeHit({ icon: 'lucide:file' }))).toBeNull()
    expect(findHitTint(makeHit({}))).toBeNull()
  })

  it('其余域按域上色，且不被图标带偏', function () {
    expect(findHitTint(makeHit({ domain: 'web', icon: 'lucide:globe' }))?.well).toContain('sky')
    expect(findHitTint(makeHit({ domain: 'command' }))?.well).toContain('primary')
    // 知识库命中也可能用 file-text 图标，不该因此变成文件的紫色
    expect(findHitTint(makeHit({ domain: 'knowledge', icon: 'lucide:file-text' }))?.well).toContain(
      'emerald'
    )
  })
})
