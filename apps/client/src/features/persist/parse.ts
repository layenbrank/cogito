import {
  BROWSER_VISIT_CAP,
  CODE_RECENT_PATH_CAP,
  CODE_ROOT_CAP,
  CODE_TAB_CAP,
  PERSIST_DEFAULTS,
  RECENT_HIT_CAP,
  TIPTAP_COLOR_CAP
} from '@/features/persist/defaults'
import type { PersistNamespace } from '@/features/persist/files'
import type {
  AgentMode,
  AgentPref,
  ApprovalMode,
  BrowserVisit,
  ClipchampPref,
  DiagnosticsPref,
  GalleryPref,
  ModelPref,
  OverlayPref,
  PersistShape,
  PersistValue,
  SearchIslandEdge,
  SettingsPref,
  SignboardViewMode,
  TilesPref,
  VaultPref,
  WindowPref
} from '@/features/persist/types'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 数字段：非数字/NaN 回退默认值，超界按区间收敛 */
function parseNumber(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.min(max, Math.max(min, raw))
}

function parseBoolean(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback
}

function parseStringRecord(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {}
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key && typeof value === 'string' && value.trim()) next[key] = value
  }
  return next
}

/** 路径列表归一化：去空、去重（忽略分隔符/尾斜杠/大小写）、截断 */
function parsePathList(raw: unknown, cap: number): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const list: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (!value) continue
    const key = value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    list.push(value)
    if (list.length >= cap) break
  }
  return list
}

const SIGNBOARD_VIEWS: SignboardViewMode[] = [
  'board',
  'table',
  'gantt',
  'calendar',
  'stats',
  'workload'
]

function parseSignboardViewMode(raw: unknown): SignboardViewMode | null {
  if (typeof raw !== 'string') return null
  return SIGNBOARD_VIEWS.includes(raw as SignboardViewMode) ? (raw as SignboardViewMode) : null
}

function parseTiles(raw: unknown): TilesPref {
  const base = PERSIST_DEFAULTS.tiles
  if (!isRecord(raw)) return structuredClone(base)
  const knowledge = isRecord(raw.knowledge) ? raw.knowledge : {}
  const code = isRecord(raw.code) ? raw.code : {}
  const signboard = isRecord(raw.signboard) ? raw.signboard : {}
  const bookmark = isRecord(raw.bookmark) ? raw.bookmark : {}

  const viewModeByBoard: Record<string, SignboardViewMode> = {}
  if (isRecord(signboard.viewModeByBoard)) {
    for (const [boardID, mode] of Object.entries(signboard.viewModeByBoard)) {
      const parsed = parseSignboardViewMode(mode)
      if (parsed) viewModeByBoard[boardID] = parsed
    }
  }

  const sidebarView =
    code.sidebarView === 'search' || code.sidebarView === 'scm' || code.sidebarView === 'explorer'
      ? code.sidebarView
      : base.code.sidebarView
  // 落盘只写 surfaceTab / isSurfaceOpen：旧键 panelTab / isPanelOpen 读到时直接丢弃
  const {
    panelTab: _legacyPanelTab,
    isPanelOpen: _legacyIsPanelOpen,
    ...codeFields
  } = code as typeof code & {
    panelTab?: unknown
    isPanelOpen?: unknown
  }
  const rawSurfaceTab = code.surfaceTab
  // 旧版 gitSearch 已迁到编辑器独立标签，落盘底栏只保留 terminal / problems
  const surfaceTab =
    rawSurfaceTab === 'problems' || rawSurfaceTab === 'terminal'
      ? rawSurfaceTab
      : base.code.surfaceTab
  const isSurfaceOpen =
    typeof code.isSurfaceOpen === 'boolean' ? code.isSurfaceOpen : base.code.isSurfaceOpen
  const mdView =
    knowledge.viewMode === 'source' ||
    knowledge.viewMode === 'split' ||
    knowledge.viewMode === 'live'
      ? knowledge.viewMode
      : base.knowledge.viewMode
  const bookmarkView =
    bookmark.viewMode === 'grid' || bookmark.viewMode === 'list'
      ? bookmark.viewMode
      : base.bookmark.viewMode
  const sortKey =
    bookmark.sortKey === 'name-asc' ||
    bookmark.sortKey === 'name-desc' ||
    bookmark.sortKey === 'type' ||
    bookmark.sortKey === 'links' ||
    bookmark.sortKey === 'index'
      ? bookmark.sortKey
      : base.bookmark.sortKey
  const workspaceRoots = parsePathList(code.workspaceRoots, CODE_ROOT_CAP)
  if (
    workspaceRoots.length === 0 &&
    typeof code.workspaceRoot === 'string' &&
    code.workspaceRoot.trim()
  ) {
    workspaceRoots.push(code.workspaceRoot.trim())
  }

  return {
    knowledge: {
      ...base.knowledge,
      ...knowledge,
      // 布局改版：旧偏好里右栏默认是开的，一次性收起；用户之后自己打开会重新持久化
      isOutlineOpen:
        knowledge.knowledgeLayoutVersion === 2
          ? parseBoolean(knowledge.isOutlineOpen, base.knowledge.isOutlineOpen)
          : false,
      knowledgeLayoutVersion: 2,
      viewMode: mdView,
      recentPaths: Array.isArray(knowledge.recentPaths)
        ? knowledge.recentPaths
            .filter(function (item) {
              return typeof item === 'string'
            })
            .slice(0, 20)
        : [],
      workspaceRoot:
        typeof knowledge.workspaceRoot === 'string' && knowledge.workspaceRoot.trim()
          ? knowledge.workspaceRoot
          : null,
      showAllFolders: parseBoolean(knowledge.showAllFolders, base.knowledge.showAllFolders),
      sidebarMode: knowledge.sidebarMode === 'docs' ? 'docs' : 'files',
      // 上一版把格式栏默认隐藏，旧偏好里留下了 false；恢复默认显示一次，之后用户仍可自行隐藏
      showFormatToolbar:
        knowledge.formatToolbarVersion === 1
          ? parseBoolean(knowledge.showFormatToolbar, base.knowledge.showFormatToolbar)
          : true,
      formatToolbarVersion: 1,
      lastPathBySpace: parseStringRecord(knowledge.lastPathBySpace),
      openTabPaths: parsePathList(knowledge.openTabPaths, 20),
      activeTabPath:
        typeof knowledge.activeTabPath === 'string' && knowledge.activeTabPath.trim()
          ? knowledge.activeTabPath
          : null
    },
    code: {
      ...base.code,
      ...codeFields,
      sidebarView,
      surfaceTab,
      isSurfaceOpen,
      tabPaths: Array.isArray(code.tabPaths)
        ? code.tabPaths
            .filter(function (item) {
              return typeof item === 'string'
            })
            .slice(0, CODE_TAB_CAP)
        : [],
      workspaceRoots,
      workspaceRoot: workspaceRoots[0] ?? null,
      workspaceID:
        typeof code.workspaceID === 'string' && code.workspaceID.trim() ? code.workspaceID : null,
      recentRoots: parsePathList(code.recentRoots, CODE_ROOT_CAP),
      recentPaths: parsePathList(code.recentPaths, CODE_RECENT_PATH_CAP),
      activePath: typeof code.activePath === 'string' ? code.activePath : null,
      editorFontSize: parseNumber(code.editorFontSize, base.code.editorFontSize, 10, 24),
      editorLineHeightRatio: parseNumber(
        code.editorLineHeightRatio,
        base.code.editorLineHeightRatio,
        1.2,
        2.2
      ),
      editorFontFamily:
        typeof code.editorFontFamily === 'string'
          ? code.editorFontFamily
          : base.code.editorFontFamily,
      isEditorLigaturesEnabled: parseBoolean(
        code.isEditorLigaturesEnabled,
        base.code.isEditorLigaturesEnabled
      ),
      editorWordWrap:
        code.editorWordWrap === 'on' || code.editorWordWrap === 'bounded'
          ? code.editorWordWrap
          : base.code.editorWordWrap,
      editorWordWrapColumn: parseNumber(
        code.editorWordWrapColumn,
        base.code.editorWordWrapColumn,
        40,
        200
      ),
      isEditorMinimapEnabled: parseBoolean(
        code.isEditorMinimapEnabled,
        base.code.isEditorMinimapEnabled
      ),
      isEditorStickyScrollEnabled: parseBoolean(
        code.isEditorStickyScrollEnabled,
        base.code.isEditorStickyScrollEnabled
      ),
      editorRenderWhitespace:
        code.editorRenderWhitespace === 'none' || code.editorRenderWhitespace === 'all'
          ? code.editorRenderWhitespace
          : base.code.editorRenderWhitespace,
      isEditorBracketGuidesEnabled: parseBoolean(
        code.isEditorBracketGuidesEnabled,
        base.code.isEditorBracketGuidesEnabled
      ),
      isEditorSemanticHighlightingEnabled: parseBoolean(
        code.isEditorSemanticHighlightingEnabled,
        base.code.isEditorSemanticHighlightingEnabled
      ),
      editorTabSize: parseNumber(code.editorTabSize, base.code.editorTabSize, 2, 8),
      isEditorInsertSpaces: parseBoolean(code.isEditorInsertSpaces, base.code.isEditorInsertSpaces),
      isHiddenVisible: parseBoolean(code.isHiddenVisible, base.code.isHiddenVisible)
    },
    signboard: {
      activeBoardID: typeof signboard.activeBoardID === 'string' ? signboard.activeBoardID : null,
      viewModeByBoard
    },
    bookmark: {
      viewMode: bookmarkView,
      sortKey
    }
  }
}

function parseModelPrefs(raw: unknown): Record<string, ModelPref> {
  if (!isRecord(raw)) return {}
  const next: Record<string, ModelPref> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    next[key] = {
      visible: typeof value.visible === 'boolean' ? value.visible : true,
      thinking:
        value.thinking === 'off' ||
        value.thinking === 'low' ||
        value.thinking === 'medium' ||
        value.thinking === 'high' ||
        value.thinking === 'max'
          ? value.thinking
          : 'medium',
      contextWindow:
        typeof value.contextWindow === 'number' && Number.isFinite(value.contextWindow)
          ? value.contextWindow
          : 128_000
    }
  }
  return next
}

function parseModeByThread(raw: unknown): Record<string, AgentMode> {
  if (!isRecord(raw)) return {}
  const next: Record<string, AgentMode> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === 'agent' || value === 'plan' || value === 'ask' || value === 'goal') {
      next[key] = value
    }
  }
  return next
}

function parseApprovalByThread(raw: unknown): Record<string, ApprovalMode> {
  if (!isRecord(raw)) return {}
  const next: Record<string, ApprovalMode> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === 'ask' || value === 'auto' || value === 'readonly') {
      next[key] = value
    }
  }
  return next
}

/** 当前文件夹映射：只收非空字符串，key 为空的一律丢弃 */
function parseActiveRootByWorkspace(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {}
  const next: Record<string, string> = {}
  for (const [workspaceID, path] of Object.entries(raw)) {
    if (workspaceID && typeof path === 'string' && path.trim()) {
      next[workspaceID] = path
    }
  }
  return next
}

function parseAgent(raw: unknown): AgentPref {
  const base = PERSIST_DEFAULTS.agent
  if (!isRecord(raw)) return structuredClone(base)
  const open = isRecord(raw.splitterOpen) ? raw.splitterOpen : {}
  const layout =
    isRecord(raw.splitterLayout) && Object.keys(raw.splitterLayout).length > 0
      ? (raw.splitterLayout as Record<string, number>)
      : null
  return {
    splitterLayout: layout,
    splitterOpen: {
      isSidebarOpen:
        typeof open.isSidebarOpen === 'boolean'
          ? open.isSidebarOpen
          : base.splitterOpen.isSidebarOpen,
      isAsideOpen:
        typeof open.isAsideOpen === 'boolean' ? open.isAsideOpen : base.splitterOpen.isAsideOpen,
      isAsideMaximized:
        typeof open.isAsideMaximized === 'boolean'
          ? open.isAsideMaximized
          : Boolean(base.splitterOpen.isAsideMaximized)
    },
    approvalMode:
      raw.approvalMode === 'ask' || raw.approvalMode === 'auto' || raw.approvalMode === 'readonly'
        ? raw.approvalMode
        : base.approvalMode,
    agentMode:
      raw.agentMode === 'agent' ||
      raw.agentMode === 'plan' ||
      raw.agentMode === 'ask' ||
      raw.agentMode === 'goal'
        ? raw.agentMode
        : base.agentMode,
    modeByThread: parseModeByThread(raw.modeByThread),
    approvalByThread: parseApprovalByThread(raw.approvalByThread),
    modelPrefs: parseModelPrefs(raw.modelPrefs),
    activeProviderID:
      typeof raw.activeProviderID === 'string' && raw.activeProviderID.trim()
        ? raw.activeProviderID.trim()
        : null,
    activeRootByWorkspace: parseActiveRootByWorkspace(raw.activeRootByWorkspace),
    corexMcpTools: raw.corexMcpTools === '0' || raw.corexMcpTools === '1' ? raw.corexMcpTools : '1',
    temperature:
      typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)
        ? raw.temperature
        : base.temperature,
    extraSystemPrompt:
      typeof raw.extraSystemPrompt === 'string' ? raw.extraSystemPrompt : base.extraSystemPrompt
  }
}

function parseWindow(raw: unknown): WindowPref {
  const base = PERSIST_DEFAULTS.window
  if (!isRecord(raw)) return structuredClone(base)
  const appearance = isRecord(raw.appearance) ? raw.appearance : {}
  const recentHits = Array.isArray(raw.recentHits)
    ? raw.recentHits
        .filter(isRecord)
        .map(function (item) {
          return {
            domain: typeof item.domain === 'string' ? item.domain : '',
            id: typeof item.id === 'string' ? item.id : '',
            title: typeof item.title === 'string' ? item.title : '',
            subtitle: typeof item.subtitle === 'string' ? item.subtitle : undefined,
            icon: typeof item.icon === 'string' ? item.icon : undefined
          }
        })
        .filter(function (item) {
          return item.domain && item.id && item.title
        })
        .slice(0, RECENT_HIT_CAP)
    : []
  const browserVisits: BrowserVisit[] = Array.isArray(raw.browserVisits)
    ? raw.browserVisits
        .filter(isRecord)
        .map(function (item) {
          return {
            url: typeof item.url === 'string' ? item.url : '',
            title: typeof item.title === 'string' ? item.title : '',
            visitedAt: typeof item.visitedAt === 'number' ? item.visitedAt : 0
          }
        })
        .filter(function (item) {
          return item.url && item.visitedAt > 0
        })
        .slice(0, BROWSER_VISIT_CAP)
    : []
  const clockStyle =
    raw.clockStyle === 'digital' || raw.clockStyle === 'analog' || raw.clockStyle === 'flip'
      ? raw.clockStyle
      : base.clockStyle
  return {
    appearance: {
      mode:
        appearance.mode === 'system' || appearance.mode === 'light' || appearance.mode === 'dark'
          ? appearance.mode
          : base.appearance.mode,
      motion:
        appearance.motion === 'system' || appearance.motion === 'on' || appearance.motion === 'off'
          ? appearance.motion
          : base.appearance.motion,
      color: typeof appearance.color === 'string' ? appearance.color : base.appearance.color,
      foreground:
        typeof appearance.foreground === 'string'
          ? appearance.foreground
          : base.appearance.foreground,
      radius: typeof appearance.radius === 'number' ? appearance.radius : base.appearance.radius
    },
    clockStyle,
    engineKey: typeof raw.engineKey === 'string' ? raw.engineKey : base.engineKey,
    recentHits,
    browserVisits,
    tiptapRecentColors: Array.isArray(raw.tiptapRecentColors)
      ? raw.tiptapRecentColors
          .filter(function (item) {
            return typeof item === 'string'
          })
          .slice(0, TIPTAP_COLOR_CAP)
      : [],
    rememberedUsername: typeof raw.rememberedUsername === 'string' ? raw.rememberedUsername : null
  }
}

const GALLERY_SORTS = ['capturedAt', 'name', 'size', 'rating', 'addedAt'] as const

function parseGallery(raw: unknown): GalleryPref {
  const base = PERSIST_DEFAULTS.gallery
  if (!isRecord(raw)) return structuredClone(base)
  const sortKey =
    GALLERY_SORTS.find(function (key) {
      return key === raw.sortKey
    }) ?? base.sortKey
  return {
    viewID: typeof raw.viewID === 'string' ? raw.viewID : base.viewID,
    sortKey,
    sectionScope: raw.sectionScope === 'month' ? 'month' : 'day',
    columnCount:
      typeof raw.columnCount === 'number'
        ? Math.min(8, Math.max(2, Math.round(raw.columnCount)))
        : base.columnCount,
    isStackFolded: parseBoolean(raw.isStackFolded, base.isStackFolded),
    isSidebarOpen: parseBoolean(raw.isSidebarOpen, base.isSidebarOpen),
    isInspectorOpen: parseBoolean(raw.isInspectorOpen, base.isInspectorOpen),
    filter: typeof raw.filter === 'string' ? raw.filter : ''
  }
}

function parseDiagnostics(raw: unknown): DiagnosticsPref {
  const base = PERSIST_DEFAULTS.diagnostics
  if (!isRecord(raw)) return structuredClone(base)
  return { reportCrashes: parseBoolean(raw.reportCrashes, base.reportCrashes) }
}

function parseVault(raw: unknown): VaultPref {
  if (!isRecord(raw)) return { pinHash: null }
  return { pinHash: typeof raw.pinHash === 'string' ? raw.pinHash : null }
}

const SEARCH_ISLAND_EDGES: readonly SearchIslandEdge[] = ['top', 'bottom', 'left', 'right']

function parseOverlay(raw: unknown): OverlayPref {
  const base = PERSIST_DEFAULTS.overlay
  if (!isRecord(raw)) return structuredClone(base)
  const island = isRecord(raw.searchIsland) ? raw.searchIsland : {}
  const edge =
    typeof island.edge === 'string' &&
    SEARCH_ISLAND_EDGES.includes(island.edge as SearchIslandEdge)
      ? (island.edge as SearchIslandEdge)
      : null
  return {
    searchIsland: {
      enabled: parseBoolean(island.enabled, base.searchIsland.enabled),
      edge,
      ratioX: parseNumber(island.ratioX, base.searchIsland.ratioX, 0, 1),
      ratioY: parseNumber(island.ratioY, base.searchIsland.ratioY, 0, 1)
    }
  }
}

function parseClipchamp(raw: unknown): ClipchampPref {
  return isRecord(raw) ? { ...raw } : {}
}

function parseSettings(raw: unknown): SettingsPref {
  const base = PERSIST_DEFAULTS.settings
  if (!isRecord(raw)) return structuredClone(base)
  const general = isRecord(raw.general) ? raw.general : {}
  const capture = isRecord(raw.capture) ? raw.capture : {}
  const shortcuts = isRecord(raw.shortcuts) ? raw.shortcuts : {}
  const retention = isRecord(capture.retention) ? capture.retention : {}
  const screenshot = isRecord(retention.screenshot) ? retention.screenshot : {}
  const recording = isRecord(retention.recording) ? retention.recording : {}
  const style = isRecord(capture.style) ? capture.style : {}
  const bindings: Record<string, string> = {}
  if (isRecord(shortcuts.bindings)) {
    for (const [id, binding] of Object.entries(shortcuts.bindings)) {
      if (typeof binding === 'string' && binding.trim()) bindings[id] = binding
    }
  }
  return {
    general: {
      autostart:
        typeof general.autostart === 'boolean' ? general.autostart : base.general.autostart,
      language: typeof general.language === 'string' ? general.language : base.general.language
    },
    capture: {
      detect:
        capture.detect === 'off' || capture.detect === 'window' || capture.detect === 'element'
          ? capture.detect
          : base.capture.detect,
      isRetentionEnabled:
        typeof capture.isRetentionEnabled === 'boolean'
          ? capture.isRetentionEnabled
          : base.capture.isRetentionEnabled,
      retention: {
        screenshot: {
          days:
            typeof screenshot.days === 'number'
              ? screenshot.days
              : base.capture.retention.screenshot.days,
          count:
            typeof screenshot.count === 'number'
              ? screenshot.count
              : base.capture.retention.screenshot.count,
          maxBytes:
            typeof screenshot.maxBytes === 'number'
              ? screenshot.maxBytes
              : base.capture.retention.screenshot.maxBytes
        },
        recording: {
          days:
            typeof recording.days === 'number'
              ? recording.days
              : base.capture.retention.recording.days,
          count:
            typeof recording.count === 'number'
              ? recording.count
              : base.capture.retention.recording.count,
          maxBytes:
            typeof recording.maxBytes === 'number'
              ? recording.maxBytes
              : base.capture.retention.recording.maxBytes
        }
      },
      // 结构层只做类型兜底；clamp（线宽/透明度/字号范围、颜色格式）在 mergeCaptureStyle
      style: {
        color: typeof style.color === 'string' ? style.color : base.capture.style.color,
        thickness:
          typeof style.thickness === 'number' ? style.thickness : base.capture.style.thickness,
        filled: typeof style.filled === 'boolean' ? style.filled : base.capture.style.filled,
        opacity: typeof style.opacity === 'number' ? style.opacity : base.capture.style.opacity,
        fontSize: typeof style.fontSize === 'number' ? style.fontSize : base.capture.style.fontSize
      }
    },
    shortcuts: {
      version: typeof shortcuts.version === 'number' ? shortcuts.version : 1,
      bindings
    },
    proxy: parseProxy(raw.proxy, base.proxy)
  }
}

function parseProxy(
  raw: unknown,
  fallback: PersistShape['settings']['proxy']
): PersistShape['settings']['proxy'] {
  if (!isRecord(raw)) return { ...fallback }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled,
    url: typeof raw.url === 'string' ? raw.url : fallback.url,
    bypassLocal: typeof raw.bypassLocal === 'boolean' ? raw.bypassLocal : fallback.bypassLocal,
    acceptInvalidCerts:
      typeof raw.acceptInvalidCerts === 'boolean'
        ? raw.acceptInvalidCerts
        : fallback.acceptInvalidCerts
  }
}

const PARSE: {
  [N in PersistNamespace]: (raw: unknown) => PersistValue<N>
} = {
  settings: parseSettings,
  tiles: parseTiles,
  agent: parseAgent,
  window: parseWindow,
  clipchamp: parseClipchamp,
  gallery: parseGallery,
  vault: parseVault,
  diagnostics: parseDiagnostics,
  overlay: parseOverlay
}

function parseNamespace<N extends PersistNamespace>(ns: N, raw: unknown): PersistValue<N> {
  return PARSE[ns](raw)
}

function cloneDefaults(): PersistShape {
  return structuredClone(PERSIST_DEFAULTS)
}

export { cloneDefaults, PARSE, parseNamespace, parseSignboardViewMode }
