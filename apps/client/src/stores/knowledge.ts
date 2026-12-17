import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'

import { ensureTilePrefs } from '@/features/magnetic-tile/tile-prefs'
import type { KnowledgeDocRef } from '@/shared/ipc/specs/knowledge'
import type { OutlineItem } from '@/views/knowledge/lib/outline.ts'
import {
  hydratePreferencesFromStore,
  parsePreferences,
  persistPreferences,
  type KnowledgePreferences
} from '@/views/knowledge/lib/preferences.ts'
import type { DocStats } from '@/views/knowledge/lib/stats.ts'
import type { KnowledgeViewMode } from '@/views/knowledge/lib/types.ts'

interface KnowledgeSession {
  activePath: string | null
  /**
   * 侧栏文件树的根。优先恢复偏好里的 `workspaceRoot`（用户打开的文件夹）；
   * 切库时写入并落盘。打开/保存文件不得改写为「文件父目录」。
   */
  rootDir: string | null
  markdown: string
  frontMatter: string | null
  html: string
  isDirty: boolean
  isLoading: boolean
  /** 正在写盘（标题栏/状态栏只短暂提示） */
  isSaving: boolean
  /** 最近一次成功保存时间戳（用于短暂展示“已保存”） */
  lastSavedAt: number | null
  /** 请求聚焦文档标题（新建笔记 / 重命名命令） */
  titleEditRequest: number
  hasOpened: boolean
  /**
   * 首屏会话是否已完成 hydrate + 尝试恢复上次文件。
   * 未就绪时主栏应显示骨架，避免 EmptyState / 空白编辑器闪一下。
   */
  isSessionReady: boolean
  stats: DocStats
  outline: OutlineItem[]
  findQuery: string
  findReplace: string
  fileQuery: string
  /** 会话内最近选中的目录（相对空间根）；新建笔记优先落在这里（仅限 raw/sources 内） */
  selectedDir: string | null
  isFindOpen: boolean
  externalChanged: boolean
  isLargeFile: boolean
  /** 当前文档在知识库里的行引用（保存时用 hash 判冲突）；普通文件为 null */
  activeDoc: KnowledgeDocRef | null
  /** 保存时发现库内已被别处改过：等用户选「保留我的 / 重载」 */
  saveConflict: boolean
  treeRevision: number
  /** 最近关闭的标签（Mod+Shift+T 重开） */
  closedTabPaths: string[]
  /** 导航历史：后退栈 / 前进栈 */
  historyBack: string[]
  historyForward: string[]
}

interface KnowledgeStore extends KnowledgeSession, KnowledgePreferences {
  /**
   * 编辑代数：每次「内容入口」被调用就 +1，单调递增。
   *
   * 保存流程用它判断「写盘期间用户是否又改了」：以前是对比重新序列化出来的
   * Markdown，等于每轮保存都把全文 turndown 一遍（大文档几百毫秒），而且派生状态
   * 一旦改成节流落地就会读到过期快照。代数比较是 O(1) 且精确的。
   */
  editRevision: number
  hydratePreferences: () => void
  /** 从 tiles.json 灌入（启动后） */
  hydrateFromStore: () => Promise<void>
  toPatchPreferences: (patch: Partial<KnowledgePreferences>) => void
  toOpenTab: (path: string) => void
  toCloseTab: (path: string) => void
  toRetargetTab: (from: string, to: string) => void
  toReopenClosedTab: () => string | null
  toPushHistory: (path: string) => void
  toStepHistory: (direction: 'back' | 'forward') => string | null
  toOpenDocument(params: {
    path: string | null
    markdown: string
    frontMatter: string | null
    html: string
    isLargeFile?: boolean
  }): void
  /** 先切 activePath / 侧栏高亮，编辑器内容稍后灌入 */
  toBeginOpen: (path: string) => void
  /** 打开失败：撤掉 beginOpen 留下的空壳，回到未打开态 */
  toRevertFailedOpen: () => void
  toMarkSessionReady: () => void
  toSetLoading: (isLoading: boolean) => void
  toSetSaving: (isSaving: boolean) => void
  toRequestTitleEdit: () => void
  toRememberSpacePath: (spaceID: string | null, path: string) => void
  toNewDocument: () => void
  toUpdateMarkdown: (markdown: string) => void
  toUpdateHtml: (html: string) => void
  /**
   * 一次编辑只 emit 一次：html / markdown / outline 同批落地（统计另走节流）。
   * 原来逐个动作写 4~5 次，每个订阅方（标题、大纲、底栏）都要重渲染 4~5 轮。
   */
  toCommitEdit: (params: {
    html: string
    markdown: string
    outline: OutlineItem[]
  }) => void
  toUpdateFrontMatter: (frontMatter: string | null) => void
  toMarkSaved: (path: string) => void
  /** 保存成功且内容仍是最新：一次写入 markdown + 清 dirty，避免先 dirty 再清除的闪烁 */
  toCommitSaved: (params: { path: string; markdown: string }) => void
  toMarkDirty: (isDirty?: boolean) => void
  /** 记一次用户输入（O(1)）：置脏并推进编辑代数，派生状态落地不再推进 */
  toTouchEdit: () => void
  toUpdateOutline: (outline: OutlineItem[]) => void
  toUpdateStats: (stats: DocStats) => void
  toSetViewMode: (mode: KnowledgeViewMode) => void
  /**
   * 切工作区根。
   * `persist: true`（打开文件夹 / 切库）会写入 `workspaceRoot`，刷新后可恢复。
   */
  toSetRootDir: (rootDir: string | null, options?: { persist?: boolean }) => void
  toToggleSidebar: () => void
  toToggleOutline: () => void
  toSetFindOpen: (isOpen: boolean) => void
  toSetFindQuery: (query: string) => void
  toSetFindReplace: (value: string) => void
  toSetFileQuery: (query: string) => void
  toSetSelectedDir: (dir: string | null) => void
  toSetExternalChanged: (isChanged: boolean) => void
  toSetActiveDoc: (doc: KnowledgeDocRef | null) => void
  toSetSaveConflict: (isConflict: boolean) => void
  toBumpTree: () => void
  toPushRecent: (path: string) => void
}

const EMPTY_STATS: DocStats = { chars: 0, words: 0, lines: 0 }

function samePath(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false
  return (
    left.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() ===
    right.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  )
}

const useKnowledgeStore = create<KnowledgeStore>()(
  devtools(
    immer(function (setters, finders) {
      const initial = parsePreferences()

      function writePrefs(state: KnowledgeStore): void {
        // state 是 immer 草稿代理；recentPaths 若按引用传入异步落盘，
        // 等 patchPref await 后草稿已被 revoke，parse 时 Array.isArray 会抛
        // 「Cannot perform 'IsArray' on a proxy that has been revoked」。
        // 这里先展开成普通数组，切断对草稿代理的引用。
        persistPreferences({
          isSidebarOpen: state.isSidebarOpen,
          isOutlineOpen: state.isOutlineOpen,
          // 布局版本写死：老库读入时靠它决定是否重置右栏默认值
          knowledgeLayoutVersion: 2,
          viewMode: state.viewMode,
          fontSize: state.fontSize,
          contentMaxWidth: state.contentMaxWidth,
          autosaveMs: state.autosaveMs,
          isTypographyEnabled: state.isTypographyEnabled,
          isFocusMode: state.isFocusMode,
          isTypewriter: state.isTypewriter,
          recentPaths: [...state.recentPaths],
          workspaceRoot: state.workspaceRoot,
          showAllFolders: state.showAllFolders,
          sidebarMode: state.sidebarMode,
          showFormatToolbar: state.showFormatToolbar,
          formatToolbarVersion: 1,
          lastPathBySpace: { ...state.lastPathBySpace },
          openTabPaths: [...state.openTabPaths],
          activeTabPath: state.activeTabPath
        })
      }

      return {
        activePath: null,
        rootDir: initial.workspaceRoot,
        markdown: '',
        frontMatter: null,
        html: '',
        isDirty: false,
        isLoading: false,
        isSaving: false,
        lastSavedAt: null,
        titleEditRequest: 0,
        hasOpened: false,
        isSessionReady: false,
        stats: EMPTY_STATS,
        outline: [],
        findQuery: '',
        findReplace: '',
        fileQuery: '',
        selectedDir: null,
        isFindOpen: false,
        externalChanged: false,
        isLargeFile: false,
        activeDoc: null,
        saveConflict: false,
        treeRevision: 0,
        editRevision: 0,
        closedTabPaths: [],
        historyBack: [],
        historyForward: [],
        ...initial,

        hydratePreferences() {
          const prefs = parsePreferences()
          setters(
            function (state) {
              Object.assign(state, prefs)
              state.rootDir = prefs.workspaceRoot
            },
            false,
            'hydratePreferences'
          )
        },

        async hydrateFromStore() {
          await ensureTilePrefs()
          const prefs = hydratePreferencesFromStore()
          setters(
            function (state) {
              Object.assign(state, prefs)
              state.rootDir = prefs.workspaceRoot
            },
            false,
            'hydrateFromStore'
          )
        },

        toPatchPreferences(patch) {
          setters(
            function (state) {
              Object.assign(state, patch)
              writePrefs(state)
            },
            false,
            'toPatchPreferences'
          )
        },

        toOpenTab(path) {
          setters(
            function (state) {
              const exists = state.openTabPaths.some(function (item) {
                return samePath(item, path)
              })
              if (!exists) state.openTabPaths = [...state.openTabPaths, path].slice(-20)
              state.activeTabPath = path
              writePrefs(state)
            },
            false,
            'toOpenTab'
          )
        },

        toCloseTab(path) {
          setters(
            function (state) {
              state.openTabPaths = state.openTabPaths.filter(function (item) {
                return !samePath(item, path)
              })
              state.closedTabPaths = [path, ...state.closedTabPaths.filter(function (item) {
                return !samePath(item, path)
              })].slice(0, 20)
              if (state.activeTabPath && samePath(state.activeTabPath, path)) {
                state.activeTabPath = null
              }
              writePrefs(state)
            },
            false,
            'toCloseTab'
          )
        },

        toRetargetTab(from, to) {
          setters(
            function (state) {
              state.openTabPaths = state.openTabPaths.map(function (item) {
                return samePath(item, from) ? to : item
              })
              if (state.activeTabPath && samePath(state.activeTabPath, from)) {
                state.activeTabPath = to
              }
              if (state.activePath && samePath(state.activePath, from)) {
                state.activePath = to
              }
              writePrefs(state)
            },
            false,
            'toRetargetTab'
          )
        },

        toReopenClosedTab(): string | null {
          const state = finders()
          const target: string | null = state.closedTabPaths[0] ?? null
          if (!target) return null
          setters(
            function (draft) {
              draft.closedTabPaths = draft.closedTabPaths.slice(1)
            },
            false,
            'toReopenClosedTab'
          )
          return target
        },

        toPushHistory(path) {
          setters(
            function (state) {
              if (!path || samePath(path, state.activePath)) return
              const last = state.historyBack[state.historyBack.length - 1]
              if (!last || !samePath(last, path)) {
                state.historyBack = [...state.historyBack, path].slice(-50)
              }
              state.historyForward = []
            },
            false,
            'toPushHistory'
          )
        },

        toStepHistory(direction: 'back' | 'forward'): string | null {
          const state = finders()
          const current = state.activePath
          if (direction === 'back') {
            const target: string | null = state.historyBack[state.historyBack.length - 1] ?? null
            if (!target) return null
            const back = state.historyBack.slice(0, -1)
            const forward: string[] = current
              ? [current, ...state.historyForward].slice(0, 50)
              : [...state.historyForward]
            setters(
              function (draft) {
                draft.historyBack = back
                draft.historyForward = forward
              },
              false,
              'toStepHistoryBack'
            )
            return target
          }
          const target: string | null = state.historyForward[0] ?? null
          if (!target) return null
          const forward = state.historyForward.slice(1)
          const back: string[] = current
            ? [...state.historyBack, current].slice(-50)
            : [...state.historyBack]
          setters(
            function (draft) {
              draft.historyBack = back
              draft.historyForward = forward
            },
            false,
            'toStepHistoryForward'
          )
          return target
        },

        toOpenDocument(params) {
          setters(
            function (state) {
              state.activePath = params.path
              state.markdown = params.markdown
              state.frontMatter = params.frontMatter
              state.html = params.html
              state.isDirty = false
              state.hasOpened = true
              state.isLoading = false
              state.isSaving = false
              state.externalChanged = false
              state.activeDoc = null
              state.saveConflict = false
              state.isLargeFile = params.isLargeFile ?? false
              if (params.isLargeFile) {
                state.viewMode = 'source'
              }
            },
            false,
            'toOpenDocument'
          )
        },

        toBeginOpen(path) {
          setters(
            function (state) {
              state.activePath = path
              state.hasOpened = true
              state.isLoading = true
              state.isDirty = false
              state.externalChanged = false
            },
            false,
            'toBeginOpen'
          )
        },

        toRevertFailedOpen() {
          setters(
            function (state) {
              state.activePath = null
              state.activeTabPath = null
              state.markdown = ''
              state.frontMatter = null
              state.html = ''
              state.isDirty = false
              state.isLoading = false
              state.isSaving = false
              state.hasOpened = false
              state.externalChanged = false
              state.activeDoc = null
              state.saveConflict = false
              state.isLargeFile = false
              state.outline = []
              state.stats = EMPTY_STATS
            },
            false,
            'toRevertFailedOpen'
          )
        },

        toMarkSessionReady() {
          setters(
            function (state) {
              state.isSessionReady = true
            },
            false,
            'toMarkSessionReady'
          )
        },

        toSetLoading(isLoading) {
          setters(
            function (state) {
              state.isLoading = isLoading
            },
            false,
            'toSetLoading'
          )
        },

        toSetSaving(isSaving) {
          setters(
            function (state) {
              state.isSaving = isSaving
            },
            false,
            'toSetSaving'
          )
        },

        toRequestTitleEdit() {
          setters(
            function (state) {
              state.titleEditRequest += 1
            },
            false,
            'toRequestTitleEdit'
          )
        },

        toRememberSpacePath(spaceID, path) {
          if (!spaceID) return
          setters(
            function (state) {
              if (state.lastPathBySpace[spaceID] === path) return
              state.lastPathBySpace = { ...state.lastPathBySpace, [spaceID]: path }
              writePrefs(state)
            },
            false,
            'toRememberSpacePath'
          )
        },

        toNewDocument() {
          setters(
            function (state) {
              state.activePath = null
              state.markdown = ''
              state.frontMatter = null
              state.html = '<p></p>'
              state.isDirty = false
              state.isSaving = false
              state.hasOpened = true
              state.isSessionReady = true
              state.externalChanged = false
              state.activeDoc = null
              state.saveConflict = false
              state.isLargeFile = false
              state.outline = []
              state.stats = EMPTY_STATS
            },
            false,
            'toNewDocument'
          )
        },

        toUpdateMarkdown(markdown) {
          setters(
            function (state) {
              state.markdown = markdown
              state.isDirty = true
              state.editRevision += 1
            },
            false,
            'toUpdateMarkdown'
          )
        },

        toUpdateHtml(html) {
          setters(
            function (state) {
              // 派生值：脏标记由 `toUpdateMarkdown` / `toTouchEdit` 负责。
              // 这里再置脏会让「保存后迟到的源码派生」把 isDirty 又拉回 true。
              state.html = html
            },
            false,
            'toUpdateHtml'
          )
        },

        toCommitEdit(params) {
          setters(
            function (state) {
              state.html = params.html
              state.markdown = params.markdown
              state.outline = params.outline
              // 不碰 isDirty：它是「用户输入」的标记（`toTouchEdit` 负责），
              // 派生状态迟到落地时再把脏拉回 true 会导致保存后还显示未保存。
            },
            false,
            'toCommitEdit'
          )
        },

        toUpdateFrontMatter(frontMatter) {
          setters(
            function (state) {
              state.frontMatter = frontMatter
            },
            false,
            'toUpdateFrontMatter'
          )
        },

        toMarkSaved(path) {
          setters(
            function (state) {
              state.activePath = path
              state.isDirty = false
              state.externalChanged = false
            },
            false,
            'toMarkSaved'
          )
        },

        toCommitSaved(params) {
          setters(
            function (state) {
              state.activePath = params.path
              state.markdown = params.markdown
              state.isDirty = false
              state.externalChanged = false
              state.saveConflict = false
              state.isSaving = false
              state.lastSavedAt = Date.now()
            },
            false,
            'toCommitSaved'
          )
        },

        toMarkDirty(isDirty = true) {
          setters(
            function (state) {
              state.isDirty = isDirty
            },
            false,
            'toMarkDirty'
          )
        },

        toTouchEdit() {
          setters(
            function (state) {
              state.isDirty = true
              state.editRevision += 1
            },
            false,
            'toTouchEdit'
          )
        },

        toUpdateOutline(outline) {
          setters(
            function (state) {
              state.outline = outline
            },
            false,
            'toUpdateOutline'
          )
        },

        toUpdateStats(stats) {
          setters(
            function (state) {
              state.stats = stats
            },
            false,
            'toUpdateStats'
          )
        },

        toSetViewMode(mode) {
          setters(
            function (state) {
              state.viewMode = mode
              writePrefs(state)
            },
            false,
            'toSetViewMode'
          )
        },

        toSetRootDir(rootDir, options) {
          setters(
            function (state) {
              state.rootDir = rootDir
              if (options?.persist) {
                state.workspaceRoot = rootDir
                writePrefs(state)
              }
            },
            false,
            'toSetRootDir'
          )
        },

        toToggleSidebar() {
          setters(
            function (state) {
              state.isSidebarOpen = !state.isSidebarOpen
              writePrefs(state)
            },
            false,
            'toToggleSidebar'
          )
        },

        toToggleOutline() {
          setters(
            function (state) {
              state.isOutlineOpen = !state.isOutlineOpen
              writePrefs(state)
            },
            false,
            'toToggleOutline'
          )
        },

        toSetFindOpen(isOpen) {
          setters(
            function (state) {
              state.isFindOpen = isOpen
            },
            false,
            'toSetFindOpen'
          )
        },

        toSetFindQuery(query) {
          setters(
            function (state) {
              state.findQuery = query
            },
            false,
            'toSetFindQuery'
          )
        },

        toSetFindReplace(value) {
          setters(
            function (state) {
              state.findReplace = value
            },
            false,
            'toSetFindReplace'
          )
        },

        toSetFileQuery(query) {
          setters(
            function (state) {
              state.fileQuery = query
            },
            false,
            'toSetFileQuery'
          )
        },

        toSetSelectedDir(dir) {
          setters(
            function (state) {
              state.selectedDir = dir
            },
            false,
            'toSetSelectedDir'
          )
        },

        toSetExternalChanged(isChanged) {
          setters(
            function (state) {
              state.externalChanged = isChanged
            },
            false,
            'toSetExternalChanged'
          )
        },

        toSetActiveDoc(doc) {
          setters(
            function (state) {
              state.activeDoc = doc
            },
            false,
            'toSetActiveDoc'
          )
        },

        toSetSaveConflict(isConflict) {
          setters(
            function (state) {
              state.saveConflict = isConflict
            },
            false,
            'toSetSaveConflict'
          )
        },

        toBumpTree() {
          setters(
            function (state) {
              state.treeRevision += 1
            },
            false,
            'toBumpTree'
          )
        },

        toPushRecent(path) {
          setters(
            function (state) {
              if (state.recentPaths[0] === path) return
              state.recentPaths = [
                path,
                ...state.recentPaths.filter(function (item) {
                  return item !== path
                })
              ].slice(0, 20)
              writePrefs(state)
            },
            false,
            'toPushRecent'
          )
        }
      }
    }),
    { name: 'markdown-store' }
  )
)

export type { KnowledgeViewMode, KnowledgeStore, KnowledgeSession }
export { useKnowledgeStore }
