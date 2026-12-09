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
import type { KeyboardEventHandler, PointerEventHandler } from 'react'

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
  /**
   * dnd-kit 给的是 `Function` 表，收窄成具体元素事件处理器才能单独取用：
   * 指针拖拽原样绑上，键盘拖拽则要往 `onKeyDown` 里让出 Enter（留给「激活标签」）。
   */
  const sortListeners = (listeners ?? {}) as {
    onPointerDown?: PointerEventHandler<HTMLDivElement>
    onKeyDown?: KeyboardEventHandler<HTMLDivElement>
  }

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: transition ?? undefined
      }}
      className={clsx(
        // 宽度由容器的 grid 轨道决定（minmax(104, 240)），这里只负责内部排列
        'group/tab relative flex h-7 min-w-0 items-center gap-1 rounded-lg pr-1 pl-2.5',
        props.active ? 'bg-muted' : 'hover:bg-muted/60',
        // 拖动时**只留原地一个半透明占位**：真正跟手的是 `DragOverlay` 渲染的副本。
        // 不能让源节点自己 `z-10` 飘起来 —— 它还在 grid 流里，会盖住相邻标签，
        // 两边的 × 叠在一起（截图里那两个叉就是这么来的）。
        isDragging ? 'opacity-40' : null
      )}
      {...attributes}
      role="tab"
      aria-selected={props.active}
      title={tab.url}
      onPointerDown={sortListeners.onPointerDown}
      onClick={function () {
        if (props.isClickSuppressed()) return
        props.onActivate(tab.label)
      }}
      onKeyDown={function (event) {
        // Enter 激活；Space 让给 dnd-kit 起拖（KeyboardSensor 的默认键位）
        if (event.key === 'Enter') {
          event.preventDefault()
          if (props.isClickSuppressed()) return
          props.onActivate(tab.label)
          return
        }
        sortListeners.onKeyDown?.(event)
      }}
      onContextMenu={function (event) {
        event.preventDefault()
        props.onMenuOpenChange(tab.label, true)
      }}>
      {/* `loaded=false`：上次会话恢复出来的标签，点开才真正建页面 */}
      {tab.loaded === false ? (
        <span
          aria-label="尚未加载"
          title="上次会话的标签，点开才创建页面"
          className="bg-muted-foreground/50 size-1.5 shrink-0 rounded-full"
        />
      ) : null}
      <span
        className={clsx(
          'min-w-0 flex-1 truncate text-xs',
          props.active ? 'text-foreground' : 'text-muted-foreground'
        )}>
        {formatTabTitle(tab.url, tab.title)}
      </span>

      {/*
       * 整个 tab 里**只有这一个真按钮**。
       *
       * 之前标题也是 Button、右边还有一颗 ⋮，三个 ghost 按钮各带一层 hover 底色，
       * 鼠标进去会同时出现「tab 底色 + 标题底块 + 图标底块」，看起来像三个控件拼的。
       * 现在标题是纯文本，激活交给容器（role="tab" 本身可点）。
       *
       * 关闭按钮的三态必须肉眼可分：
       * - 常态：淡红描边图标，安静但认得出是「关闭」
       * - hover：**实心红底 + 白色图标**，翻色而不是只调透明度
       * - 按下：底色沉一档（`--destructive-active`）
       * 只有指针真落在这一颗 24px 按钮上才会翻色，滑过标签别处不会闪。
       *
       * `dark:` 那两句不是冗余：ghost 变体自带 `dark:hover:bg-muted/50`，
       * 不带 dark 前缀的 `hover:bg-destructive` 压不住它，深色模式下会变回灰底。
       */}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="关闭标签页"
        title="关闭"
        className="text-destructive/70 hover:bg-destructive hover:text-destructive-foreground active:bg-destructive-active active:text-destructive-foreground dark:hover:bg-destructive size-6 shrink-0"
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
        {/*
         * 零宽锚点：菜单本来就由右键触发（`onContextMenu` 置位），
         * 这里只需要一个定位参照，不必再渲染一颗看得见、可 hover 的按钮。
         */}
        <DropdownMenuTrigger
          nativeButton={false}
          render={
            <span
              aria-hidden
              tabIndex={-1}
              className="pointer-events-none absolute inset-y-0 right-0 w-0"
            />
          }
        />
        <DropdownMenuContent
          align="end"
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

interface AsideBrowserTabOverlayProps {
  tab: BrowserTab
}

/**
 * 拖拽时跟着指针走的副本（交给 `DragOverlay`）。
 *
 * 尺寸由 `DragOverlay` 按源节点 rect 铺满，所以这里只管 `h-full w-full`。
 * 视觉上要比真标签「浮起来」：不透明 + 阴影 + 一圈描边，与原地那个
 * 半透明占位形成对比，用户能看清「我拿着的」和「它原本在的」是两回事。
 */
function AsideBrowserTabOverlay(props: AsideBrowserTabOverlayProps) {
  return (
    <div className="bg-muted ring-border flex h-full w-full cursor-grabbing items-center gap-1 rounded-lg pr-1 pl-2.5 shadow-lg ring-1">
      <span className="text-foreground min-w-0 flex-1 truncate text-xs">
        {formatTabTitle(props.tab.url, props.tab.title)}
      </span>
      <span className="text-destructive/70 flex size-6 shrink-0 items-center justify-center">
        <Icon
          icon="lucide:x"
          className="size-3.5"
        />
      </span>
    </div>
  )
}

export { AsideBrowserTab, AsideBrowserTabOverlay }
export type { AsideBrowserTabProps, AsideBrowserTabOverlayProps }
