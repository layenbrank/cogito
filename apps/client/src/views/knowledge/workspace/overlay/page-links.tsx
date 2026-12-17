/**
 * Page Links：当前文档出链/反链/断链 + 建缺失页。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import { ScrollArea } from '@cogito/design/components/scroll-area'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { useSpacesStore } from '@/stores/spaces'
import { useKnowledgeStore } from '@/stores/knowledge'
import {
  insertMissingWikiPage,
  readPageLinkBuckets,
  type PageLinkBuckets
} from '@/views/knowledge/lib/page-links.ts'
import { findSpaceDocByTitle, openSpaceDoc } from '@/views/knowledge/lib/open-space-doc.ts'
import { joinPath } from '@/views/knowledge/lib/path.ts'
import { openEditorPath } from '@/views/knowledge/workspace/editor-context.ts'

function PageLinks() {
  const docs = useSpacesStore(function (state) {
    return state.docs
  })
  const spaces = useSpacesStore(function (state) {
    return state.spaces
  })
  const activeSpaceID = useSpacesStore(function (state) {
    return state.activeSpaceID
  })
  const rescan = useSpacesStore(function (state) {
    return state.rescan
  })
  const activePath = useKnowledgeStore(function (state) {
    return state.activePath
  })
  const activeDoc = useKnowledgeStore(function (state) {
    return state.activeDoc
  })
  const [links, setLinks] = useState<PageLinkBuckets | null>(null)
  const [busy, setBusy] = useState(false)

  const space = spaces.find(function (item) {
    return item.id === activeSpaceID
  })
  const relPath =
    activeDoc?.relPath ||
    (activePath && space?.rootPath
      ? activePath.replace(/\\/g, '/').replace(space.rootPath.replace(/\\/g, '/') + '/', '')
      : null)

  useEffect(
    function () {
      let alive = true
      void readPageLinkBuckets({
        rootPath: space?.rootPath,
        relPath,
        docs,
        version: activeDoc?.revision ?? null
      })
        .then(function (next) {
          if (alive) setLinks(next)
        })
        .catch(function (error: unknown) {
          console.error('[page-links] refresh failed', error)
        })
      return function () {
        alive = false
      }
    },
    [space?.rootPath, relPath, docs, activeDoc?.revision]
  )

  async function refresh() {
    try {
      setLinks(
        await readPageLinkBuckets({
          rootPath: space?.rootPath,
          relPath,
          docs,
          version: activeDoc?.revision ?? null,
          force: true
        })
      )
    } catch (error) {
      console.error('[page-links] refresh failed', error)
    }
  }

  async function createMissing(title: string, withAcp: boolean) {
    const space = spaces.find(function (item) {
      return item.id === activeSpaceID
    })
    if (!space?.rootPath) return
    setBusy(true)
    try {
      const relative = await insertMissingWikiPage({
        rootPath: space.rootPath,
        title,
        draftWithAcp: withAcp
      })
      void rescan()
      openEditorPath(joinPath(space.rootPath, relative))
      toast.success(withAcp ? '已 ACP 起草并打开' : '已创建 stub')
      await refresh()
    } catch (error) {
      console.error('[page-links] create failed', error)
      toast.error(error instanceof Error ? error.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  function openLinkedTitle(title: string) {
    const hit = findSpaceDocByTitle(title)
    if (hit) {
      openSpaceDoc(hit.relPath)
      return
    }
    toast.message(`当前空间没有找到「${title}」`, {
      description: '可以从断链区创建页面。'
    })
  }

  if (!links) {
    return (
      <p className="text-muted-foreground px-2 py-2 text-xs">打开笔记后显示链接</p>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1">
      <div className="flex items-center gap-2 px-2 py-1">
        <span className="text-muted-foreground text-xs font-medium">链接</span>
        <Button
          size="icon"
          variant="ghost"
          className="text-muted-foreground ml-auto size-7"
          aria-label="刷新链接"
          title="刷新链接"
          onClick={function () {
            void refresh()
          }}>
          <Icon
            icon="lucide:refresh-cw"
            className="size-3.5"
          />
        </Button>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        <section className="mb-2 px-2">
          <p className="text-muted-foreground mb-1 text-xs font-medium">
            出链 {links.outbound.length}
          </p>
          <ul className="space-y-0.5 text-xs">
            {links.outbound.map(function (title) {
              return (
                <li key={`out-${title}`}>
                  <button
                    type="button"
                    className="hover:bg-muted/50 text-foreground w-full truncate rounded px-1 py-1 text-left"
                    onClick={function () {
                      openLinkedTitle(title)
                    }}>
                    {title}
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
        <section className="mb-2 px-2">
          <p className="text-muted-foreground mb-1 text-xs font-medium">
            反链 {links.inboundEntries.length}
          </p>
          <ul className="space-y-1 text-xs">
            {links.inboundEntries.map(function (entry) {
              return (
                <li key={`in-${entry.title}`}>
                  <button
                    type="button"
                    className="hover:bg-muted/50 text-foreground w-full rounded px-1 py-1 text-left"
                    title={entry.snippet || entry.title}
                    onClick={function () {
                      openLinkedTitle(entry.title)
                    }}>
                    <span className="block truncate font-medium">{entry.title}</span>
                    {entry.snippet ? (
                      <span className="text-muted-foreground mt-0.5 line-clamp-2 block text-xs leading-relaxed">
                        {entry.snippet}
                      </span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
        <section className="px-2 pb-2">
          <p className="text-muted-foreground mb-1 text-xs font-medium">
            断链 {links.broken.length}
          </p>
          <ul className="flex flex-col gap-1">
            {links.broken.map(function (title) {
              return (
                <li
                  key={`brk-${title}`}
                  className="border-border rounded border px-1.5 py-1 text-xs">
                  <p className="truncate">{title}</p>
                  <div className="mt-1 flex gap-1">
                    <Button
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={busy}
                      onClick={function () {
                        void createMissing(title, false)
                      }}>
                      建 stub
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      disabled={busy}
                      onClick={function () {
                        void createMissing(title, true)
                      }}>
                      ACP 起草
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      </ScrollArea>
    </div>
  )
}

export { PageLinks }
