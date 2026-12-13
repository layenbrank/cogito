/**
 * Tauri invoke / listen 频道单源；格式 namespace:action（事件可用 ://）。
 */
export const CHANNELS = {
  AGENTD: {
    READY: 'agentd:ready',
    ENDPOINT: 'agentd:endpoint',
    RESTARTS: 'agentd:restarts',
    RESTART: 'agentd:restart',
    RESTART_GOOSE: 'agentd:restart-goose',
    SHUTDOWN: 'agentd:shutdown'
  },
  GOOSE: {
    PERMISSIONS_READ: 'goose:permissions:read',
    PERMISSIONS_RESET: 'goose:permissions:reset'
  },
  IPC: {
    INVOKE: 'ipc:invoke',
    READY: 'ipc:ready'
  },
  SYSTEM: {
    OS: 'system:os',
    PATH_EXISTS: 'system:path-exists',
    PROXY_APPLY: 'system:proxy-apply',
    PROXY_STATUS: 'system:proxy-status'
  },
  BRIDGE: {
    INFO: 'bridge:info'
  },
  SIDECAR: {
    TO_READ: 'sidecar:toRead',
    ACTIONS: 'sidecar:actions',
    DIRECTIVES: 'sidecar:directives',
    DIRECTIVE: 'sidecar:directive',
    SAVE_DIRECTIVE: 'sidecar:saveDirective',
    DELETE_DIRECTIVE: 'sidecar:deleteDirective',
    IMPORT_DIRECTIVES: 'sidecar:importDirectives',
    EDIT_DIRECTIVE: 'sidecar:editDirective',
    RUN: 'sidecar:run',
    INVOKE: 'sidecar:invoke',
    LIST_RUNS: 'sidecar:listRuns',
    VALIDATE: 'sidecar:validate',
    CANCEL_EXECUTION: 'sidecar:cancelExecution',
    JOBS: 'sidecar:jobs',
    START_JOB: 'sidecar:startJob',
    STOP_JOB: 'sidecar:stopJob',
    SHUTDOWN: 'sidecar:shutdown'
  },
  DIRECTIVE_DRAFT: {
    SAVE: 'directiveDraft:save',
    LIST: 'directiveDraft:list',
    SET_STATUS: 'directiveDraft:setStatus',
    REMOVE: 'directiveDraft:remove'
  },
  DICT: {
    LIST: 'dict:list',
    LIST_BY_TYPES: 'dict:listByTypes',
    UPDATE_ITEM: 'dict:updateItem',
    FIND_VALUE: 'dict:findValue',
    MERGE_REMOTE: 'dict:mergeRemote'
  },
  KNOWLEDGE: {
    EXTRACT_PDF: 'knowledge:extract-pdf',
    FIND_PDFIUM: 'knowledge:find-pdfium',
    LIST_SPACES: 'knowledge:listSpaces',
    CREATE_SPACE: 'knowledge:createSpace',
    UPDATE_SPACE: 'knowledge:updateSpace',
    LIST_DOCS: 'knowledge:listDocs',
    CLOUD_DOCS: 'knowledge:cloudDocs',
    CLOUD_STATES: 'knowledge:cloudStates',
    SET_CLOUD_STATE: 'knowledge:cloudState',
    SEARCH: 'knowledge:search',
    LIST_STAGING: 'knowledge:listStaging',
    PUBLISH: 'knowledge:publish',
    PUBLISH_MANY: 'knowledge:publishMany',
    MIGRATE_LAYOUT: 'knowledge:migrateLayout',
    REBUILD_INDEX: 'knowledge:rebuildIndex',
    WIKI_CONTRACT: 'knowledge:wikiContract',
    DISCARD_STAGING: 'knowledge:discardStaging',
    MERGE_STAGING: 'knowledge:mergeStaging',
    RESCAN: 'knowledge:rescan',
    REMOVE_DOC: 'knowledge:removeDoc',
    RESOLVE_DOC: 'knowledge:resolveDoc',
    WRITE_DOC: 'knowledge:writeDoc',
    EXPORT_BUNDLE: 'knowledge:exportBundle'
  },
  AUTOMATION: {
    SAVE: 'automation:save',
    LIST: 'automation:list',
    UPDATE_ENABLED: 'automation:update-enabled',
    REMOVE: 'automation:remove',
    RUN_NOW: 'automation:runNow',
    FINISH_RUN: 'automation:finishRun',
    CANCEL_RUN: 'automation:cancelRun',
    COLLECT_CHANGES: 'automation:collectChanges',
    TOUCH_RUN: 'automation:touchRun',
    PATCH_RUN: 'automation:patchRun',
    RUNS: 'automation:runs'
  },
  AUTOSTART: {
    READ: 'autostart:read',
    UPDATE: 'autostart:update'
  },
  THROUGH: {
    UPDATE_RECTS: 'through:update-rects'
  },
  CAPTURE: {
    SCREENSHOT: 'capture:screenshot',
    OPEN: 'capture:open',
    REFRESH: 'capture:refresh',
    CLOSE: 'capture:close',
    TAKE_PENDING: 'capture:take-pending',
    READY: 'capture:ready',
    ELEMENTS: 'capture:elements',
    OCR: 'capture:ocr',
    PRUNE: 'capture:prune',
    HOTKEY: 'capture:hotkey',
    CURSOR: 'capture:cursor',
    VIEWPORT: 'capture:viewport',
    SAVE_PNG: 'capture:savePng',
    PIN_TEXTURE: 'capture:pinTexture',
    LONG_COLLECT: 'capture:longCollect',
    LONG_FINISH: 'capture:longFinish',
    LONG_FRAME: 'capture:longFrame',
    STITCH: 'capture:stitch'
  },
  /**
   * 在线工具（完整版才内置的大件）：精简版在 设置 → 诊断 里按需下载 / 移除。
   * 版本与 sha256 钉在 `scripts/commands/features/sidecar/tools.lock.json`。
   */
  TOOLS: {
    INSTALL: 'tools:install',
    REMOVE: 'tools:remove',
    /** 下载进度事件（payload: `{ key, phase, received, total }`） */
    INSTALL_PROGRESS: 'tools://install-progress'
  },
  MEDIA: {
    STAT: 'media:stat',
    SCAN_DIR: 'media:scanDir',
    PICK: 'media:pick',
    /** ffprobe 探测（时长 / 分辨率 / 有无音视频轨） */
    PROBE: 'media:probe',
    /** ffmpeg 导出成片 */
    EXPORT: 'media:export',
    /** LOD 抽帧（时间点数组 → 缩略图） */
    FILMSTRIP_FRAMES: 'media:filmstrip-frames',
    /** 波形图（落盘 PNG + 时长） */
    WAVEFORM: 'media:waveform',
    /** 批量重命名：先用 plan 预览（dry-run），确认后才 apply 真改文件 */
    RENAME_PLAN: 'media:rename-plan',
    RENAME_APPLY: 'media:rename-apply',
    /** 按 apply 返回的迁移日志反向操作（撤销最近一次批量改名） */
    RENAME_UNDO: 'media:rename-undo'
  },
  /**
   * 授权集（S1/1A）。capabilities 的静态 scope 只是下限，运行期真正能碰的目录
   * 由这里在用户选完路径后追加；落盘后下次启动由 rebuild 重新放行。
   */
  SECURITY: {
    GRANT_PATHS: 'security:grant-paths',
    REBUILD: 'security:rebuild-grants',
    /** 工具审计导出（S6）：最近 N 条 → JSON，诊断页用 */
    AUDIT_EXPORT: 'security:export-audit',
    /** 成本账本导出（S8）：最近 N 条 + 汇总 → JSON，诊断页用 */
    COST_EXPORT: 'security:export-cost'
  },
  OVERLAY: {
    ENSURE: 'overlay:ensure',
    HIDE: 'overlay:hide',
    PARK: 'overlay:park',
    UPDATE_MODE: 'overlay:update-mode',
    PING: 'overlay:ping',
    READ_MODE: 'overlay:read-mode',
    MOUNT: 'overlay:mount',
    UNMOUNT: 'overlay:unmount',
    TAKE_PENDING: 'overlay:take-pending',
    TAKE_PENDING_UNMOUNT: 'overlay:take-pending-unmount',
    READ: 'overlay:read',
    WRITE: 'overlay:write',
    UPDATE: 'overlay:update',
    REMOVE: 'overlay:remove',
    REPORT_CONTENT: 'overlay:report-content',
    CONCEALED: 'overlay:concealed'
  },
  ASSET: {
    READ: 'asset:read',
    INSERT: 'asset:insert',
    UPDATE: 'asset:update',
    REMOVE: 'asset:remove'
  },
  ALBUM: {
    READ: 'album:read',
    WRITE: 'album:write',
    UPDATE: 'album:update',
    REMOVE: 'album:remove'
  },
  /**
   * 图库（gallery）：索引/策展全在 Rust 侧。
   * catalog 一次拿全量紧凑行；详情与检索按需；写操作走 curate 单入口。
   */
  GALLERY: {
    CATALOG: 'gallery:catalog',
    DETAILS: 'gallery:details',
    CURATE: 'gallery:curate',
    SEARCH: 'gallery:search',
    ALBUM_ATTACH: 'gallery:album-attach',
    ALBUM_DETACH: 'gallery:album-detach',
    SMART_ALBUMS_READ: 'gallery:smart-albums-read',
    SMART_ALBUMS_SAVE: 'gallery:smart-albums-save',
    SMART_ALBUMS_REMOVE: 'gallery:smart-albums-remove',
    ROOTS_READ: 'gallery:roots-read',
    ROOTS_ADD: 'gallery:roots-add',
    ROOTS_REMOVE: 'gallery:roots-remove',
    MARK_MISSING: 'gallery:mark-missing',
    IMPORT: 'gallery:import',
    IMPORT_PROGRESS: 'gallery://import-progress',
    TRASH: 'gallery:trash',
    /** 字节级去重：按 size 分组算内容哈希，写 dupGroup */
    DEDUPE: 'gallery:dedupe',
    DEDUPE_PROGRESS: 'gallery://dedupe-progress',
    /** 感知哈希（aHash）：相似图检索的地基 */
    COMPUTE_PHASH: 'gallery:compute-phash',
    SIMILAR: 'gallery:similar',
    /** 位置失效重扫：盘拔了/文件挪走后标记 missing，插回来自动恢复 */
    RESCAN: 'gallery:rescan'
  },
  BOOKMARK: {
    READ: 'bookmark:read',
    WRITE: 'bookmark:write',
    UPDATE: 'bookmark:update',
    REMOVE: 'bookmark:remove',
    IMPORT: 'bookmark:import'
  },
  MIRROR: {
    READ: 'mirror:read',
    WRITE: 'mirror:write',
    UPDATE: 'mirror:update',
    REMOVE: 'mirror:remove'
  },
  MAGNETIC_TILE: {
    READ: 'magnetic-tile:read',
    WRITE: 'magnetic-tile:write',
    UPDATE: 'magnetic-tile:update',
    REMOVE: 'magnetic-tile:remove'
  },
  CALENDAR: {
    READ: 'calendar:read',
    WRITE: 'calendar:write',
    UPDATE: 'calendar:update',
    REMOVE: 'calendar:remove'
  },
  SIGNBOARD: {
    READ: 'signboard:read',
    WRITE: 'signboard:write',
    UPDATE: 'signboard:update',
    REMOVE: 'signboard:remove'
  },
  SIGNBOARD_COLUMN: {
    READ: 'signboard-column:read',
    WRITE: 'signboard-column:write',
    UPDATE: 'signboard-column:update',
    REMOVE: 'signboard-column:remove'
  },
  SIGNBOARD_ENTRY: {
    READ: 'signboard-entry:read',
    WRITE: 'signboard-entry:write',
    UPDATE: 'signboard-entry:update',
    REMOVE: 'signboard-entry:remove'
  },
  SIGNBOARD_ENTRY_ASSET: {
    READ: 'signboard-entry-asset:read',
    WRITE: 'signboard-entry-asset:write',
    UPDATE: 'signboard-entry-asset:update',
    REMOVE: 'signboard-entry-asset:remove'
  },
  SIGNBOARD_TAG: {
    READ: 'signboard-tag:read',
    WRITE: 'signboard-tag:write',
    UPDATE: 'signboard-tag:update',
    REMOVE: 'signboard-tag:remove'
  },
  SIGNBOARD_TAGGED: {
    READ: 'signboard-tagged:read',
    WRITE: 'signboard-tagged:write',
    REMOVE: 'signboard-tagged:remove'
  },
  SIGNBOARD_CHECK: {
    READ: 'signboard-check:read',
    WRITE: 'signboard-check:write',
    UPDATE: 'signboard-check:update',
    REMOVE: 'signboard-check:remove'
  },
  SIGNBOARD_AUTOMATION: {
    READ: 'signboard-automation:read',
    WRITE: 'signboard-automation:write',
    UPDATE: 'signboard-automation:update',
    REMOVE: 'signboard-automation:remove'
  },
  REMINDER: {
    READ: 'reminder:read',
    WRITE: 'reminder:write',
    UPDATE: 'reminder:update',
    REMOVE: 'reminder:remove'
  },
  COUNTDOWN: {
    READ: 'countdown:read',
    UPDATE: 'countdown:update'
  },
  AGENT_SESSION: {
    TO_READ: 'agentSession:toRead',
    TO_WRITE: 'agentSession:toWrite',
    TO_UPDATE: 'agentSession:toUpdate',
    TO_REMOVE: 'agentSession:toRemove',
    /** 会话 ↔ ACP 绑定（S9）：连上 goose 时绑，刷新后靠它恢复 */
    BIND_ACP: 'agentSession:bindAcp',
    READ_ACP_BINDING: 'agentSession:readAcpBinding',
    LIST_ACP_BINDINGS: 'agentSession:listAcpBindings',
    UNBIND_ACP: 'agentSession:unbindAcp'
  },
  /** 子 agent（S10）：渲染进程跑完一轮后把结果交回 Rust 的任务板 */
  AGENT_SUBAGENT: {
    RESULT: 'agent:subagentResult',
    /** 会话已建、还没开始跑：让 Rust 先登记深度（孙任务要靠它算层数） */
    STARTED: 'agent:subagentStarted',
    /** 子任务是否卡在等用户审批（挂卡 true / 收卡 false）：父会话的 wait 据此给正确解释 */
    APPROVAL: 'agent:subagentApproval'
  },
  /** 输入框待发送队列（每会话一条替换写） */
  AGENT_COMPOSER_QUEUE: {
    TO_READ: 'agentComposerQueue:toRead',
    TO_REPLACE: 'agentComposerQueue:toReplace'
  },
  /** 分层路由（S11）：本地优先 → 云兜底的判定与档位落库 */
  AGENT_ROUTE: {
    PLAN: 'agentRoute:plan',
    DEGRADE: 'agentRoute:degrade',
    SET_TIER: 'agentRoute:setTier'
  },
  /** 会话级计划档案（一行一个会话，`sessionID` 唯一） */
  AGENT_PLAN: {
    TO_READ: 'agentPlan:toRead',
    TO_WRITE: 'agentPlan:toWrite',
    TO_UPDATE: 'agentPlan:toUpdate',
    TO_REMOVE: 'agentPlan:toRemove'
  },
  /** 会话级目标推进档案（一行一个会话，`sessionID` 唯一） */
  AGENT_GOAL: {
    TO_READ: 'agentGoal:toRead',
    TO_WRITE: 'agentGoal:toWrite',
    TO_UPDATE: 'agentGoal:toUpdate',
    TO_REMOVE: 'agentGoal:toRemove'
  },
  AGENT_MESSAGE: {
    TO_READ: 'agentMessage:toRead',
    TO_WRITE: 'agentMessage:toWrite',
    TO_UPDATE: 'agentMessage:toUpdate',
    TO_REMOVE: 'agentMessage:toRemove',
    LOAD_THREAD: 'agentMessage:loadThread'
  },
  AGENT_TURN: {
    ENSURE: 'agentTurn:ensure',
    APPEND: 'agentTurn:append',
    FOLLOW: 'agentTurn:follow',
    FINISH: 'agentTurn:finish',
    FORGET: 'agentTurn:forget',
    MARK_RUNNING: 'agentTurn:markRunning',
    CLEAR_RUNNING: 'agentTurn:clearRunning',
    LIST_RUNNING: 'agentTurn:listRunning'
  },
  AGENT_TOOL: {
    LINE_DIFF: 'agentTool:lineDiff',
    NORMALIZE_OUTPUT: 'agentTool:normalizeOutput',
    /** 工具效果目录（name → read/write + risk）：审批判定的权威来源 */
    CATALOG: 'agent:toolCatalog'
  },
  AGENT_WORKSPACE: {
    TO_READ: 'agentWorkspace:toRead',
    TO_WRITE: 'agentWorkspace:toWrite',
    TO_UPDATE: 'agentWorkspace:toUpdate',
    TO_REMOVE: 'agentWorkspace:toRemove'
  },
  AGENT_WORKSPACE_FOLDER: {
    TO_READ: 'agentWorkspaceFolder:toRead',
    TO_WRITE: 'agentWorkspaceFolder:toWrite',
    TO_UPDATE: 'agentWorkspaceFolder:toUpdate',
    TO_REMOVE: 'agentWorkspaceFolder:toRemove'
  },
  AGENT_PROVIDER: {
    TO_READ: 'agentProvider:toRead',
    TO_WRITE: 'agentProvider:toWrite',
    TO_UPDATE: 'agentProvider:toUpdate',
    TO_REMOVE: 'agentProvider:toRemove'
  },
  AGENT_USAGE: {
    TO_READ: 'agentUsage:toRead',
    TO_WRITE: 'agentUsage:toWrite',
    TO_UPDATE: 'agentUsage:toUpdate',
    TO_REMOVE: 'agentUsage:toRemove'
  },
  COGITO: {
    TOKEN_WRITE: 'cogito:token:write',
    TOKEN_CLEAR: 'cogito:token:clear',
    PROVIDER_ENSURE: 'cogito:provider:ensure',
    PROVIDER_UPDATE_TENANT: 'cogito:provider:update-tenant'
  },
  CURSOR_AGENT: {
    STATUS: 'cursor-agent:status'
  },
  SECRET: {
    FIND: 'secret:find',
    WRITE: 'secret:write',
    REMOVE: 'secret:remove'
  },
  WORKSPACE_GIT: {
    PROBE: 'workspaceGit:probe',
    BRANCHES: 'workspaceGit:branches',
    CHECKOUT: 'workspaceGit:checkout',
    STATUS: 'workspaceGit:status',
    INVALIDATE: 'workspaceGit:invalidate',
    DIFF: 'workspaceGit:diff',
    DIFF_META: 'workspaceGit:diffMeta',
    DIFF_HUNKS: 'workspaceGit:diffHunks',
    SEARCH: 'workspaceGit:search',
    SHOW: 'workspaceGit:show',
    STAGE: 'workspaceGit:stage',
    UNSTAGE: 'workspaceGit:unstage',
    DISCARD: 'workspaceGit:discard',
    COMMIT: 'workspaceGit:commit',
    FETCH: 'workspaceGit:fetch',
    PULL: 'workspaceGit:pull',
    UPSTREAM: 'workspaceGit:upstream',
    PUSH: 'workspaceGit:push',
    STATE: 'workspaceGit:state',
    STASH_PUSH: 'workspaceGit:stashPush',
    STASH_APPLY: 'workspaceGit:stashApply',
    STASH_DROP: 'workspaceGit:stashDrop',
    STASH_FILES: 'workspaceGit:stashFiles',
    REBASE: 'workspaceGit:rebase',
    REBASE_CONTINUE: 'workspaceGit:rebaseContinue',
    REBASE_ABORT: 'workspaceGit:rebaseAbort',
    WORKTREE_LIST: 'workspaceGit:worktreeList',
    WORKTREE_ADD: 'workspaceGit:worktreeAdd',
    WORKTREE_REMOVE: 'workspaceGit:worktreeRemove'
  },
  WORKSPACE_FILES: {
    LIST_DIR: 'workspaceFiles:listDir',
    SEARCH: 'workspaceFiles:search',
    CONTENT: 'workspaceFiles:content',
    REPLACE: 'workspaceFiles:replace',
    READ_FILE: 'workspaceFiles:readFile',
    PACK_TYPES: 'workspaceFiles:packTypes',
    WATCH: 'workspaceFiles:watch',
    UNWATCH: 'workspaceFiles:unwatch',
    CHANGED: 'workspaceFiles:changed'
  },
  SEARCH: {
    SUGGEST: 'search:suggest',
    FILES: 'search:files',
    FILE_INDEX_STATUS: 'search:fileIndexStatus',
    FILE_INDEX_REBUILD: 'search:fileIndexRebuild',
    FILE_INDEX_CANCEL: 'search:fileIndexCancel',
    OPEN_FILE: 'search:openFile',
    REVEAL_FILE: 'search:revealFile'
  },
  SITE: {
    FETCH_FAVICON: 'site:fetch-favicon'
  },
  /** 运行环境自检（前端能力探测） */
  CAPABILITIES: {
    PROBE: 'capabilities:probe'
  },
  /** 知识库向量索引（Rust `knowledge/vectorstore.rs`，按函数名注册，故用下划线） */
  VECTOR: {
    SEARCH: 'vector_search',
    UPSERT: 'vector_upsert',
    DELETE: 'vector_delete',
    COUNT: 'vector_count',
    CLEAR: 'vector_clear'
  },
  /** 内嵌浏览器面板（Rust `browser/*`，按函数名注册，故用 `browser:` 前缀而非 rename） */
  BROWSER: {
    OPEN: 'browser:open',
    CLOSE: 'browser:close',
    ACTIVATE: 'browser:activate',
    DUPLICATE: 'browser:duplicate',
    CLOSE_OTHERS: 'browser:close-others',
    /** 拖拽后整表设置标签顺序 */
    SORT_TABS: 'browser:sort-tabs',
    NAVIGATE: 'browser:navigate',
    CURRENT_URL: 'browser:current-url',
    RELOAD: 'browser:reload',
    HISTORY: 'browser:history',
    HISTORY_STATE: 'browser:history-state',
    NAVIGATION_HISTORY: 'browser:navigation-history',
    DEVTOOLS: 'browser:devtools',
    PROBE: 'browser:probe',
    AGENT_READ: 'browser:agent-read',
    AGENT_SCREENSHOT: 'browser:agent-screenshot',
    SNAPSHOT: 'browser:snapshot',
    NETWORK_LIST: 'browser:network-list',
    UPDATE_INTERCEPT: 'browser:update-intercept',
    INTERCEPT_STATUS: 'browser:intercept-status',
    INTERCEPT_LIST: 'browser:intercept-list',
    LAYOUT: 'browser:layout',
    VISIBLE: 'browser:visible',
    PICKER_START: 'browser:picker-start',
    PICKER_STOP: 'browser:picker-stop',
    UPDATE_DEVICE: 'browser:update-device',
    FIND_DEVICE: 'browser:find-device'
  },
  /** wiki 检索的 HTTP 配置下发 */
  WIKI: {
    HTTP_CONFIGURE: 'wiki_http_configure'
  },
  /** 诊断日志 / 目录 / 构建信息 / agent 缓存 */
  DIAGNOSTICS: {
    CAPABILITIES: 'diagnostics:capabilities',
    OPEN_DIR: 'diagnostics:open-dir',
    ACK: 'diagnostics:ack',
    PENDING: 'diagnostics:pending',
    APPEND: 'diagnostics:append',
    AGENT_CACHE_INFO: 'agent_cache_info',
    AGENT_CACHE_CLEAR: 'agent_cache_clear',
    BUILD_INFO: 'app_build_info'
  },
  WORKSPACE_SKILLS: {
    LIST: 'workspaceSkills:list'
  },
  TERMINAL: {
    CREATE: 'terminal:create',
    /** 接上一个已存在的会话（agent 先建、面板后挂）：回放缓冲 + 实时流 */
    ATTACH: 'terminal:attach',
    RUN: 'terminal:run',
    READ: 'terminal:read',
    WRITE: 'terminal:write',
    RESIZE: 'terminal:resize',
    KILL: 'terminal:kill',
    LIST: 'terminal:list',
    /** 把 cwd 规范成与 Hub 一致的 `agent:<canonical>` */
    RESOLVE_AGENT_ID: 'terminal:resolve_agent_id',
    FONT: 'terminal:font'
  }
} as const

/** 推送 / listen 事件（与 invoke 分表） */
export const EVENTS = {
  TRAY_ACTION: 'tray:action',
  REMINDER_FIRED: 'reminder:fired',
  /** 定时任务到期：worker 已 claim，等前端起会话执行后回写 */
  AUTOMATION_DUE: 'automation:due',
  COREX_NOT_READY: 'corex://not-ready',
  /** corex run / invoke 流式步骤帧（带 runId） */
  SIDECAR_PROGRESS: 'sidecar:progress',
  /** 编排层宿主的就绪状态机；`AgentdStatusSchema` 解析同一份结构 */
  AGENTD_NOT_READY: 'agentd://not-ready',
  AGENTD_STATUS: 'agentd://status',
  OVERLAY_MODE: 'overlay://mode',
  OVERLAY_MOUNT: 'overlay://mount',
  OVERLAY_UNMOUNT: 'overlay://unmount',
  OVERLAY_CLEAR_TEXTURES: 'overlay://clear-textures',
  OVERLAY_HIDE: 'overlay://hide',
  OVERLAY_CONCEAL: 'overlay://conceal',
  OVERLAY_REVEAL: 'overlay://reveal',
  TERMINAL_EXIT: 'terminal://exit',
  /** agent 在嵌入式终端里开始跑一条命令：前端据此开/选 tab 让用户看得见 */
  TERMINAL_AGENT_RUN: 'terminal://agent-run',
  /** agent 会话闲置过久被 Rust 回收：前端把 tab 标成已退出 */
  TERMINAL_IDLE_CLOSED: 'terminal://idle-closed',
  /** 子任务派发（S10）：Rust 任务板已登记，渲染进程接到事件才真的开跑 */
  AGENT_SUBAGENT_SPAWN: 'agent://subagent-spawn',
  /** 父会话取消子任务：Rust 已把状态钉成 cancelled，渲染进程据此中止那个子会话 */
  AGENT_SUBAGENT_CANCEL: 'agent://subagent-cancel'
} as const

/** corex-daemon 经 ipc:invoke 的模块名 */
export const DAEMON = {
  FILE: 'file',
  MORPH: 'morph'
} as const

/** daemon action 名 */
export const DAEMON_ACTION = {
  FILE: {
    READ: 'read',
    WRITE: 'write',
    COPY: 'copy',
    DELETE: 'delete'
  },
  MORPH: {
    META: 'meta',
    RENDER: 'render',
    THUMBNAILS: 'thumbnails',
    MATCH: 'match',
    EXPORT: 'export',
    MERGE: 'merge',
    STACK: 'stack',
    SPLIT: 'split',
    IMAGES: 'images',
    DOCUMENT: 'document',
    REORDER: 'reorder',
    ROTATE: 'rotate',
    REMOVE: 'remove',
    EXTRACT: 'extract'
  }
} as const
