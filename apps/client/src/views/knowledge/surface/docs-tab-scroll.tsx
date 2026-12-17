import { memo } from 'react'

import { Button } from '@cogito/design/components/button'
import { ScrollArea } from '@cogito/design/components/scroll-area'

import type { KnowledgeDocSummary, KnowledgeHit } from '@/apis/knowledge'
import { formatTime } from '@/views/knowledge/lib/format.ts'
import { filterByNoteScope, toNoteDisplayPath } from '@/views/knowledge/lib/note-scope.ts'

/**
 * 笔记列表：只接收列表相关的原始值/数组，配合 memo。
 * 默认按 raw/sources 范围过滤；搜索框敲字（`query` 变化）不该重建整个列表。
 */
interface DocsTabScrollProps {
  docs: KnowledgeDocSummary[]
  hits: KnowledgeHit[]
  isLoading: boolean
  showAllFolders: boolean
  openDoc: (relative: string) => void
}

const DocsTabScroll = memo(function DocsTabScroll(props: DocsTabScrollProps) {
  const docs = filterByNoteScope(props.docs, props.showAllFolders)
  const hits = filterByNoteScope(props.hits, props.showAllFolders)
  return (
    <ScrollArea className="min-h-0 flex-1">
      {hits.length > 0 ? (
        <ul className="mb-2 flex flex-col gap-0.5">
          <li className="px-1 text-xs text-muted-foreground">
            命中 {hits.length}
          </li>
          {hits.map(function (hit) {
            return (
              <li key={hit.docId}>
                <Button
                  variant="ghost"
                  type="button"
                  className="hover:bg-muted/70 h-auto w-full flex-col items-stretch justify-start rounded-lg px-2.5 py-2 text-left whitespace-normal transition-colors"
                  onClick={function () {
                    void props.openDoc(hit.relPath)
                  }}>
                  <span className="min-w-0 truncate text-[13px] font-medium">{hit.title}</span>
                  <span className="text-muted-foreground mt-0.5 min-w-0 truncate text-xs">
                    {hit.snippet}
                  </span>
                </Button>
              </li>
            )
          })}
        </ul>
      ) : null}

      <p className="text-muted-foreground px-1.5 pb-1 text-xs font-medium">
        笔记 {docs.length}
      </p>
      {docs.length === 0 && !props.isLoading ? (
        <div className="text-muted-foreground space-y-1 px-1.5 py-3 text-xs">
          <p className="text-foreground font-medium">暂无笔记</p>
          <p className="text-[12px] leading-relaxed">
            点上方「新建笔记」直接开写；也可以把 Markdown 拖进笔记目录。
          </p>
        </div>
      ) : null}
      <ul className="flex flex-col gap-0.5">
        {docs.map(function (doc) {
          return (
            <li key={doc.id}>
              <Button
                variant="ghost"
                type="button"
                className="hover:bg-muted/70 h-auto w-full flex-col items-stretch justify-start rounded-lg px-2.5 py-2 text-left whitespace-normal transition-colors"
                onClick={function () {
                  void props.openDoc(doc.relPath)
                }}>
                <span className="min-w-0 truncate text-[13px] font-medium">{doc.title}</span>
                <span className="text-muted-foreground mt-0.5 min-w-0 truncate text-xs">
                  {toNoteDisplayPath(doc.relPath) || doc.title} · {doc.wordCount} 字 ·{' '}
                  {formatTime(doc.updatedAt)}
                </span>
              </Button>
            </li>
          )
        })}
      </ul>
    </ScrollArea>
  )
})

export { DocsTabScroll }
