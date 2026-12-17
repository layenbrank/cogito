import { Button } from '@cogito/design/components/button'
import { Input } from '@cogito/design/components/input'
import { Kbd } from '@cogito/design/components/kbd'
import { Icon } from '@iconify/react'
import { useState, type ReactNode } from 'react'

import type { AlbumCountRow, GalleryRow, SmartAlbumRow } from '@/views/gallery/model/asset'
import { VIEWS, type GalleryViewID } from '@/views/gallery/model/views'

/**
 * 左侧栏：视图定义 + 相簿 + 智能相簿 + 系统分组。
 *
 * 视图是**纯数据**（`model/views.ts`），这里只负责渲染 —— 新增视图不改 UI 代码。
 */
interface AlbumModel {
  id: string
  name: string
}

interface SidebarProps {
  activeViewID: GalleryViewID
  activeAlbumID: string | null
  activeSmartAlbumID: string | null
  albums: AlbumModel[]
  albumCounts: AlbumCountRow[]
  smartAlbums: SmartAlbumRow[]
  countByView: Record<string, number>
  onSelectView: (viewID: GalleryViewID) => void
  onSelectAlbum: (albumID: string) => void
  onSelectSmartAlbum: (smartAlbumID: string) => void
  onCreateAlbum: (name: string) => void
  onRemoveAlbum: (albumID: string) => void
  onRemoveSmartAlbum: (smartAlbumID: string) => void
  /** 搜索快捷键文案（平台相关：⌘K / Ctrl+K） */
  searchHint: string
}

function Section(props: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <div className="px-2.5 pb-1 pt-4 text-xs font-medium tracking-wide text-muted-foreground/80">
        {props.title}
      </div>
      {props.children}
    </div>
  )
}

function Row(props: {
  icon: string
  label: string
  count?: number
  active: boolean
  onClick: () => void
  onRemove?: () => void
}) {
  return (
    <div className="group flex items-center gap-0.5">
      <Button
        variant="ghost"
        size="sm"
        className={[
          'h-8 min-w-0 flex-1 justify-start gap-2 rounded-lg px-2.5 text-sm font-normal',
          props.active
            ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground hover:bg-sidebar-accent'
            : 'text-foreground/80 hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground'
        ].join(' ')}
        onClick={props.onClick}
      >
        <Icon
          icon={props.icon}
          className={[
            'size-4 shrink-0',
            props.active ? 'text-primary opacity-100' : 'opacity-65'
          ].join(' ')}
        />
        <span className="truncate">{props.label}</span>
        {props.count !== undefined ? (
          <span
            className={[
              'ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-xs leading-none tabular-nums',
              props.active ? 'bg-primary/15 text-primary' : 'bg-muted/70 text-muted-foreground'
            ].join(' ')}
          >
            {props.count}
          </span>
        ) : null}
      </Button>
      {props.onRemove ? (
        <Button
          variant="ghost"
          size="icon-sm"
          title="删除相簿（照片不会被删除）"
          className="shrink-0 rounded-lg text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
          onClick={props.onRemove}
        >
          <Icon icon="lucide:x" className="size-3.5" />
        </Button>
      ) : null}
    </div>
  )
}

function Sidebar(props: SidebarProps) {
  const [draft, setDraft] = useState('')
  const countsByAlbum = new Map<string, number>(
    props.albumCounts.map(function (row) {
      return [row.albumID, row.count]
    })
  )

  function submitAlbum(): void {
    const name = draft.trim()
    if (!name) return
    props.onCreateAlbum(name)
    setDraft('')
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-sidebar text-sidebar-foreground">
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-sidebar-border/70 px-3">
        <span className="text-sm font-semibold tracking-tight">图库</span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          搜索
          <Kbd>{props.searchHint}</Kbd>
        </span>
      </div>

      <div className="mt-1 min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        <Section title="浏览">
          {VIEWS.filter(function (view) {
            return view.group === 'library'
          }).map(function (view) {
            return (
              <Row
                key={view.id}
                icon={view.icon}
                label={view.label}
                count={props.countByView[view.id] ?? 0}
                active={props.activeViewID === view.id && !props.activeAlbumID && !props.activeSmartAlbumID}
                onClick={function () {
                  props.onSelectView(view.id)
                }}
              />
            )
          })}
        </Section>

        <Section title="智能">
          {VIEWS.filter(function (view) {
            return view.group === 'smart'
          }).map(function (view) {
            return (
              <Row
                key={view.id}
                icon={view.icon}
                label={view.label}
                count={props.countByView[view.id] ?? 0}
                active={props.activeViewID === view.id && !props.activeAlbumID && !props.activeSmartAlbumID}
                onClick={function () {
                  props.onSelectView(view.id)
                }}
              />
            )
          })}
          {props.smartAlbums.map(function (album) {
            return (
              <Row
                key={album.id}
                icon="lucide:sparkles"
                label={album.name}
                active={props.activeSmartAlbumID === album.id}
                onClick={function () {
                  props.onSelectSmartAlbum(album.id)
                }}
                onRemove={function () {
                  props.onRemoveSmartAlbum(album.id)
                }}
              />
            )
          })}
          {props.smartAlbums.length === 0 ? (
            <p className="px-2.5 py-1 text-xs leading-relaxed text-muted-foreground/80">
              在筛选条里点「保存为智能相簿」即可存下当前筛选
            </p>
          ) : null}
        </Section>

        <Section title="相簿">
          {props.albums.map(function (album) {
            return (
              <Row
                key={album.id}
                icon="lucide:folder"
                label={album.name}
                count={countsByAlbum.get(album.id) ?? 0}
                active={props.activeAlbumID === album.id}
                onClick={function () {
                  props.onSelectAlbum(album.id)
                }}
                onRemove={function () {
                  props.onRemoveAlbum(album.id)
                }}
              />
            )
          })}
          <div className="mt-1.5 flex items-center gap-1">
            <Input
              value={draft}
              placeholder="新建相簿"
              className="h-8 rounded-lg bg-background/70 text-xs"
              onChange={function (event) {
                setDraft(event.target.value)
              }}
              onKeyDown={function (event) {
                if (event.key === 'Enter') submitAlbum()
              }}
            />
            <Button
              size="icon"
              variant="ghost"
              className="size-8 shrink-0 rounded-lg"
              onClick={submitAlbum}
              title="新建相簿"
            >
              <Icon icon="lucide:plus" className="size-4" />
            </Button>
          </div>
        </Section>

        <Section title="系统">
          {VIEWS.filter(function (view) {
            return view.group === 'system'
          }).map(function (view) {
            return (
              <Row
                key={view.id}
                icon={view.icon}
                label={view.label}
                count={props.countByView[view.id] ?? 0}
                active={props.activeViewID === view.id && !props.activeAlbumID && !props.activeSmartAlbumID}
                onClick={function () {
                  props.onSelectView(view.id)
                }}
              />
            )
          })}
        </Section>
      </div>
    </div>
  )
}

/** 侧栏用到的行类型（避免与 catalog 的 `GalleryRow` 混淆）。 */
type SidebarRow = GalleryRow

export { Sidebar }
export type { AlbumModel, SidebarProps, SidebarRow }
