import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', function () {
  return { invoke: vi.fn(async function () { return [] }) }
})

import { useMirrorStore } from './mirror'

function buildMirror(id: string, title: string, background: Mirror['background']): Mirror {
  const now = Date.now()
  return {
    id,
    title,
    description: '',
    index: 0,
    mark: '',
    background,
    backdrop: null,
    overlay: '',
    archivedAt: null,
    createdAt: now,
    updatedAt: now
  }
}

afterEach(function () {
  useMirrorStore.setState({ mirrors: [], active: { mirror: null, magneticTile: null } })
})

describe('mirror store', function () {
  it('refreshes the active mirror when the mirror list updates', function () {
    const before = buildMirror('m1', '工作台', null)
    useMirrorStore.setState({ mirrors: [before] })
    useMirrorStore.getState().toCommitMirrorPayload({ mirror: before, magneticTiles: [] })

    const next = buildMirror('m1', '工作台', { image: 'https://example.com/a.jpg' })
    useMirrorStore.getState().toUpdateMirrors([next])

    expect(useMirrorStore.getState().active.mirror?.background).toEqual({
      image: 'https://example.com/a.jpg'
    })
  })
})
