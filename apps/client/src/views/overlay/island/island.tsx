/**
 * 浮层搜索灵动岛（iOS 灵动岛式）。
 *
 * 三态：
 * - 自由态：正圆，随便放；
 * - 贴边态：吸附在屏幕边上，只露出一小截（半圆）；
 * - 展开态：横向搜索条 + 结果面板（复用 `useCommandSearch`，与 Overview 操作栏同一套）。
 *
 * 展开不改岛的位置（`point` 始终是圆的位置）：往哪边长、`transform-origin` 落在哪条边，
 * 由 `resolveExpansionAnchor` 按两侧剩余空间算 —— 靠右就往左长、贴底就往上长，
 * 收起时圆原样回到贴边位置。向上长时整列倒序，搜索条仍贴着岛，结果区朝上铺开。
 *
 * 拖拽期间必须铺一层全屏 `data-region="false"` 遮罩：`through` 的 worker 每 50ms
 * 按上报矩形设置 `ignore_cursor_events`，指针一离开岛就被判成「穿透」，拖动会当场中断。
 */
import { Icon } from '@iconify/react/offline'
import { Input } from '@cogito/design/components/input'
import { useClickOutside } from '@reactuses/core'
import { listen } from '@tauri-apps/api/event'
import { cn } from 'cn'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { ContextMenu, useContextMenu } from '@/components/contextmenu'
import { MIN_QUERY_LENGTH } from '@/features/command-bar/providers/files'
import { ResultsSurface } from '@/features/command-bar/results'
import type { Hit } from '@/features/command-bar/types'
import { useCommandSearch } from '@/features/command-bar/use-command-search.ts'
import { canUseTauriIpc } from '@/features/window/shell-mode'
import {
  ensurePersist,
  findPref,
  patchPref,
  PREF_CHANGED,
  reloadPref
} from '@/features/persist'
import type { SearchIslandEdge, SearchIslandPref } from '@/features/persist/types'
import { useIsomorphicLayoutEffect } from '@/hooks/use-isomorphic-layout-effect'
import {
  clampIslandPoint,
  findCollapseOrigin,
  findIslandOrientation,
  findNearestEdge,
  fromRatio,
  resolveDockPoint,
  resolveExpansionAnchor,
  toRatio,
  type IslandPoint
} from '@/views/overlay/island/island-geometry.ts'
import { findHitMenuItems } from '@/views/overlay/island/island-hit-menu.tsx'
import { IslandMark } from '@/views/overlay/island/island-mark.tsx'

/**
 * 收起时是正圆。展开后的搜索条与它对齐（同一高度），
 * 结果从这条的下方（向上增长时是上方）长出来，而不是再套一个更高的表单输入框。
 */
const BUBBLE = 40
/**
 * 收起态的底色：深色金属径向渐变，纯 CSS。
 *
 * 参数照 `public/cogito-brand.svg` 的底板（radialGradient `pg`：cx 48% / cy 36% / r 72%）。
 * 之前这层画在 SVG 里当底板，现在把「底色」交回 CSS，SVG 只负责被描写出来的字形。
 */
const BUBBLE_SKIN =
  'bg-[radial-gradient(72%_72%_at_48%_36%,#3E4653_0%,#353C47_35%,#2A3039_70%,#1C2129_100%)] text-white/90 border border-white/10'

/** 展开宽度上限：要装得下「文件名 + 所在目录」，340 太窄会大量截断 */
const SURFACE_MAX_WIDTH = 460
/** 结果区的至高（与 `results.tsx` 的 max-h 对齐，用于展开时夹在屏内） */
const RESULTS_MAX_HEIGHT = 420
/** 移动超过这个距离才算拖拽，否则按点击处理 */
const DRAG_THRESHOLD = 4
/**
 * 收起动画时长：必须与下面 `MORPH` 里的 duration 一致。
 * 动画没跑完就卸内容，高度会瞬间塌成一条横条。
 */
const COLLAPSE_MS = 280
/**
 * 列表收起的留影时长：必须 ≥ `MORPH` 的 duration，
 * 否则外框还没缩完内容就没了，高度会当场拍平。
 */
const LIST_COLLAPSE_MS = 280
/**
 * 形变过渡：几何 + 悬停缩放**必须写在同一条** transition 里。
 *
 * 两条 `transition-*` 工具类会被 tailwind-merge 判成同组、只留后一条，
 * 结果是悬停缩放、几何形变里总有一个不动。
 *
 * 这里**不加** `motion-reduce:transition-none`：本机 `SPI_GETCLIENTAREAANIMATION=0`，
 * Chromium 报 `prefers-reduced-motion: reduce`，加上这条就变成硬切。
 * 尺寸/位置变化是**状态指示**（面板从哪长出来、收回到哪），瞬切比缓动更让人失焦；
 * 装饰性动效（logo 描写、悬停缩放）该退化的照旧退化。
 */
const MORPH =
  'transition-[left,top,bottom,width,max-height,border-radius,border-color,box-shadow,scale] duration-[280ms] ease-[cubic-bezier(0.4,0,0.2,1)]'

const BUBBLE_SIZE = { width: BUBBLE, height: BUBBLE }

/**
 * 公共浮层菜单的根节点选择器（`ContextMenu` 的 `.contextmenu-surface` 不是 CSS Module，类名稳定）。
 *
 * 为什么需要它：右键菜单 Portal 到 `document.body`，对岛而言是「外部」。不挡住的话，
 * 菜单一弹出来岛的 blur / click-outside 就会把岛收起 —— 菜单悬在空浮层上，选完也没地方看结果。
 */
const CONTEXT_MENU_SELECTOR = '.contextmenu-surface'

function isContextMenuOpen(): boolean {
  return document.querySelector(CONTEXT_MENU_SELECTOR) !== null
}

/**
 * 展开后整列尺寸：窄屏时按屏宽收窄，但不少于 260。
 * 高度 = 搜索条（与收起圆同高）+ 结果区；**没命中时不给结果区高度** ——
 * 岛按「有东西才长成面板」演进（iOS 的 compact → expanded），展开锚点也照真实高度选方向。
 */
function findSurfaceSize(
  viewport: { width: number },
  hasHits = true
): { width: number; height: number } {
  return {
    width: Math.min(SURFACE_MAX_WIDTH, Math.max(260, viewport.width - 24)),
    height: BUBBLE + (hasHits ? RESULTS_MAX_HEIGHT : 0)
  }
}
interface DragSession {
  pointerId: number
  offsetX: number
  offsetY: number
  hasMoved: boolean
}

function SearchIsland() {
  const islandRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragSession | null>(null)
  /** 失焦收起要看「这次 blur 是不是点在岛内」——指针按下/抬起夹一下即可 */
  const isPointerInsideRef = useRef(false)
  const [pref, setPref] = useState<SearchIslandPref | null>(null)
  const [point, setPoint] = useState<IslandPoint>({ x: 0, y: 0 })
  const [edge, setEdge] = useState<SearchIslandEdge | null>(null)
  const [isExpanded, setExpanded] = useState(false)
  /** 收起动画进行中：布局仍按展开态排，只让外框缩回去（内容随外框被裁掉） */
  const [isClosing, setClosing] = useState(false)
  const [isDragging, setDragging] = useState(false)
  const [viewport, setViewport] = useState(function () {
    return { width: window.innerWidth, height: window.innerHeight }
  })

  const search = useCommandSearch({
    // 灵动岛是「Everything 式」主搜索框：文件多列几条（后端 limit 会 clamp 到 50）
    fileLimit: 20,
    // 空输入只要输入框：不产出命令 / 最近项，避免一展开就弹出「截屏」「聚焦命令栏」
    minQueryLength: 1,
    onEscape: function () {
      if (!isExpanded) return false
      collapse()
      return true
    }
  })
  const inputRef = search.inputRef
  /** 命中行右键菜单：overlay 是独立窗口，`ContextMenu.Host` 必须在本组件里挂一份 */
  const menu = useContextMenu()
  /** 有命中才长成「面板」；没命中就只是一条搜索框（iOS 的 compact → expanded） */
  const hasHits = search.hits.length > 0

  /**
   * 列表留影：命中清空的那一帧如果直接卸载，折叠动画就**没元素可折**（硬切）。
   * 这里多留一份旧命中，让列表自己折下去，折完再卸载。
   */
  const [heldHits, setHeldHits] = useState<Hit[]>([])
  useEffect(
    function () {
      if (hasHits) {
        setHeldHits(search.hits)
        return
      }
      if (!isExpanded || heldHits.length === 0) return
      const timer = window.setTimeout(function () {
        setHeldHits([])
      }, LIST_COLLAPSE_MS)
      return function () {
        window.clearTimeout(timer)
      }
    },
    [hasHits, isExpanded, search.hits, heldHits.length]
  )

  /** 渲染用的命中：命中清空后仍用留影撑到折叠动画结束 */
  const listHits = hasHits ? search.hits : heldHits

  /**
   * 面板按「带列表」的尺寸算：留影期间也要留着高度，
   * 否则 `max-height` 会从 460 直接倒到 40，内容还没开始折就被裁掉了。
   */
  const showsList = listHits.length > 0
  /** 收合时同步关掉搜索面（`search` 每次渲染都是新对象，用 ref 避开依赖抖动） */
  const closeSearchRef = useRef(search.close)
  useIsomorphicLayoutEffect(function () {
    closeSearchRef.current = search.close
  })

  // 首次读偏好：位置存的是相对坐标，换分辨率也不会跑出屏幕
  useEffect(
    function () {
      let cancelled = false
      void ensurePersist()
        .then(function () {
          if (cancelled) return
          applyPref(findPref('overlay').searchIsland)
        })
        .catch(function (error) {
          console.warn('[island] 读取灵动岛偏好失败:', error)
        })
      return function () {
        cancelled = true
      }
    },
    []
  )

  // 设置窗里改开关 / 位置：本窗口的 persist cache 不会自己更新，靠广播 + 重读磁盘
  useEffect(
    function () {
      // 嵌套壳 / 无 IPC 环境没有命令通道，`listen` 会直接抛错，别让它带崩整个岛
      if (!canUseTauriIpc()) return
      let cancelled = false
      let unlisten: (() => void) | null = null
      try {
        void listen<{ namespace: string }>(PREF_CHANGED, function (event) {
          if (event.payload.namespace !== 'overlay') return
          void reloadPref('overlay')
            .then(function (next) {
              if (cancelled) return
              applyPref(next.searchIsland)
            })
            .catch(function (error: unknown) {
              console.warn('[island] 同步灵动岛偏好失败:', error)
            })
        }).then(function (stop) {
          if (cancelled) stop()
          else unlisten = stop
        })
      } catch (error) {
        console.warn('[island] 订阅偏好广播失败:', error)
      }
      return function () {
        cancelled = true
        unlisten?.()
      }
    },
    []
  )

  useEffect(function () {
    function onResize() {
      setViewport({ width: window.innerWidth, height: window.innerHeight })
    }
    window.addEventListener('resize', onResize)
    return function () {
      window.removeEventListener('resize', onResize)
    }
  }, [])

  // 展开后聚焦输入（Input 只在展开态挂载，得等下一次提交）
  useEffect(
    function () {
      if (!isExpanded) return
      const frame = window.requestAnimationFrame(function () {
        inputRef.current?.focus()
      })
      return function () {
        window.cancelAnimationFrame(frame)
      }
    },
    [isExpanded, inputRef]
  )

  // 收起动画结束后再关搜索面 / 切成圆形：卸得太早会让高度瞬间塌到 40，
  // 外框就只剩一条扁横条横向收缩，看起来像内容被「从右往左」扫掉。
  useEffect(
    function () {
      if (isExpanded || !isClosing) return
      const timer = window.setTimeout(function () {
        setClosing(false)
        closeSearchRef.current()
      }, COLLAPSE_MS)
      return function () {
        window.clearTimeout(timer)
      }
    },
    [isExpanded, isClosing]
  )

  useClickOutside(islandRef, function () {
    if (dragRef.current) return
    // 菜单开着时的点击落在 body 上，不算「点岛外」
    if (isContextMenuOpen()) return
    collapse()
  })

  async function persist(patch: Partial<SearchIslandPref>) {
    const current = findPref('overlay').searchIsland
    const next = { ...current, ...patch }
    setPref(next)
    try {
      await patchPref('overlay', { searchIsland: next })
    } catch (error) {
      console.warn('[island] 保存灵动岛位置失败:', error)
    }
  }

  /** 套用一份偏好：位置按相对坐标重算，关掉时顺手收起（否则展开面板会留在屏上） */
  function applyPref(next: SearchIslandPref) {
    const size = { width: window.innerWidth, height: window.innerHeight }
    const saved = clampIslandPoint(fromRatio(next.ratioX, next.ratioY, size), BUBBLE_SIZE, size)
    setPref(next)
    setEdge(next.edge)
    setPoint(next.edge ? resolveDockPoint(next.edge, saved, BUBBLE_SIZE, size) : saved)
    if (!next.enabled) {
      setExpanded(false)
      setClosing(false)
    }
  }

  function expand() {
    // 位置不动：往哪边长、形变中心在哪条边，由渲染时的 resolveExpansionAnchor 按剩余空间算
    setClosing(false)
    setExpanded(true)
  }

  /** 收起：只改「目标尺寸」，布局延后到动画结束再换（见上面那个 effect） */
  function collapse() {
    if (!isExpanded) return
    setExpanded(false)
    setClosing(true)
  }

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || isExpanded) return
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - point.x,
      offsetY: event.clientY - point.y,
      hasMoved: false
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const nextX = event.clientX - drag.offsetX
    const nextY = event.clientY - drag.offsetY
    if (!drag.hasMoved) {
      const isFarEnough =
        Math.abs(nextX - point.x) >= DRAG_THRESHOLD || Math.abs(nextY - point.y) >= DRAG_THRESHOLD
      if (!isFarEnough) return
      drag.hasMoved = true
    }
    // 拖动中允许跟着指针出屏一点，松手再夹 / 吸附
    setPoint({ x: nextX, y: nextY })
    if (edge) setEdge(null)
  }

  function onPointerCancel(event: React.PointerEvent<HTMLDivElement>) {
    if (dragRef.current?.pointerId !== event.pointerId) return
    // 指针被系统夺走（滚轮接管 / 手势取消）时不能再按「松手等于点击」处理
    dragRef.current = null
    setDragging(false)
  }

  function onPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)

    if (!drag.hasMoved) {
      expand()
      return
    }

    const snapped = findNearestEdge(point, BUBBLE_SIZE, viewport)
    const nextPoint = snapped
      ? resolveDockPoint(snapped, point, BUBBLE_SIZE, viewport)
      : clampIslandPoint(point, BUBBLE_SIZE, viewport)
    setEdge(snapped)
    setPoint(nextPoint)

    const ratio = toRatio(nextPoint, viewport)
    void persist({ edge: snapped, ratioX: ratio.ratioX, ratioY: ratio.ratioY })
  }

  /** 复制文本：overlay 与主窗同源，`navigator.clipboard` 可用（与代码窗右键菜单同一套） */
  function copyText(text: string, label: string) {
    void navigator.clipboard.writeText(text).then(
      function () {
        toast.success(`已复制${label}`)
      },
      function () {
        toast.error('复制失败')
      }
    )
  }

  /** 命中行右键：交给公共浮层菜单，动作跑完统一收起岛 */
  function onHitContextMenu(hit: Hit, event: React.MouseEvent) {
    event.preventDefault()
    const items = findHitMenuItems(hit, {
      onOpen: function () {
        void search.activateHit(hit).finally(collapse)
      },
      onReveal: hit.reveal
        ? function () {
            void search.activateHit(hit, true).finally(collapse)
          }
        : undefined,
      onCopy: copyText
    })
    menu.present({ x: event.clientX, y: event.clientY, items })
  }

  if (!pref?.enabled) return null

  const orientation = findIslandOrientation(edge)
  const surfaceSize = findSurfaceSize(viewport, showsList)
  /** 展开锚点：面板往空间大的一侧长，形变中心落在岛所在的那条边（岛本身不移动） */
  const expansion = resolveExpansionAnchor(point, BUBBLE_SIZE, surfaceSize, viewport)
  /** 往上长时整列倒序：搜索条仍贴着岛，结果区朝上铺开 */
  const growsUp = expansion.originY === 'bottom'
  /** 收起态的纵向定位：与展开同一根轴（向上长就钉 bottom），插值时才不会跳 */
  const bubbleVertical = growsUp
    ? { bottom: viewport.height - (point.y + BUBBLE) }
    : { top: point.y }
  /** 收起动画期间仍按展开态排版：只有外框同时在收缩 */
  const keepsLayout = isExpanded || isClosing
  /** 搜索框里的小放大镜（展开态才用到；收起态圆内是品牌 logo） */
  const searchGlyph = (
    <Icon
      icon="lucide:search"
      className="text-muted-foreground animate-in fade-in-0 size-3.5 shrink-0 duration-200 motion-reduce:animate-none"
      aria-hidden
    />
  )

  return (
    <>
      <div
        ref={islandRef}
        data-region="false"
        data-orientation={orientation}
        className={cn(
          // iOS 观感：收起是正圆 / 只有搜索框是胶囊 / 出列表是卡片（16px）+ 分层投影
          'fixed z-40 flex',
          keepsLayout
            ? // 展开：搜索条 + 结果面板合成一列，不能再用绝对定位（会露缝、圆角打架）
              // 外层用 popover 实底 + 细描边：搜索框是**它里面的输入区**，不是一块浮在上面的灰条。
              // 边用真实 `border`（`ring-*` 是 box-shadow，属投影伪装的边）；
              // 投影只管「层次感」—— 浮层贴在桌面/应用之上，不抬起来会看着像贴在下面的内容里。
              // 聚焦不再叠任何描边，焦点交给输入框光标。
              cn(
                'bg-popover text-popover-foreground overflow-hidden border border-border/60 shadow-[0_18px_48px_-20px_rgb(0_0_0/0.38),0_1px_3px_rgb(0_0_0/0.12)]',
                // 只有一条搜索框时是胶囊（40 高 → 20 正好半圆）；出列表收成 16 的卡片圆角。
                // 两边都用具体像素：`rounded-full` 在 v4 里是 `calc(infinity * 1px)`，
                // 插值时会当成不可插值，形变一开始圆角就直接跳过去。
                hasHits ? 'rounded-[16px]' : 'rounded-[20px]',
                growsUp ? 'flex-col-reverse' : 'flex-col'
              )
            : // 收起：圆就是品牌底（底色在 CSS 里），SVG 只画字形
              cn(
                // 40×40 + 20px = 正圆，并且能和展开态的 20 / 16 连续插值
                'cursor-grab items-center justify-center overflow-hidden rounded-[20px]',
                // 静静躺着也要有点浮起感（深色圆贴在浅色背景上会发扁），悬停再抬一层
                'shadow-[0_8px_20px_-8px_rgb(0_0_0/0.45)]',
                BUBBLE_SKIN,
                // 悬停/按下/键盘聚焦都要有反馈：以前只有 cursor 变化，看不出这东西能点
                // 反馈 = 缩放 + 描边变色 + 投影抬升（抬升是层次，不是伪装的边）
                !isDragging &&
                  'hover:scale-[1.04] hover:border-white/25 hover:shadow-[0_16px_36px_-16px_rgb(0_0_0/0.5),0_2px_6px_rgb(0_0_0/0.18)] active:scale-95 focus-visible:scale-[1.04] focus-visible:border-ring focus-visible:outline-none'
              ),
          isDragging && 'cursor-grabbing shadow-[0_24px_60px_-18px_rgb(0_0_0/0.45)]',
          // 拖拽时关掉过渡：跟手才没有延迟感
          !isDragging && MORPH
        )}
        title={isExpanded ? undefined : '搜索（拖动可停靠到屏幕边缘）'}
        style={
          isExpanded
            ? {
                left: expansion.left,
                ...expansion.vertical,
                width: surfaceSize.width,
                maxHeight: expansion.maxHeight,
                transformOrigin: `${expansion.originX} ${expansion.originY}`
              }
            : // 收起用 max-height（与展开态同一个属性）才能插值；直接给 height 会从 auto 硬切
              {
                left: point.x,
                ...bubbleVertical,
                width: BUBBLE,
                maxHeight: BUBBLE,
                transformOrigin: findCollapseOrigin(edge)
              }
        }
        role={isExpanded ? undefined : 'button'}
        tabIndex={isExpanded ? undefined : 0}
        aria-label={isExpanded ? undefined : '打开搜索'}
        onPointerDownCapture={function () {
          isPointerInsideRef.current = true
        }}
        onPointerUpCapture={function () {
          // 让这次点击触发的 blur 先读到「指针在岛内」，再复位
          window.setTimeout(function () {
            isPointerInsideRef.current = false
          }, 0)
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onBlur={function (event) {
          if (!isExpanded) return
          const next = event.relatedTarget
          if (next instanceof Node && event.currentTarget.contains(next)) return
          // 点在岛内（点结果行 / 过滤器）引起的 blur 不算失焦
          if (isPointerInsideRef.current) return
          // 菜单拿到焦点也会把输入框挤失焦，但这不是「离开岛」
          if (isContextMenuOpen()) return
          collapse()
        }}
        onKeyDown={
          isExpanded
            ? undefined
            : function (event) {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                expand()
              }
        }>
        <div
          className={cn(
            'flex shrink-0 items-center',
            // 收起态圆 40×40；展开态搜索条同高，文字直接落在岛上，不再内嵌一条更高的圆角输入框
            keepsLayout ? 'h-10 gap-2 px-3' : 'size-10 justify-center'
          )}>
          {keepsLayout ? (
            <>
              {searchGlyph}
              <Input
                ref={inputRef}
                value={search.keyword}
                onChange={function (event) {
                  search.changeKeyword(event.target.value)
                }}
                onKeyDown={search.onKeyDown}
                onFocus={function () {
                  search.openSurface()
                }}
                placeholder="搜索文件、磁贴或网址…"
                title="支持 Everything 语法：ext:rs path:src size:>10mb dm:today !排除 *通配"
                aria-label="灵动岛搜索"
                aria-autocomplete="list"
                aria-expanded={search.isOpen}
                className="h-10 min-w-0 flex-1 border-0 bg-transparent px-0 text-[13px] leading-none shadow-none focus-visible:border-transparent focus-visible:ring-0 md:text-[13px] dark:bg-transparent"
              />
              {/* 有输入但没命中 / 还在查盘：条形右端给一句状态，否则看起来像「没反应」 */}
              {search.trimmed.length >= MIN_QUERY_LENGTH && !hasHits && listHits.length === 0 ? (
                <span className="text-muted-foreground/80 shrink-0 text-[11px] leading-none">
                  {search.isSearching ? '搜索中…' : '无匹配'}
                </span>
              ) : null}
            </>
          ) : (
            // 收起态的圆**就是** logo：铺满整个圆（底板自带圆形裁剪），不再套白边
            <span className="block size-full">
              <IslandMark />
            </span>
          )}
        </div>

        {keepsLayout ? (
          // 列表的展开 / 收起靠 grid-rows 折叠（对「内容高度」插值），比 max-height 准：
          // max-height 从上限插到 0 时，前 90% 的过渡里高度都停在内容高，看起来就是硬切。
          // 容器必须常驻（展开态就挂），否则命中一来元素是新建的，没有起始值 → 照样硬切。
          <div
            className={cn(
              'grid shrink-0 overflow-hidden transition-[grid-template-rows] duration-[280ms] ease-[cubic-bezier(0.4,0,0.2,1)]',
              hasHits ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
            )}>
            {/* 分隔线放在会折叠的这一层：放外层的话 0 高时仍会画出一道 1px */}
            <div
              className={cn(
                'border-border/50 min-h-0 overflow-hidden',
                // 内容随折叠一起淡入淡出：光靠裁切会让行「啪」地出现 / 消失
                'transition-[opacity] duration-200 ease-out',
                hasHits ? 'opacity-100' : 'opacity-0',
                growsUp ? 'border-b' : 'border-t'
              )}>
              {listHits.length > 0 ? (
                <ResultsSurface
                  hits={listHits}
                  navigation={search.navigation}
                  filter={search.filter}
                  isOpen
                  placement="inline"
                  variant="island"
                  onContextMenu={onHitContextMenu}
                  onFilter={search.changeFilter}
                  onNavigate={search.setNavigation}
                  onSelect={function (hit) {
                    void search.activateHit(hit)
                  }}
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* 拖拽罩：拖出岛的范围仍要占住整个窗口，否则 through 会判穿透中断拖动 */}
      {isDragging ? (
        <div
          data-region="false"
          className="fixed inset-0 z-30"
          aria-hidden
        />
      ) : null}

      {/* 右键菜单宿主：overlay 窗口独立于主窗，主窗挂的那份够不着这里 */}
      <ContextMenu.Host />
    </>
  )
}

export { SearchIsland }
