/**
 * 一个浏览器标签页（tab 条里的一项）。
 *
 * 单独成文件是因为 `useSortable` 是 hook —— 不能写在 `tabs.map()` 的回调里。
 *
 * 两个尺寸上的取舍：
 * - 宽度交给**容器**的 grid 轨道：`auto-cols-[minmax(104px,240px)]` 就是
 *   `clamp(104px, 均分, 240px)`，标签自己不带任何宽度约束 ——
 *   1 个标签时长到 240、3 个在 600px 里各 200、6 个顶到 104 后由容器横向滚。
 *   （不用 `repeat(auto-fit, ...)`：它按容器宽推列数，标签一多就会换行，
 *   tab 条不能变成两行。）
 * - 关闭 / 「更多」都**绝对定位**、不参与宽度分配：曾经 `⋮` 常驻占位
 *   （`opacity-0` 也占 24px），每个 tab 右侧白扔一截宽度。
 *   **两者不能共位**：关闭按钮就在 tab 内部，hover 它等于 hover tab，
 *   早先给关闭写 `group-hover/tab:opacity-0` 等于让它把自己弄透明、点不到。
 *   所以关闭常显在最右，「更多」hover 时才出现在它左边，标题同时让位。
 */
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Icon } from '@iconify/react/offline'
import { Button } from '@cogito/design/components/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@cogito/design/components/dropdown-menu'
import { clsx } from 'clsx'

import type { BrowserTab } from '@/apis/browser'
import { formatTabTitle } from '@/features/browser/address'

interface AsideBrowserTabProps {
  tab: BrowserTab
  active: boolean
  menuOpen: boolean
  canCloseOthers: boolean
  onActivate: (label: string) => void
  onClose: (label: string) => void
  onDuplicate: (label: string) => void
  onCloseOthers: (label: string) => void
  onCloseAll: () => void
  onMenuOpenChange: (label: string, open: boolean) => void
  /**
   * 刚拖完：这次 click 是那次拖拽尾随的，不能当成「激活这个标签」。
   *
   * dnd-kit 不会替我们吞掉 pointerup 之后的 click，所以由调用方在
   * `onDragStart` / `onDragEnd` 之间置位。
   */
  isClickSuppressed: () => boolean
}

function AsideBrowserTab(props: AsideBrowserTabProps) {
  const { tab } = props
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.label
  })

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: transition ?? undefined
      }}
      className={clsx(
        // 宽度由容器的 grid 轨道决定（minmax(104, 240)），这里只负责内部排列
        'group/tab relative flex h-7 min-w-0 items-center rounded-lg',
        props.active ? 'bg-muted' : 'hover:bg-muted/60',
        isDragging ? 'z-10 shadow-sm opacity-60' : null
      )}
      {...attributes}
      {...listeners}
      role="tab"
      aria-selected={props.active}
      onContextMenu={function (event) {
        // 右键直接开菜单（菜单锚在右侧的 ⋮ 上，位置跟着 tab 走）
        event.preventDefault()
        props.onMenuOpenChange(tab.label, true)
      }}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        title={tab.url}
        className={clsx(
          // pr-7 给「关闭」留位；hover 时再让出「更多」那 24px（pr-14 = 4+24+4+24）
          'h-7 min-w-0 flex-1 justify-start gap-1.5 rounded-lg px-2.5 pr-7 text-xs transition-[padding] duration-150 group-hover/tab:pr-14',
          props.active ? 'text-foreground' : 'text-muted-foreground'
        )}
        onClick={function () {
          if (props.isClickSuppressed()) return
          props.onActivate(tab.label)
        }}>
        {/* `loaded=false`：上次会话恢复出来的标签，点开才真正建页面 */}
        {tab.loaded === false ? (
          <span
            aria-label="尚未加载"
            title="上次会话的标签，点开才创建页面"
            className="bg-muted-foreground/50 size-1.5 shrink-0 rounded-full"
          />
        ) : null}
        <span className="min-w-0 truncate">{formatTabTitle(tab.url, tab.title)}</span>
      </Button>

      {/*
       * 关闭按钮**常显**：它就在 tab 里，hover 它等于 hover tab，
       * 早先写的 `group-hover/tab:opacity-0` 会把它自己弄成透明。
       *
       * 颜色用 `--primary` 而不是 `muted-foreground`：后者在 `bg-muted` 的
       * 选中态上几乎看不见。hover 一并覆写 ghost 变体的 `hover:bg-accent` /
       * `hover:text-accent-foreground`，否则一 hover 反而变淡。
       */}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="关闭标签页"
        title="关闭"
        className="text-primary hover:bg-primary/10 hover:text-primary absolute top-0.5 right-1 size-6"
        onClick={function (event) {
          event.stopPropagation()
          props.onClose(tab.label)
        }}>
        <Icon
          icon="lucide:x"
          className="size-3.5"
        />
      </Button>

      <DropdownMenu
        open={props.menuOpen}
        onOpenChange={function (next) {
          props.onMenuOpenChange(tab.label, next)
        }}>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="标签页菜单"
              title="更多操作（也可右键标签）"
              // 不 hover 时既透明又不可点：它压在标题尾部，否则会截走本该「激活标签」的点击
              className="text-muted-foreground hover:text-foreground pointer-events-none absolute top-0.5 right-8 size-6 opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 aria-expanded:pointer-events-auto aria-expanded:opacity-100"
            />
          }>
          <Icon icon="lucide:ellipsis-vertical" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="w-44">
          <DropdownMenuItem
            onClick={function () {
              props.onMenuOpenChange(tab.label, false)
              props.onDuplicate(tab.label)
            }}>
            复制标签页
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!props.canCloseOthers}
            onClick={function () {
              props.onMenuOpenChange(tab.label, false)
              props.onCloseOthers(tab.label)
            }}>
            关闭其他标签页
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={function () {
              props.onMenuOpenChange(tab.label, false)
              props.onCloseAll()
            }}>
            关闭全部标签页
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export { AsideBrowserTab }
export type { AsideBrowserTabProps }
