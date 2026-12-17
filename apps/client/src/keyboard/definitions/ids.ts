/* ─── 命令 id（与 `keyboard/commands.ts` 注册的名字一一对应） ─── */

export const COMMAND = {
  CAPTURE_SCREENSHOT: 'capture.screenshot',
  CAPTURE_UNDO: 'capture.undo',
  CAPTURE_REDO: 'capture.redo',
  CAPTURE_DELETE_SELECTION: 'capture.deleteSelection',
  CAPTURE_RETAKE: 'capture.retake',
  CAPTURE_OCR: 'capture.ocr',
  OVERLAY_ESCAPE: 'overlay.escape',

  /** 主窗 Command Omnibar */
  COMMAND_BAR_FOCUS: 'commandBar.focus',

  // code 窗（视图级）。没有键位的（资源管理器/搜索/问题）也在这里登记 id，
  // 免得命令 id 又散回各视图里去。
  CODE_OPEN_FILE: 'file.open',
  CODE_OPEN_FOLDER: 'file.openFolder',
  CODE_ADD_FOLDER: 'file.addFolder',
  CODE_SWITCH_WORKSPACE: 'workspace.switch',
  CODE_SAVE: 'file.save',
  CODE_CLOSE_TAB: 'file.closeTab',
  CODE_FIND: 'editor.find',
  CODE_FIND_REPLACE: 'editor.findReplace',
  CODE_PALETTE_COMMANDS: 'palette.commands',
  CODE_PALETTE_FILES: 'palette.files',
  CODE_TOGGLE_SIDEBAR: 'view.toggleSidebar',
  CODE_EXPLORER: 'view.explorer',
  CODE_SEARCH: 'view.search',
  CODE_SCM: 'view.scm',
  CODE_TERMINAL: 'view.terminal',
  CODE_PROBLEMS: 'view.problems',
  CODE_GIT_SEARCH: 'view.gitSearch',
  CODE_OPEN_SETTINGS: 'view.openSettings',

  // markdown（笔记）窗
  KNOWLEDGE_SAVE: 'knowledge.save',
  KNOWLEDGE_OPEN_FILE: 'knowledge.openFile',
  KNOWLEDGE_OPEN_FOLDER: 'knowledge.openFolder',
  KNOWLEDGE_NEW: 'knowledge.new',
  KNOWLEDGE_FIND: 'knowledge.find',
  KNOWLEDGE_FIND_REPLACE: 'knowledge.findReplace',
  KNOWLEDGE_PRINT: 'knowledge.print',
  KNOWLEDGE_QUICK_SWITCH: 'knowledge.quickSwitch',
  KNOWLEDGE_SEARCH: 'knowledge.search',
  KNOWLEDGE_MODE_LIVE: 'knowledge.modeLive',
  KNOWLEDGE_MODE_SOURCE: 'knowledge.modeSource',
  KNOWLEDGE_MODE_SPLIT: 'knowledge.modeSplit',
  KNOWLEDGE_MODE_TOGGLE: 'knowledge.modeToggle',
  KNOWLEDGE_TAB_NEW: 'knowledge.tabNew',
  KNOWLEDGE_TAB_CLOSE: 'knowledge.tabClose',
  KNOWLEDGE_TAB_REOPEN: 'knowledge.tabReopen',
  KNOWLEDGE_TAB_NEXT: 'knowledge.tabNext',
  KNOWLEDGE_TAB_PREV: 'knowledge.tabPrev',
  KNOWLEDGE_TAB_1: 'knowledge.tab1',
  KNOWLEDGE_TAB_2: 'knowledge.tab2',
  KNOWLEDGE_TAB_3: 'knowledge.tab3',
  KNOWLEDGE_TAB_4: 'knowledge.tab4',
  KNOWLEDGE_TAB_5: 'knowledge.tab5',
  KNOWLEDGE_TAB_6: 'knowledge.tab6',
  KNOWLEDGE_TAB_7: 'knowledge.tab7',
  KNOWLEDGE_TAB_8: 'knowledge.tab8',
  KNOWLEDGE_TAB_9: 'knowledge.tab9',
  KNOWLEDGE_HISTORY_BACK: 'knowledge.historyBack',
  KNOWLEDGE_HISTORY_FORWARD: 'knowledge.historyForward',
  KNOWLEDGE_FOCUS_TOGGLE: 'knowledge.focusToggle',
  KNOWLEDGE_FOCUS_EXIT: 'knowledge.focusExit',
  KNOWLEDGE_EXPORT_HTML: 'knowledge.exportHtml',
  KNOWLEDGE_COPY_MARKDOWN: 'knowledge.copyMarkdown',
  KNOWLEDGE_COPY_HTML: 'knowledge.copyHtml',

  // clipchamp（视频剪辑）窗
  CLIPCHAMP_UNDO: 'clipchamp.undo',
  CLIPCHAMP_REDO: 'clipchamp.redo',
  CLIPCHAMP_SAVE: 'clipchamp.save',
  CLIPCHAMP_TOGGLE_PLAY: 'clipchamp.togglePlay',
  CLIPCHAMP_SPLIT: 'clipchamp.split',
  CLIPCHAMP_REMOVE_SELECTED: 'clipchamp.removeSelected',
  CLIPCHAMP_EXIT_FULLSCREEN: 'clipchamp.exitFullscreen',

  // 通用（所有磁贴共用）：AI 助手对话坞
  AGENT_DOCK_TOGGLE: 'agent.dockToggle',
  /** Agent 聊：打开会话搜索（SessionSearch） */
  AGENT_FIND: 'agent.find',
  /** Agent 聊：新建会话（命令 id 沿用历史名，键位与测试不断链） */
  /** 「任务」另有其物：右栏「任务」面板里的自动化定义（定义 / 触发 / 执行记录） */
  AGENT_NEW_TASK: 'agent.newTask',
  /** Agent 聊：打开右栏「任务」面板（自动化任务域） */
  AGENT_OPEN_TASKS: 'agent.openTasks',
  /** Agent 聊：折叠 / 展开左侧栏 */
  AGENT_TOGGLE_SIDEBAR: 'agent.toggleSidebar',
  /** Agent 聊：折叠 / 展开右侧栏 */
  AGENT_TOGGLE_ASIDE: 'agent.toggleAside',
  /** Agent 聊：专注工作区（全宽文件 / 终端 / 浏览器） */
  AGENT_MAXIMIZE_ASIDE: 'agent.maximizeAside',

  // directive（编排工作区）
  DIRECTIVE_SAVE: 'directive.save',
  DIRECTIVE_VALIDATE: 'directive.validate',
  DIRECTIVE_UNDO: 'directive.undo',
  DIRECTIVE_REDO: 'directive.redo',

  // morph（PDF 标注）工具切换：一个工具一个 id，键位就是工具名首字母
  MORPH_TOOL_SELECT: 'morph.tool.select',
  MORPH_TOOL_TEXT: 'morph.tool.text',
  MORPH_TOOL_HIGHLIGHT: 'morph.tool.highlight',
  MORPH_TOOL_SHAPE: 'morph.tool.shape',
  MORPH_TOOL_STAMP: 'morph.tool.stamp',
  MORPH_TOOL_CROP: 'morph.tool.crop',
  MORPH_TOOL_ROTATE: 'morph.tool.rotate',

  // marketplace（磁贴商店）窗
  MARKETPLACE_FOCUS_SEARCH: 'marketplace.focusSearch',
  MARKETPLACE_MODE_BOOTH: 'marketplace.mode.booth',
  MARKETPLACE_MODE_NAVIGATE: 'marketplace.mode.navigate',
  MARKETPLACE_MODE_CUSTOMIZE: 'marketplace.mode.customize',
  MARKETPLACE_CLEAR_SEARCH: 'marketplace.clearSearch',

  // 编辑器内（tiptap / ProseMirror）。`EDITOR_*` 由我们接管（原 tiptap-ui 的 useHotkeys），
  // `NATIVE_EDITOR_*` 由扩展自身的 keymap 绑定，只登记不接管。
  EDITOR_AI_ASK: 'editor.aiAsk',
  EDITOR_COLOR_HIGHLIGHT: 'editor.colorHighlight',
  EDITOR_COLOR_TEXT: 'editor.colorText',
  EDITOR_COPY_ANCHOR_LINK: 'editor.copyAnchorLink',
  EDITOR_COPY_TO_CLIPBOARD: 'editor.copyToClipboard',
  EDITOR_DELETE_NODE: 'editor.deleteNode',
  EDITOR_DUPLICATE: 'editor.duplicate',
  EDITOR_EMOJI_TRIGGER: 'editor.emojiTrigger',
  EDITOR_IMAGE_ALIGN_LEFT: 'editor.imageAlignLeft',
  EDITOR_IMAGE_ALIGN_CENTER: 'editor.imageAlignCenter',
  EDITOR_IMAGE_ALIGN_RIGHT: 'editor.imageAlignRight',
  EDITOR_IMAGE_DOWNLOAD: 'editor.imageDownload',
  EDITOR_IMAGE_UPLOAD: 'editor.imageUpload',
  EDITOR_MENTION_TRIGGER: 'editor.mentionTrigger',
  EDITOR_MOVE_UP: 'editor.moveUp',
  EDITOR_MOVE_DOWN: 'editor.moveDown',
  EDITOR_RESET_FORMATTING: 'editor.resetFormatting',
  EDITOR_SLASH_TRIGGER: 'editor.slashTrigger',
  EDITOR_TEXT: 'editor.text',
  EDITOR_TEXT_ALIGN_LEFT: 'editor.textAlignLeft',
  EDITOR_TEXT_ALIGN_CENTER: 'editor.textAlignCenter',
  EDITOR_TEXT_ALIGN_RIGHT: 'editor.textAlignRight',
  EDITOR_TEXT_ALIGN_JUSTIFY: 'editor.textAlignJustify',

  NATIVE_EDITOR_BLOCKQUOTE: 'editor.blockquote',
  NATIVE_EDITOR_CODE_BLOCK: 'editor.codeBlock',
  NATIVE_EDITOR_BOLD: 'editor.bold',
  NATIVE_EDITOR_ITALIC: 'editor.italic',
  NATIVE_EDITOR_UNDERLINE: 'editor.underline',
  NATIVE_EDITOR_STRIKE: 'editor.strike',
  NATIVE_EDITOR_CODE: 'editor.code',
  NATIVE_EDITOR_SUPERSCRIPT: 'editor.superscript',
  NATIVE_EDITOR_SUBSCRIPT: 'editor.subscript',
  NATIVE_EDITOR_HEADING_1: 'editor.heading1',
  NATIVE_EDITOR_HEADING_2: 'editor.heading2',
  NATIVE_EDITOR_HEADING_3: 'editor.heading3',
  NATIVE_EDITOR_HEADING_4: 'editor.heading4',
  NATIVE_EDITOR_HEADING_5: 'editor.heading5',
  NATIVE_EDITOR_HEADING_6: 'editor.heading6',
  NATIVE_EDITOR_LIST_BULLET: 'editor.listBullet',
  NATIVE_EDITOR_LIST_ORDERED: 'editor.listOrdered',
  NATIVE_EDITOR_LIST_TASK: 'editor.listTask',
  NATIVE_EDITOR_UNDO: 'editor.undo',
  NATIVE_EDITOR_REDO: 'editor.redo'
} as const
