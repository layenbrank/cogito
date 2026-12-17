import { useEffect, useState } from 'react'

import type { KnowledgeHit } from '@/shared/ipc/specs/knowledge'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useSpacesStore } from '@/stores/spaces'
import { toNoteDisplayPath, isNoteSourcePath } from '@/views/knowledge/lib/note-scope.ts'
import { findFileName } from '@/views/knowledge/lib/path.ts'
import { searchKnowledgeHybrid } from '@/views/knowledge/lib/doc-search.ts'
import { createNoteInSource } from '@/views/knowledge/lib/session.ts'
import { openSpaceDoc } from '@/views/knowledge/lib/open-space-doc.ts'

const SEARCH_DEBOUNCE_MS = 180

function matchesQuery(text: string, query: string): boolean {
  const hay = text.toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every(function (token) {
      return hay.includes(token)
    })
}

function useNavigationSearch(query: string) {
  const activeSpaceID = useSpacesStore(function (state) {
    return state.activeSpaceID
  })
  const docs = useSpacesStore(function (state) {
    return state.docs
  })
  const showAllFolders = useKnowledgeStore(function (state) {
    return state.showAllFolders
  })
  const [hits, setHits] = useState<KnowledgeHit[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(
    function () {
      const trimmed = query.trim()
      if (!trimmed) {
        setHits([])
        setIsSearching(false)
        setActiveIndex(0)
        return
      }
      let cancelled = false
      const timer = window.setTimeout(function () {
        setIsSearching(true)
        void searchKnowledgeHybrid(trimmed, {
          spaceId: activeSpaceID ?? undefined,
          topK: 12
        })
          .then(function (result) {
            if (cancelled) return
            const fts = result.hits.filter(function (hit) {
              return showAllFolders || isNoteSourcePath(hit.relPath)
            })
            const seen = new Set(
              fts.map(function (hit) {
                return hit.relPath.replace(/\\/g, '/').toLowerCase()
              })
            )
            // 刚创建的笔记可能还没进 FTS：本地标题/路径补一层，保证搜得到
            const local: KnowledgeHit[] = docs
              .filter(function (doc) {
                if (!showAllFolders && !isNoteSourcePath(doc.relPath)) return false
                if (seen.has(doc.relPath.replace(/\\/g, '/').toLowerCase())) return false
                return matchesQuery(`${doc.title} ${doc.relPath}`, trimmed)
              })
              .map(function (doc) {
                return {
                  docId: doc.id,
                  spaceId: doc.spaceId,
                  title: doc.title || findFileName(doc.relPath),
                  relPath: doc.relPath,
                  snippet: toNoteDisplayPath(doc.relPath) || doc.relPath,
                  score: 0.5,
                  mode: 'title'
                }
              })
            setHits([...fts, ...local])
            setActiveIndex(0)
          })
          .catch(function (error) {
            if (cancelled) return
            console.warn('[knowledge] sidebar search failed', error)
            setHits([])
          })
          .finally(function () {
            if (!cancelled) setIsSearching(false)
          })
      }, SEARCH_DEBOUNCE_MS)
      return function () {
        cancelled = true
        window.clearTimeout(timer)
      }
    },
    [query, activeSpaceID, docs, showAllFolders]
  )

  function selectHit(hit: KnowledgeHit) {
    const relPath = hit.relPath || hit.docId
    if (relPath) openSpaceDoc(relPath)
  }

  async function createFromQuery(): Promise<boolean> {
    const title = query.trim()
    if (!title) return false
    return createNoteInSource({ title })
  }

  return {
    hits,
    isSearching,
    activeIndex,
    setActiveIndex,
    selectHit,
    createFromQuery
  }
}

export { useNavigationSearch }
export type { KnowledgeHit }
