/**
 * 侧栏顶部：当前空间 + 切换菜单。
 *
 * 首屏只保留空间选择；笔记列表 / 文件树切换收进菜单，避免管理型双 toggle 抢注意力。
 */
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { cn } from 'cn'

import { useSpacesStore } from '@/stores/spaces'
import { useKnowledgeStore } from '@/stores/knowledge'
import { findFileName, isSamePath } from '@/views/knowledge/lib/path.ts'
import { t } from '@/views/knowledge/locale.ts'
import { NewSpaceDialog } from '@/views/knowledge/surface/new-space-dialog.tsx'
import { useSurfaceStore } from '@/views/knowledge/surface/store.ts'

type SidebarMode = 'docs' | 'files'

interface SpaceSwitcherProps {
  mode: SidebarMode
  onModeChange: (mode: SidebarMode) => void
}

function SpaceSwitcher(props: SpaceSwitcherProps) {
  const spaces = useSpacesStore(function (state) {
    return state.spaces
  })
  const activeSpaceID = useSpacesStore(function (state) {
    return state.activeSpaceID
  })
  const selectSpace = useSpacesStore(function (state) {
    return state.selectSpace
  })
  const isNewSpaceOpen = useSurfaceStore(function (state) {
    return state.isNewSpaceOpen
  })
  const toSetNewSpaceOpen = useSurfaceStore(function (state) {
    return state.toSetNewSpaceOpen
  })
  const toSetTab = useSurfaceStore(function (state) {
    return state.toSetTab
  })
  const activeSpace = spaces.find(function (space) {
    return space.id === activeSpaceID
  })
  const rootDir = useKnowledgeStore(function (state) {
    return state.rootDir
  })
  const isExternalFolder = Boolean(
    rootDir && activeSpace?.rootPath && !isSamePath(rootDir, activeSpace.rootPath)
  )
  const workspaceLabel = isExternalFolder
    ? findFileName(rootDir!) || t('WORKSPACE')
    : (activeSpace?.name ?? t('SPACE'))

  return (
    <div className="flex h-12 shrink-0 items-center gap-1 px-2">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              className="hover:bg-muted/60 h-9 min-w-0 flex-1 justify-start gap-1.5 px-2 font-semibold"
            />
          }>
          <Icon
            icon={isExternalFolder ? 'lucide:folder-open' : 'lucide:folders'}
            className="text-muted-foreground size-4 shrink-0"
          />
          <span className="min-w-0 flex-1 truncate text-left text-[13px]">
            {workspaceLabel}
          </span>
          <Icon
            icon="lucide:chevron-down"
            className="text-muted-foreground size-3.5 shrink-0"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="min-w-56">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('SPACE_SWITCH')}</DropdownMenuLabel>
            {isExternalFolder ? (
              <DropdownMenuItem
                onClick={function () {
                  if (activeSpaceID) void selectSpace(activeSpaceID)
                }}>
                <Icon
                  icon="lucide:arrow-left"
                  className="size-3.5"
                />
                回到空间「{activeSpace?.name}」
              </DropdownMenuItem>
            ) : null}
            {spaces.length === 0 ? (
              <DropdownMenuItem disabled>{t('SPACE_EMPTY')}</DropdownMenuItem>
            ) : (
              spaces.map(function (space) {
                return (
                  <DropdownMenuItem
                    key={space.id}
                    onClick={function () {
                      void selectSpace(space.id)
                    }}>
                    <Icon
                      icon={space.id === activeSpaceID ? 'lucide:check' : 'lucide:folder'}
                      className={cn(
                        'size-3.5',
                        space.id === activeSpaceID ? 'text-primary' : 'text-muted-foreground'
                      )}
                    />
                    <span className="min-w-0 truncate">{space.name}</span>
                  </DropdownMenuItem>
                )
              })
            )}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={function () {
              toSetNewSpaceOpen(true)
            }}>
            <Icon
              icon="lucide:plus"
              className="size-3.5"
            />
            {t('SPACE_NEW')}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={function () {
              void useSpacesStore.getState().importExample()
            }}>
            <Icon
              icon="lucide:package-open"
              className="size-3.5"
            />
            {t('SPACE_IMPORT_SAMPLE')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={function () {
              props.onModeChange(props.mode === 'files' ? 'docs' : 'files')
            }}>
            <Icon
              icon={props.mode === 'files' ? 'lucide:files' : 'lucide:folder-tree'}
              className="size-3.5"
            />
            {props.mode === 'files' ? '笔记列表' : '文件树'}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={function () {
              toSetTab('settings')
            }}>
            <Icon
              icon="lucide:settings-2"
              className="size-3.5"
            />
            {t('SPACE_SETTINGS')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="text-muted-foreground hover:text-foreground size-8 shrink-0 rounded-md"
        aria-label={props.mode === 'files' ? '切换到笔记列表' : '切换到文件树'}
        title={props.mode === 'files' ? '切换到笔记列表' : '切换到文件树'}
        onClick={function () {
          props.onModeChange(props.mode === 'files' ? 'docs' : 'files')
        }}>
        <Icon
          icon={props.mode === 'files' ? 'lucide:list' : 'lucide:folder-tree'}
          className="size-4"
        />
      </Button>

      <NewSpaceDialog
        open={isNewSpaceOpen}
        onOpenChange={toSetNewSpaceOpen}
      />
    </div>
  )
}

export { SpaceSwitcher }
export type { SidebarMode }
