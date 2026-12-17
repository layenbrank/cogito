/**
 * 笔记工作区的命令表：标题栏应用菜单与快捷键都落到这里，键位在 `keyboard/definitions` 按 id 关联。
 */
import { toast } from 'sonner'
import { type Editor } from '@tiptap/react'

import { SHORTCUT_COMMAND } from '@/keyboard/definitions'
import { useCommands } from '@/keyboard/react'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useSurfaceStore } from '@/views/knowledge/surface/store.ts'
import { exportHtmlDocument, printDocument } from '@/views/knowledge/lib/export.ts'
import { serializeHtmlToMarkdown } from '@/views/knowledge/lib/serialize-markdown.ts'
import { t } from '@/views/knowledge/locale.ts'

const TAB_COMMAND_IDS = [
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_1,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_2,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_3,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_4,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_5,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_6,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_7,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_8,
  SHORTCUT_COMMAND.KNOWLEDGE_TAB_9
]

export function useKnowledgeCommands(input: {
  composerRef: { current: Editor | null }
  onSave: () => void | Promise<void>
  onOpenFile: () => void | Promise<void>
  onOpenFolder: () => void | Promise<void>
  onNew: () => void
  onNewTab: () => void
  onCloseTab: () => void
  onReopenTab: () => void
  onNextTab: () => void
  onPrevTab: () => void
  onSelectTabIndex: (index: number) => void
  onHistoryBack: () => void
  onHistoryForward: () => void
  onQuickSwitch: () => void
  onToggleFocus: () => void
  onExitFocus: () => void
  onFind: (withReplace: boolean) => void
}) {
  const { composerRef } = input

  const tabCommands = TAB_COMMAND_IDS.map(function (id, index) {
    return {
      id,
      title: `笔记：切到标签 ${index + 1}`,
      keywords: `tab ${index + 1}`,
      group: '标签页',
      run: function () {
        input.onSelectTabIndex(index)
      }
    }
  })

  useCommands([
    ...tabCommands,
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_TAB_NEW,
      title: '笔记：新建标签',
      keywords: 'new tab',
      group: '标签页',
      run: input.onNewTab
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_TAB_CLOSE,
      title: '笔记：关闭标签',
      keywords: 'close tab',
      group: '标签页',
      run: input.onCloseTab
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_TAB_REOPEN,
      title: '笔记：重开已关闭标签',
      keywords: 'reopen tab',
      group: '标签页',
      run: input.onReopenTab
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_TAB_NEXT,
      title: '笔记：下一个标签',
      keywords: 'next tab',
      group: '标签页',
      run: input.onNextTab
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_TAB_PREV,
      title: '笔记：上一个标签',
      keywords: 'previous tab',
      group: '标签页',
      run: input.onPrevTab
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_HISTORY_BACK,
      title: '笔记：后退',
      keywords: 'back history',
      group: '笔记',
      run: input.onHistoryBack
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_HISTORY_FORWARD,
      title: '笔记：前进',
      keywords: 'forward history',
      group: '笔记',
      run: input.onHistoryForward
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_SAVE,
      title: '笔记：保存',
      keywords: 'save',
      group: '笔记',
      run: input.onSave
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_OPEN_FILE,
      title: '笔记：打开文件…',
      keywords: 'open file',
      group: '笔记',
      run: input.onOpenFile
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_OPEN_FOLDER,
      title: '笔记：打开文件夹…',
      keywords: 'open folder workspace',
      group: '笔记',
      run: input.onOpenFolder
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_NEW,
      title: '笔记：新建',
      keywords: 'new',
      group: '笔记',
      run: input.onNew
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_QUICK_SWITCH,
      title: '笔记：快速切换',
      keywords: 'quick open switcher',
      group: '笔记',
      run: input.onQuickSwitch
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_SEARCH,
      title: '笔记：搜索全部笔记',
      keywords: 'search global',
      group: '笔记',
      run: function () {
        useSurfaceStore.getState().toOpen('wiki')
        window.dispatchEvent(new Event('knowledge:focus-search'))
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_FIND,
      title: '笔记：查找',
      keywords: 'find',
      group: '笔记',
      run: function () {
        input.onFind(false)
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_FIND_REPLACE,
      title: '笔记：查找并替换',
      keywords: 'replace',
      group: '笔记',
      run: function () {
        input.onFind(true)
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_PRINT,
      title: '笔记：打印',
      keywords: 'print',
      group: '笔记',
      run: function () {
        const state = useKnowledgeStore.getState()
        printDocument(
          state.activePath?.split(/[/\\]/).pop() ?? t('UNTITLED'),
          composerRef.current?.getHTML() ?? state.html
        )
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_MODE_LIVE,
      title: '笔记：实时预览',
      keywords: 'live preview',
      group: '笔记',
      run: function () {
        useKnowledgeStore.getState().toSetViewMode('live')
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_MODE_SOURCE,
      title: '笔记：源码模式',
      keywords: 'source',
      group: '笔记',
      run: function () {
        useKnowledgeStore.getState().toSetViewMode('source')
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_MODE_SPLIT,
      title: '笔记：分屏模式',
      keywords: 'split',
      group: '笔记',
      run: function () {
        useKnowledgeStore.getState().toSetViewMode('split')
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_MODE_TOGGLE,
      title: '笔记：切换实时 / 源码',
      keywords: 'toggle source live',
      group: '笔记',
      run: function () {
        const state = useKnowledgeStore.getState()
        state.toSetViewMode(state.viewMode === 'source' ? 'live' : 'source')
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_FOCUS_TOGGLE,
      title: '笔记：专注模式',
      keywords: 'focus',
      group: '笔记',
      run: input.onToggleFocus
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_FOCUS_EXIT,
      title: '笔记：关闭查找 / 退出专注',
      keywords: 'exit focus escape',
      group: '笔记',
      run: function () {
        const state = useKnowledgeStore.getState()
        if (state.isFindOpen) {
          state.toSetFindOpen(false)
          return
        }
        if (state.isFocusMode) input.onExitFocus()
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_EXPORT_HTML,
      title: '笔记：导出 HTML',
      keywords: 'export html',
      group: '笔记',
      run: function () {
        const state = useKnowledgeStore.getState()
        void exportHtmlDocument({
          activePath: state.activePath,
          html: composerRef.current?.getHTML() ?? state.html
        })
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_COPY_MARKDOWN,
      title: '笔记：复制 Markdown',
      keywords: 'copy markdown',
      group: '笔记',
      run: function () {
        const state = useKnowledgeStore.getState()
        const md = serializeHtmlToMarkdown(
          composerRef.current?.getHTML() ?? state.html,
          state.frontMatter
        )
        return navigator.clipboard.writeText(md).then(function () {
          toast.success(t('COPY_MD'))
        })
      }
    },
    {
      id: SHORTCUT_COMMAND.KNOWLEDGE_COPY_HTML,
      title: '笔记：复制 HTML',
      keywords: 'copy html',
      group: '笔记',
      run: function () {
        const htmlContent = composerRef.current?.getHTML() ?? useKnowledgeStore.getState().html
        return navigator.clipboard.writeText(htmlContent).then(function () {
          toast.success(t('COPY_HTML'))
        })
      }
    }
  ])
}
