import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'

import { openFolderAsWorkspace } from '@/views/knowledge/lib/session.ts'
import { t } from '@/views/knowledge/locale.ts'
import { useSurfaceStore } from '@/views/knowledge/surface/store.ts'

function NavigationEmpty() {
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 px-4 text-center">
      <Icon
        icon="lucide:notebook"
        className="text-muted-foreground/70 size-6"
      />
      <p className="text-muted-foreground text-xs">还没有空间或工作区</p>
      <div className="flex flex-col gap-1">
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          onClick={function () {
            useSurfaceStore.getState().toSetNewSpaceOpen(true)
          }}>
          <Icon
            icon="lucide:plus"
            className="size-3.5"
          />
          {t('SPACE_NEW')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={function () {
            void openFolderAsWorkspace()
          }}>
          <Icon
            icon="lucide:folder-open"
            className="size-3.5"
          />
          {t('OPEN_FOLDER')}
        </Button>
      </div>
    </div>
  )
}

export { NavigationEmpty }
