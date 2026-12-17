/**
 * Markdown 工作区 · 左侧文件导航：搜索/新建工具条 + 文件树 + 右键新建/重命名/删除。
 */
import { useSpacesStore } from '@/stores/spaces'
import { useKnowledgeStore } from '@/stores/knowledge'
import { findFileName, isSamePath } from '@/views/knowledge/lib/path.ts'
import { t } from '@/views/knowledge/locale.ts'
import { DeleteConfirmDialog } from '@/views/knowledge/workspace/overlay/navigation-dialogs.tsx'
import { NavigationEmpty } from '@/views/knowledge/workspace/overlay/navigation-empty.tsx'
import { NavigationPanel } from '@/views/knowledge/workspace/overlay/navigation-panel.tsx'
import { useNavigationMutations } from '@/views/knowledge/workspace/overlay/use-navigation-mutations.tsx'
import { useNavigationTree } from '@/views/knowledge/workspace/overlay/use-navigation-tree.ts'

interface NavigationProps {
  onOpenPath: (path: string) => void
  /** 覆盖工作区根（来源主视图固定到 raw/sources，不改全局 rootDir） */
  rootOverride?: string | null
  /** 自定义删除（来源级联清理）；不传则走普通删文件 */
  onDeleteAbsolute?: (absolute: string, isDirectory: boolean) => Promise<void>
  /** 嵌在左栏时去掉外框，避免双边框与高度塌陷 */
  embedded?: boolean
}

function Navigation(props: NavigationProps) {
  const storeRoot = useKnowledgeStore(function (state) {
    return state.rootDir
  })
  const rootDir = props.rootOverride ?? storeRoot
  const activePath = useKnowledgeStore(function (state) {
    return state.activePath
  })
  const treeRevision = useKnowledgeStore(function (state) {
    return state.treeRevision
  })
  const fileQuery = useKnowledgeStore(function (state) {
    return state.fileQuery
  })
  const spaces = useSpacesStore(function (state) {
    return state.spaces
  })
  const activeSpaceID = useSpacesStore(function (state) {
    return state.activeSpaceID
  })
  const showAllFolders = useKnowledgeStore(function (state) {
    return state.showAllFolders
  })

  const activeSpace = spaces.find(function (space) {
    return space.id === activeSpaceID
  })
  const isActiveSpaceRoot = Boolean(
    rootDir && activeSpace && isSamePath(rootDir, activeSpace.rootPath)
  )
  const rootTitle =
    rootDir && activeSpace && isSamePath(rootDir, activeSpace.rootPath)
      ? activeSpace.name
      : rootDir
        ? findFileName(rootDir) || t('WORKSPACE')
        : t('WORKSPACE')

  const tree = useNavigationTree({
    rootDir,
    activePath,
    treeRevision,
    rootTitle,
    fileQuery,
    // 来源工具页把根直接设在 raw/sources；用户打开的外部文件夹也不做 source 过滤
    showAllFolders:
      showAllFolders ||
      !isActiveSpaceRoot ||
      Boolean(props.rootOverride),
    onOpenPath: props.onOpenPath
  })
  const mutations = useNavigationMutations(props.onOpenPath, {
    rootOverride: props.rootOverride,
    onDeleteAbsolute: props.onDeleteAbsolute,
    isSpaceRoot: Boolean(activeSpace && isActiveSpaceRoot && !props.rootOverride),
    isNoteScoped: Boolean(activeSpace && isActiveSpaceRoot && !props.rootOverride && !showAllFolders)
  })

  if (!rootDir) {
    return <NavigationEmpty />
  }

  return (
    <>
      <NavigationPanel
        tree={tree}
        mutations={mutations}
        embedded={props.embedded}
      />

      <DeleteConfirmDialog
        target={mutations.pendingDelete}
        onCancel={function () {
          mutations.setPendingDelete(null)
        }}
        onConfirm={function () {
          void mutations.onConfirmDelete(tree.clearAbsolutePathCache)
        }}
      />

    </>
  )
}

export default Navigation
