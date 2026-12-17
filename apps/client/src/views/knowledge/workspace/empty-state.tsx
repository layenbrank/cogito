import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'

import { useKnowledgeStore } from '@/stores/knowledge'
import { useSpacesStore } from '@/stores/spaces'
import { findFileName } from '@/views/knowledge/lib/path.ts'
import { t } from '@/views/knowledge/locale.ts'
import { useSurfaceStore } from '@/views/knowledge/surface/store.ts'

interface EmptyStateProps {
  onOpenFile: () => void
  onOpenFolder: () => void
  onNew: () => void
  onOpenRecent: (path: string) => void
}

function EmptyState(props: EmptyStateProps) {
  const recentPaths = useKnowledgeStore(function (state) {
    return state.recentPaths
  })
  const spaces = useSpacesStore(function (state) {
    return state.spaces
  })
  const toSetNewSpaceOpen = useSurfaceStore(function (state) {
    return state.toSetNewSpaceOpen
  })
  const isEmptyWorkspace = spaces.length === 0

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-5 bg-[radial-gradient(120%_70%_at_50%_-12%,color-mix(in_oklab,var(--muted)_55%,transparent),transparent_58%),var(--background)] px-8 text-center">
      <div className="bg-primary/10 text-primary flex size-14 items-center justify-center rounded-xl">
        <Icon
          icon={isEmptyWorkspace ? 'lucide:library' : 'lucide:notebook-pen'}
          className="size-7"
        />
      </div>
      {isEmptyWorkspace ? (
        <>
          <div className="max-w-md space-y-1.5">
            <h2 className="text-foreground text-xl font-semibold tracking-tight">
              创建第一个空间
            </h2>
            <p className="text-muted-foreground text-sm leading-relaxed">
              空间把笔记和资料收在一起；也可以先导入示例空间看看效果。
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              onClick={function () {
                toSetNewSpaceOpen(true)
              }}>
              <Icon
                icon="lucide:plus"
                className="size-4"
              />
              {t('SPACE_NEW')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={function () {
                void useSpacesStore.getState().importExample()
              }}>
              <Icon
                icon="lucide:package-open"
                className="size-4"
              />
              {t('SPACE_IMPORT_SAMPLE')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={props.onOpenFolder}>
              <Icon
                icon="lucide:folder-open"
                className="size-4"
              />
              {t('OPEN_FOLDER')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="max-w-md space-y-1.5">
            <h2 className="text-foreground text-xl font-semibold tracking-tight">
              开始写笔记
            </h2>
            <p className="text-muted-foreground text-sm leading-relaxed">
              新建一篇笔记直接开写；也可以打开已有文件或文件夹。
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              onClick={props.onNew}>
              <Icon
                icon="lucide:file-plus-2"
                className="size-4"
              />
              {t('NEW')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={props.onOpenFile}>
              <Icon
                icon="lucide:file-text"
                className="size-4"
              />
              {t('OPEN_FILE')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={props.onOpenFolder}>
              <Icon
                icon="lucide:folder-open"
                className="size-4"
              />
              {t('OPEN_FOLDER')}
            </Button>
          </div>
        </>
      )}
      {recentPaths.length > 0 ? (
        <div className="w-full max-w-md space-y-2 text-left">
          <div className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
            <Icon
              icon="lucide:history"
              className="size-3.5"
            />
            {t('RECENT')}
          </div>
          <ul className="divide-border/70 divide-y overflow-hidden rounded-xl border border-border/70 bg-card">
            {recentPaths.slice(0, 8).map(function (path) {
              const parent = path.split(/[/\\]/).slice(-2, -1)[0] ?? ''
              return (
                <li key={path}>
                  <button
                    type="button"
                    className="hover:bg-muted/40 focus-visible:bg-muted/40 flex w-full flex-col px-3 py-2 text-left outline-none transition-colors"
                    title={path}
                    onClick={function () {
                      props.onOpenRecent(path)
                    }}>
                    <span className="text-foreground w-full truncate text-sm">
                      {findFileName(path).replace(/\.md$/i, '')}
                    </span>
                    <span className="text-muted-foreground w-full truncate text-xs">
                      {parent ? `${parent} / ` : ''}
                      {findFileName(path)}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

export { EmptyState }
