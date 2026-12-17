import {
  findKnowledgeTilePrefs,
  persistKnowledgeTilePrefs
} from '@/features/magnetic-tile/tile-prefs'
import type { KnowledgeViewMode } from '@/views/knowledge/lib/types.ts'

interface KnowledgePreferences {
  isSidebarOpen: boolean
  isOutlineOpen: boolean
  knowledgeLayoutVersion: number
  viewMode: KnowledgeViewMode
  fontSize: number
  contentMaxWidth: number
  autosaveMs: number
  isTypographyEnabled: boolean
  isFocusMode: boolean
  isTypewriter: boolean
  recentPaths: string[]
  workspaceRoot: string | null
  showAllFolders: boolean
  sidebarMode: 'files' | 'docs'
  showFormatToolbar: boolean
  formatToolbarVersion: number
  lastPathBySpace: Record<string, string>
  openTabPaths: string[]
  activeTabPath: string | null
}

/** isSidebarOpen = 左栏；isOutlineOpen = 右栏（大纲|AI 共用） */
const PREFERENCES: KnowledgePreferences = {
  isSidebarOpen: true,
  isOutlineOpen: false,
  knowledgeLayoutVersion: 2,
  viewMode: 'live',
  fontSize: 16,
  contentMaxWidth: 760,
  autosaveMs: 3000,
  isTypographyEnabled: true,
  isFocusMode: false,
  isTypewriter: false,
  recentPaths: [],
  workspaceRoot: null,
  showAllFolders: false,
  sidebarMode: 'files',
  showFormatToolbar: true,
  formatToolbarVersion: 1,
  lastPathBySpace: {},
  openTabPaths: [],
  activeTabPath: null
}

/** 同步读：依赖 ensurePersist 后的 tiles cache */
function parsePreferences(): KnowledgePreferences {
  try {
    return findKnowledgeTilePrefs()
  } catch (error) {
    console.warn('[knowledge] parsePreferences failed', error)
    return {
      ...PREFERENCES,
      recentPaths: [],
      workspaceRoot: null,
      showAllFolders: false,
      showFormatToolbar: true,
      formatToolbarVersion: 1,
      lastPathBySpace: {},
      openTabPaths: [],
      activeTabPath: null
    }
  }
}

function hydratePreferencesFromStore(): KnowledgePreferences {
  return findKnowledgeTilePrefs()
}

function persistPreferences(prefs: KnowledgePreferences): void {
  void persistKnowledgeTilePrefs(prefs)
}

export type { KnowledgePreferences }
export {
  PREFERENCES,
  parsePreferences,
  hydratePreferencesFromStore,
  persistPreferences
}
