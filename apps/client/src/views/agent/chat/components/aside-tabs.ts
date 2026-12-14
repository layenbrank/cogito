/**
 * 右栏页签的**注册表**：一个页签 = 一条记录（id / 图标 / 文案 / 是否依赖桌面能力）。
 *
 * 以前这些散在 `aside.tsx` 的 `ASIDE_TABS` 与 `EMBEDDED_HIDDEN_TABS` 两处，
 * 新增页签要同时改数组与隐藏集合，漏一处就会在嵌套壳里递归开浏览器。
 * 现在「藏不藏」由记录自己的 `embedded: false` 表达，容器只负责遍历与边界回退。
 */
type AsideMode =
  | 'home'
  | 'plan'
  | 'tasks'
  | 'files'
  | 'knowledge'
  | 'skills'
  | 'prompts'
  | 'review'
  | 'history'
  | 'browser'
  | 'extensions'
  | 'terminal'

interface AsideTab {
  id: AsideMode
  icon: string
  label: string
  hint: string
  /** `false` = 依赖桌面 IPC，嵌套壳（Embedded）里隐藏并禁止切过去 */
  embedded?: false
}

/**
 * 页签定义即入口清单：图标 + 文案一起给出来，
 * 避免像以前那样只能靠两个无标题图标去猜它会打开什么。
 */
const ASIDE_TABS: readonly AsideTab[] = [
  { id: 'home', icon: 'lucide:layout-dashboard', label: '详情', hint: '会话与工作区概览' },
  { id: 'plan', icon: 'lucide:list-checks', label: '计划', hint: '本轮完整计划与确认执行' },
  {
    id: 'tasks',
    icon: 'lucide:calendar-clock',
    label: '任务',
    hint: '任务定义：创建、启停、立即执行与记录；执行会话按工作区落在侧栏',
    embedded: false
  },
  { id: 'files', icon: 'lucide:folder-tree', label: '文件', hint: '浏览工作区文件树并预览' },
  { id: 'knowledge', icon: 'lucide:library', label: '空间', hint: '浏览空间文档并引用到对话' },
  { id: 'skills', icon: 'lucide:wrench', label: '技能', hint: '按工作区所有文件夹识别的技能' },
  {
    id: 'prompts',
    icon: 'lucide:book-marked',
    label: '提示词',
    hint: '提示词库：新建、编辑模板与变量'
  },
  { id: 'review', icon: 'lucide:git-compare', label: '审阅', hint: '本地/远端改动、暂存与提交' },
  { id: 'history', icon: 'lucide:history', label: '历史', hint: '查看提交历史与每次改动' },
  {
    id: 'browser',
    icon: 'lucide:globe',
    label: '浏览器',
    hint: '内嵌浏览器，agent 可读取并操作',
    embedded: false
  },
  { id: 'extensions', icon: 'lucide:puzzle', label: '扩展', hint: 'MCP 与内置扩展开关' },
  {
    id: 'terminal',
    icon: 'lucide:terminal',
    label: '终端',
    hint: '在当前工作区打开 shell',
    embedded: false
  }
]

/** 该页签在嵌套壳里是否可用 */
function isAsideTabAvailable(tab: AsideTab, embedded: boolean): boolean {
  return !embedded || tab.embedded !== false
}

function findAsideTabs(embedded: boolean): readonly AsideTab[] {
  return embedded ? ASIDE_TABS.filter(tab => isAsideTabAvailable(tab, embedded)) : ASIDE_TABS
}

function isAsideModeAvailable(mode: AsideMode, embedded: boolean): boolean {
  if (!embedded) return true
  const tab = ASIDE_TABS.find(item => item.id === mode)
  return tab ? isAsideTabAvailable(tab, embedded) : true
}

export { ASIDE_TABS, findAsideTabs, isAsideModeAvailable }
export type { AsideMode, AsideTab }
