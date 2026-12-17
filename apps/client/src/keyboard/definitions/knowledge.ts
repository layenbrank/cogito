import { viewShortcut } from '@/keyboard/definitions/factory'
import { COMMAND } from '@/keyboard/definitions/ids'
import type { LocalShortcutDefinition } from '@/keyboard/types'

/* ─── markdown（笔记）窗（视图级） ─── */

/**
 * 笔记窗的编辑器是 contenteditable，Monaco 源码模式是 textarea —— 两个开关都要开，
 * 否则「在编辑器里按 Ctrl+S」会直接落到浏览器默认行为上。
 */
function noteShortcut(id: string, title: string, defaultBinding: string): LocalShortcutDefinition {
  return viewShortcut(id, title, defaultBinding, {
    allowInEditable: true,
    allowInFormTags: true
  })
}

export const KNOWLEDGE_SHORTCUTS: readonly LocalShortcutDefinition[] = [
  noteShortcut(COMMAND.KNOWLEDGE_SAVE, '笔记窗：保存', 'mod+s'),
  noteShortcut(COMMAND.KNOWLEDGE_OPEN_FILE, '笔记窗：打开文件', 'mod+o'),
  noteShortcut(COMMAND.KNOWLEDGE_NEW, '笔记窗：新建', 'mod+n'),
  noteShortcut(COMMAND.KNOWLEDGE_QUICK_SWITCH, '笔记窗：快速切换笔记', 'mod+p'),
  noteShortcut(COMMAND.KNOWLEDGE_SEARCH, '笔记窗：搜索全部笔记', 'mod+shift+f'),
  noteShortcut(COMMAND.KNOWLEDGE_FIND, '笔记窗：查找', 'mod+f'),
  noteShortcut(COMMAND.KNOWLEDGE_FIND_REPLACE, '笔记窗：查找并替换', 'mod+h'),
  noteShortcut(COMMAND.KNOWLEDGE_MODE_TOGGLE, '笔记窗：切换实时 / 源码', 'mod+alt+e'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_NEW, '笔记窗：新建标签', 'mod+t'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_CLOSE, '笔记窗：关闭标签', 'mod+w'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_REOPEN, '笔记窗：重开标签', 'mod+shift+t'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_NEXT, '笔记窗：下一个标签', 'mod+tab'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_PREV, '笔记窗：上一个标签', 'mod+shift+tab'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_1, '笔记窗：标签 1', 'mod+1'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_2, '笔记窗：标签 2', 'mod+2'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_3, '笔记窗：标签 3', 'mod+3'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_4, '笔记窗：标签 4', 'mod+4'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_5, '笔记窗：标签 5', 'mod+5'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_6, '笔记窗：标签 6', 'mod+6'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_7, '笔记窗：标签 7', 'mod+7'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_8, '笔记窗：标签 8', 'mod+8'),
  noteShortcut(COMMAND.KNOWLEDGE_TAB_9, '笔记窗：标签 9', 'mod+9'),
  noteShortcut(COMMAND.KNOWLEDGE_HISTORY_BACK, '笔记窗：后退', 'alt+left'),
  noteShortcut(COMMAND.KNOWLEDGE_HISTORY_FORWARD, '笔记窗：前进', 'alt+right'),
  noteShortcut(COMMAND.KNOWLEDGE_FOCUS_TOGGLE, '笔记窗：专注模式', 'f11'),
  noteShortcut(COMMAND.KNOWLEDGE_FOCUS_EXIT, '笔记窗：关闭查找 / 退出专注', 'escape')
]
