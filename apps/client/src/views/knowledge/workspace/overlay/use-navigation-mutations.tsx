import { resolve } from '@tauri-apps/api/path'
import { exists } from '@tauri-apps/plugin-fs'
import { useCallback, useState } from 'react'
import { toast } from 'sonner'

import { Icon } from '@iconify/react/offline'

import type { MenuItem } from '@/components/contextmenu'
import { useKnowledgeStore } from '@/stores/knowledge'
import {
  insertMarkdownFile,
  insertMarkdownFolder,
  moveMarkdownPath,
  removeMarkdownPath,
  renameMarkdownPath
} from '@/views/knowledge/lib/fs.ts'
import { findNoteTargetDir } from '@/views/knowledge/lib/note-scope.ts'
import {
  findFileName,
  findParentDir,
  isPathInsideRoot,
  isSamePath,
  joinPath,
  normalizeSeparators
} from '@/views/knowledge/lib/path.ts'
import {
  createNoteInSource,
  makeUntitled,
  ensureRootDir,
  openPath
} from '@/views/knowledge/lib/session.ts'
import { t } from '@/views/knowledge/locale.ts'
import { ROOT_KEY } from '@/views/knowledge/workspace/overlay/use-navigation-tree.ts'

type CreateKind = 'file' | 'folder'

interface NewTarget {
  kind: CreateKind
  relativeDir: string
  name: string
}

interface RenameTarget {
  absolute: string
  name: string
  isDirectory: boolean
}

interface DeleteTarget {
  absolute: string
  isDirectory: boolean
  relativePath?: string
}

function findRelativeDirForCreate(treeKey: string, isDirectory: boolean): string {
  if (treeKey === ROOT_KEY) return ''
  if (isDirectory) return treeKey
  const parent = treeKey.replace(/[/\\][^/\\]+$/, '')
  return parent === treeKey ? '' : parent
}

async function findAbsoluteFromKey(root: string, treeKey: string): Promise<string> {
  if (treeKey === ROOT_KEY) return root
  const segments = normalizeSeparators(treeKey).split('/').filter(Boolean)
  return resolve(root, ...segments)
}

function resolveDirChild(root: string, relativeDir: string, name: string): string {
  const cleanRel = normalizeSeparators(relativeDir).replace(/^\/+|\/+$/g, '')
  return joinPath(cleanRel ? joinPath(root, cleanRel) : root, name)
}

interface NavigationMutationOptions {
  rootOverride?: string | null
  onDeleteAbsolute?: (absolute: string, isDirectory: boolean) => Promise<void>
  isSpaceRoot?: boolean
  isNoteScoped?: boolean
}

function useNavigationMutations(
  onOpenPath: (path: string) => void,
  options: NavigationMutationOptions = {}
) {
  const storeRoot = useKnowledgeStore(function (state) {
    return state.rootDir
  })
  const rootDir = options.rootOverride ?? storeRoot
  const toBumpTree = useKnowledgeStore(function (state) {
    return state.toBumpTree
  })

  const [pendingDelete, setPendingDelete] = useState<DeleteTarget | null>(null)
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null)
  const [newTarget, setNewTarget] = useState<NewTarget | null>(null)

  async function onCreateAtRoot() {
    await createNoteInSource()
  }

  const onCreateNoteAt = useCallback(async function (relativeDir: string) {
    await createNoteInSource({ relativeDir })
  }, [])

  const onCreateFolderAt = useCallback(
    async function (relativeDir: string) {
      try {
        const root = await ensureRootDir()
        for (let index = 1; index < 100; index += 1) {
          const name = index === 1 ? '新文件夹' : `新文件夹-${index}`
          const absolute = resolveDirChild(root, relativeDir, name)
          if (await exists(absolute)) continue
          await insertMarkdownFolder(root, relativeDir, name)
          toBumpTree()
          return
        }
      } catch (error) {
        console.error(error)
        toast.error(t('CREATE_FOLDER_FAILED'))
      }
    },
    [toBumpTree]
  )

  async function beginRenameByKey(treeKey: string, isDirectory: boolean) {
    if (treeKey === ROOT_KEY) return
    try {
      const root = await ensureRootDir()
      const absolute = await findAbsoluteFromKey(root, treeKey)
      setRenameTarget({ absolute, name: findFileName(absolute), isDirectory })
    } catch (error) {
      console.error(error)
      toast.error(t('RENAME'))
    }
  }

  async function requestDeleteByKey(treeKey: string, isDirectory: boolean) {
    if (treeKey === ROOT_KEY) return
    try {
      const root = await ensureRootDir()
      const absolute = await findAbsoluteFromKey(root, treeKey)
      setPendingDelete({ absolute, isDirectory, relativePath: treeKey })
    } catch (error) {
      console.error(error)
      toast.error(t('DELETE'))
    }
  }

  function syncMovedPaths(fromAbs: string, toAbs: string) {
    const state = useKnowledgeStore.getState()
    function relocate(path: string): string | null {
      if (isSamePath(path, fromAbs)) return toAbs
      if (!isPathInsideRoot(fromAbs, path)) return null
      const fromNorm = normalizeSeparators(fromAbs).replace(/\/+$/, '')
      const suffix = normalizeSeparators(path).slice(fromNorm.length)
      return `${normalizeSeparators(toAbs).replace(/\/+$/, '')}${suffix}`
    }
    const current = state.activePath
    const relocatedCurrent = current ? relocate(current) : null
    for (const tabPath of [...state.openTabPaths]) {
      const relocated = relocate(tabPath)
      if (relocated) state.toRetargetTab(tabPath, relocated)
    }
    if (relocatedCurrent) {
      if (state.isDirty) {
        state.toOpenDocument({
          path: relocatedCurrent,
          markdown: state.markdown,
          frontMatter: state.frontMatter,
          html: state.html
        })
        state.toMarkDirty(true)
      } else {
        void openPath(relocatedCurrent, { force: true, fromHistory: true })
      }
    }
  }

  async function movePathByKey(
    draggedKey: string,
    targetDirKey: string,
    clearAbsolutePathCache?: () => void
  ) {
    if (!rootDir || !draggedKey || draggedKey === ROOT_KEY) return
    const targetRel =
      targetDirKey === ROOT_KEY ? '' : normalizeSeparators(targetDirKey).replace(/\/+$/, '')
    if (!targetRel && draggedKey.indexOf('/') < 0) return
    if (targetRel === draggedKey) return
    if (targetRel.startsWith(`${draggedKey}/`)) return
    try {
      const root = await ensureRootDir()
      const fromAbs = await findAbsoluteFromKey(root, draggedKey)
      const targetAbs = targetRel ? await findAbsoluteFromKey(root, targetRel) : root
      const nextAbs = await moveMarkdownPath(fromAbs, targetAbs, root)
      if (isSamePath(nextAbs, fromAbs)) return
      syncMovedPaths(fromAbs, nextAbs)
      useKnowledgeStore.getState().toSetSelectedDir(targetRel || null)
      clearAbsolutePathCache?.()
      toBumpTree()
    } catch (error) {
      console.error('[knowledge] move failed', error)
      toast.error('移动失败')
    }
  }

  async function onConfirmCreate() {
    if (!newTarget) return
    const name = newTarget.name.trim()
    if (!name) return
    try {
      const root = await ensureRootDir()
      const targetDir = newTarget.relativeDir
      if (newTarget.kind === 'folder') {
        await insertMarkdownFolder(root, targetDir, name)
        toBumpTree()
      } else {
        const absolute = await insertMarkdownFile(root, targetDir, name)
        toBumpTree()
        onOpenPath(absolute)
      }
      setNewTarget(null)
    } catch (error) {
      console.error(error)
      toast.error(newTarget.kind === 'folder' ? t('CREATE_FOLDER_FAILED') : t('CREATE_FAILED'))
    }
  }

  async function onConfirmDelete(clearAbsolutePathCache: () => void) {
    if (!pendingDelete || !rootDir) return
    try {
      if (options.onDeleteAbsolute) {
        await options.onDeleteAbsolute(pendingDelete.absolute, pendingDelete.isDirectory)
      } else {
        await removeMarkdownPath(pendingDelete.absolute, rootDir, {
          recursive: pendingDelete.isDirectory
        })
      }
      const current = useKnowledgeStore.getState().activePath
      if (
        current &&
        (isSamePath(current, pendingDelete.absolute) ||
          isPathInsideRoot(pendingDelete.absolute, current))
      ) {
        makeUntitled()
      }
      setPendingDelete(null)
      clearAbsolutePathCache()
      toBumpTree()
    } catch (error) {
      console.error(error)
      toast.error(t('DELETE'))
    }
  }

  async function onConfirmRename(clearAbsolutePathCache: () => void) {
    if (!renameTarget || !rootDir) return
    const nextName = renameTarget.name.trim()
    if (!nextName) return
    try {
      const parent = findParentDir(renameTarget.absolute)
      const next = `${parent}/${nextName}`
      if (isSamePath(renameTarget.absolute, next)) {
        setRenameTarget(null)
        return
      }
      await renameMarkdownPath(renameTarget.absolute, next, rootDir)
      const state = useKnowledgeStore.getState()
      const current = state.activePath
      if (current) {
        if (isSamePath(current, renameTarget.absolute)) {
          if (state.isDirty) {
            state.toOpenDocument({
              path: next,
              markdown: state.markdown,
              frontMatter: state.frontMatter,
              html: state.html
            })
            state.toMarkDirty(true)
          } else {
            void openPath(next, { force: true })
          }
        } else if (isPathInsideRoot(renameTarget.absolute, current)) {
          const fromNorm = normalizeSeparators(renameTarget.absolute).replace(/\/+$/, '')
          const curNorm = normalizeSeparators(current)
          const suffix = curNorm.slice(fromNorm.length)
          const relocated = `${normalizeSeparators(next).replace(/\/+$/, '')}${suffix}`
          if (state.isDirty) {
            state.toOpenDocument({
              path: relocated,
              markdown: state.markdown,
              frontMatter: state.frontMatter,
              html: state.html
            })
            state.toMarkDirty(true)
          } else {
            void openPath(relocated, { force: true })
          }
        }
      }
      clearAbsolutePathCache()
      setRenameTarget(null)
      toBumpTree()
    } catch (error) {
      console.error(error)
      toast.error(t('RENAME'))
    }
  }

  const findTreeMenuItems = useCallback(
    function (trigger: Element): MenuItem[] {
      const treeKey = trigger.getAttribute('data-tree-key')
      if (!treeKey) return []
      const kind = trigger.getAttribute('data-tree-kind')
      const isDirectory = kind === 'directory' || treeKey === ROOT_KEY
      const isRoot = treeKey === ROOT_KEY
      const rawRelativeDir = findRelativeDirForCreate(treeKey, isDirectory)
      const relativeDir = options.rootOverride
        ? rawRelativeDir
        : options.isNoteScoped
          ? findNoteTargetDir(rawRelativeDir)
          : options.isSpaceRoot && isRoot
            ? findNoteTargetDir('')
            : rawRelativeDir

      const items: MenuItem[] = [
        {
          key: 'new-file',
          label: t('NEW_FILE'),
          icon: (
            <Icon
              icon="lucide:file-plus-2"
              className="size-3.5"
            />
          ),
          onSelect() {
            void createNoteInSource({ relativeDir })
          }
        },
        {
          key: 'new-folder',
          label: t('NEW_FOLDER'),
          icon: (
            <Icon
              icon="lucide:folder-plus"
              className="size-3.5"
            />
          ),
          onSelect() {
            void onCreateFolderAt(relativeDir)
          }
        }
      ]

      if (isRoot) return items

      items.push(
        {
          key: 'rename',
          label: t('RENAME'),
          icon: (
            <Icon
              icon="lucide:pencil"
              className="size-3.5"
            />
          ),
          onSelect() {
            void (async function () {
              try {
                const root = await ensureRootDir()
                const absolute = await findAbsoluteFromKey(root, treeKey)
                setRenameTarget({
                  absolute,
                  name: findFileName(absolute),
                  isDirectory
                })
              } catch (error) {
                console.error(error)
                toast.error(t('RENAME'))
              }
            })()
          }
        },
        {
          key: 'delete',
          label: t('DELETE'),
          danger: true,
          icon: (
            <Icon
              icon="lucide:trash-2"
              className="size-3.5"
            />
          ),
          onSelect() {
            void requestDeleteByKey(treeKey, isDirectory)
          }
        }
      )

      return items
    },
    [options.rootOverride, options.isNoteScoped, options.isSpaceRoot, onCreateFolderAt]
  )

  return {
    pendingDelete,
    setPendingDelete,
    renameTarget,
    setRenameTarget,
    newTarget,
    setNewTarget,
    onCreateAtRoot,
    onCreateNoteAt,
    onCreateFolderAt,
    beginRenameByKey,
    requestDeleteByKey,
    movePathByKey,
    onConfirmCreate,
    onConfirmDelete,
    onConfirmRename,
    findTreeMenuItems
  }
}

export { useNavigationMutations }
export type { DeleteTarget, NewTarget, RenameTarget }
