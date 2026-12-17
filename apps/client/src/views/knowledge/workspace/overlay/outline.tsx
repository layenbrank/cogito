import { Button } from '@cogito/design/components/button'
import { cn } from 'cn'
import { useEffect, useState } from 'react'

import { useKnowledgeStore } from '@/stores/knowledge'
import { PropertiesPanel } from '@/views/knowledge/surface/properties-panel.tsx'
import { t } from '@/views/knowledge/locale.ts'

interface OutlineProps {
  onJump(pos: number): void
}

/** 大纲列表（标题由右栏 tabs 提供，这里只渲染条目） */
function Outline(props: OutlineProps) {
  const outline = useKnowledgeStore(function (state) {
    return state.outline
  })
  const isSessionReady = useKnowledgeStore(function (state) {
    return state.isSessionReady
  })
  const isDocLoading = useKnowledgeStore(function (state) {
    return state.isLoading
  })
  const isBootstrapping = !isSessionReady || isDocLoading
  const [activeID, setActiveID] = useState<string | null>(null)

  useEffect(
    function () {
      if (outline.length === 0) {
        setActiveID(null)
        return
      }
      const headings = Array.from(
        document.querySelectorAll('.tiptap.ProseMirror h1, .tiptap.ProseMirror h2, .tiptap.ProseMirror h3, .tiptap.ProseMirror h4, .tiptap.ProseMirror h5, .tiptap.ProseMirror h6')
      )
      if (headings.length === 0 || typeof IntersectionObserver === 'undefined') {
        return
      }
      const observer = new IntersectionObserver(
        function (entries) {
          const visible = entries
            .filter(function (entry) {
              return entry.isIntersecting
            })
            .sort(function (a, b) {
              return a.boundingClientRect.top - b.boundingClientRect.top
            })
          const first = visible[0]?.target
          if (!(first instanceof HTMLElement)) return
          const text = first.textContent?.trim() ?? ''
          const hit = outline.find(function (item) {
            return item.text.trim() === text
          })
          if (hit) setActiveID(hit.id)
        },
        { rootMargin: '-10% 0px -75% 0px', threshold: [0, 1] }
      )
      headings.forEach(function (heading) {
        observer.observe(heading)
      })
      return function () {
        observer.disconnect()
      }
    },
    [outline]
  )

  return (
    <div className="flex h-full min-h-0 flex-col bg-background/65 backdrop-blur-md">
      {!isBootstrapping ? <PropertiesPanel /> : null}
      <ul className="min-h-0 flex-1 list-none overflow-y-auto overscroll-y-contain p-1 text-sm">
        {isBootstrapping ? (
          <li className="space-y-2 px-2 py-3" aria-hidden>
            {[0, 1, 2, 3].map(function (index) {
              return (
                <div
                  key={index}
                  className="h-3 animate-pulse rounded bg-muted"
                  style={{ width: `${78 - index * 10}%`, marginLeft: index > 1 ? 10 : 0 }}
                />
              )
            })}
          </li>
        ) : outline.length === 0 ? (
          <li className="px-2 py-3 text-xs text-muted-foreground">{t('NO_OUTLINE')}</li>
        ) : (
          outline.map(function (item) {
            const isActive = item.id === activeID
            return (
              <li key={item.id}>
                <Button
                  variant="ghost"
                  type="button"
                  className={cn(
                    'h-auto w-full justify-start rounded-sm px-2 py-1 text-left font-normal hover:bg-muted',
                    item.level === 1 && 'font-medium',
                    item.level > 1 && 'text-muted-foreground',
                    isActive && 'bg-primary/10 text-primary hover:bg-primary/15'
                  )}
                  style={{ paddingLeft: `${(item.level - 1) * 10 + 8}px` }}
                  onClick={function () {
                    setActiveID(item.id)
                    props.onJump(item.pos)
                  }}>
                  <span className="block min-w-0 w-full truncate text-left">{item.text}</span>
                </Button>
              </li>
            )
          })
        )}
      </ul>
    </div>
  )
}

export default Outline
