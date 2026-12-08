import type Konva from 'konva'
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction
} from 'react'
import { v4 as UUID } from 'uuid'

import type { AnnotationHandle } from '@/features/capture/components/annotation'
import { type GraphicsEnum, type GraphicsProps } from '@/features/capture/components/graphics'
import {
  MIN_DRAG_PX,
  MULTI_POINT_GRAPHICS,
  POINT_SHAPES,
  RATIO_GRAPHICS,
  clampPointToSelection,
  constrainRatioPoint,
  constrainRatioRect,
  type Point
} from '@/features/capture/capture-selection'
import { makeHoverProbe, type HoverProbe } from '@/features/capture/hover-probe'
import {
  buildRegionIndex,
  findHoverStack,
  hasRealCandidate,
  stepGroup,
  stepLevel,
  type CaptureRegion,
  type HoverStack,
  type RegionIndex
} from '@/features/capture/region'

type StageEvent = Konva.KonvaEventObject<MouseEvent>
type Phase = 'selecting' | 'annotating' | 'editing'
type Selection = (Point & { w: number; h: number }) | null
type UpdateHover = (pt: Point, keepIndex: boolean) => void

interface UseCaptureStageOptions {
  phase: Phase
  graphics: GraphicsEnum | null
  annotations: GraphicsProps[]
  selection: Selection
  color: string
  thickness: number
  filled: boolean
  opacity: number
  fontSize: number
  isWindowDetect: boolean
  /** 元素级吸附（UI Automation）；关闭时只用窗口/子控件矩形 */
  isElementDetect: boolean
  /** 查询光标下的元素链；失败返回空数组 */
  probeElements?: (x: number, y: number) => Promise<CaptureRegion[]>
  annotationRef: RefObject<AnnotationHandle | null>
  onUpdateAnnotations: Dispatch<SetStateAction<GraphicsProps[]>>
  onUpdateSelection: Dispatch<SetStateAction<Selection>>
  onUpdatePhase: (phase: Phase) => void
  commitHistory: (next: GraphicsProps[], selectedIDs?: string[]) => void
  /** 框选拖拽开始/结束（用于框选时隐藏放大镜等浮层） */
  onDraggingChange?: (dragging: boolean) => void
  /** 新建（单发工具）图形完成后的回调：上层据此自动选中刚画好的图形 */
  onCreated?: (id: string) => void
}

interface CaptureStageApi {
  regionsRef: RefObject<CaptureRegion[]>
  /** 当前悬停候选的描述（控件类型 / 窗口标题），给尺寸角标用 */
  hoverLabel: string
  /** 按给定坐标种一次悬停（进入截屏态时用光标位置调用，免去「先动一下鼠标」） */
  seedHover(this: void, x: number, y: number): void
  handlePress(this: void, event: StageEvent): void
  handleMove(this: void, event: StageEvent): void
  handleRelease(this: void, event: StageEvent): void
  /** 滚轮换层 / Shift+滚轮换窗口；返回是否消费了事件 */
  handleWheel(this: void, deltaY: number, shiftKey: boolean): boolean
  resetDragState(this: void): void
}

/** 浮层窗口正好铺满屏幕，所以视口尺寸就是整屏逻辑尺寸 */
function readScreenSize() {
  return { w: window.innerWidth, h: window.innerHeight }
}

function useCaptureStage(options: UseCaptureStageOptions): CaptureStageApi {
  const [hoverLabel, setHoverLabel] = useState('')
  /** 角标文案的去重镜像：mousemove 频率下避免无意义 setState（整棵 Konva 树跟着重渲染） */
  const hoverLabelRef = useRef('')
  /** 拖拽期的选区更新用 rAF 合并，一帧最多提交一次 */
  const dragFrameRef = useRef<number | null>(null)
  const pendingSelectionRef = useRef<Selection>(null)
  const draftIDRef = useRef<string | null>(null)
  const isDraggingRef = useRef(false)
  const isPressedRef = useRef(false)
  const cancelledRef = useRef(false)
  const hasMovedRef = useRef(false)
  const beginRef = useRef<Point>({ x: 0, y: 0 })
  const pointerRef = useRef<Point | null>(null)
  const regionsRef = useRef<CaptureRegion[]>([])
  const elementsRef = useRef<CaptureRegion[]>([])
  const hoverStackRef = useRef<HoverStack | null>(null)
  const hoverIndexRef = useRef(0)
  const stackKeyRef = useRef('')
  const snapCandidateRef = useRef<CaptureRegion | null>(null)
  const lastAppliedRef = useRef('')
  const optionsRef = useRef(options)
  const updateHoverRef = useRef<UpdateHover>(function () {})
  const probeRef = useRef<HoverProbe | null>(null)
  const [initialScreenSize] = useState(readScreenSize)
  const screenSizeRef = useRef(initialScreenSize)
  const indexRef = useRef<RegionIndex>({ groups: [] })
  const indexedRef = useRef<CaptureRegion[] | null>(null)
  /** 空格平移：按住空格拖拽时整体移动选区（偏移在本次拖拽内累计） */
  const spaceHeldRef = useRef(false)
  const panLastRef = useRef<Point | null>(null)
  const panOffsetRef = useRef<Point>({ x: 0, y: 0 })

  function readPointer(event: StageEvent): Point | null {
    const stage = event.target.getStage()
    if (!stage) return null
    const pos = stage.getPointerPosition()
    if (!pos) return null
    const point = { x: pos.x, y: pos.y }
    pointerRef.current = point
    return point
  }

  function resolveStack(pt: Point): HoverStack {
    const regions = regionsRef.current
    if (indexedRef.current !== regions) {
      indexedRef.current = regions
      indexRef.current = buildRegionIndex(regions)
    }
    return findHoverStack(indexRef.current, elementsRef.current, pt.x, pt.y, screenSizeRef.current)
  }

  /** 悬停选中：矩形没变就不触发重渲染（mousemove 频率下这很关键） */
  function writeSelection(candidate: CaptureRegion | null) {
    const key = candidate
      ? `${candidate.x},${candidate.y},${candidate.w},${candidate.h}`
      : ''
    if (key === lastAppliedRef.current) return
    lastAppliedRef.current = key
    options.onUpdateSelection(candidate)
  }

  /** 角标文案去重：同一段文字不重复 setState */
  function writeHoverLabel(text: string) {
    if (text === hoverLabelRef.current) return
    hoverLabelRef.current = text
    setHoverLabel(text)
  }

  /** 拖拽期选区合并到下一帧，一帧只提交一次 */
  function scheduleSelection(next: Selection) {
    pendingSelectionRef.current = next
    if (dragFrameRef.current !== null) return
    dragFrameRef.current = window.requestAnimationFrame(function () {
      dragFrameRef.current = null
      optionsRef.current.onUpdateSelection(pendingSelectionRef.current)
    })
  }

  /** 作废排队中的中间帧（松手 / 复位时用，避免旧值盖住最终值） */
  function cancelScheduledSelection() {
    if (dragFrameRef.current !== null) {
      window.cancelAnimationFrame(dragFrameRef.current)
      dragFrameRef.current = null
    }
    pendingSelectionRef.current = null
  }

  /** 滚轮换层时指针可能还没进过窗口：用当前选区中心兜底 */
  function selectionCenter(selection: Selection): Point | null {
    if (!selection) return null
    return { x: selection.x + selection.w / 2, y: selection.y + selection.h / 2 }
  }

  /** 把矩形夹回屏幕内（宽高至少 1px） */
  function clampRectToScreen(rect: { x: number; y: number; w: number; h: number }) {
    const w = Math.max(1, rect.w)
    const h = Math.max(1, rect.h)
    return {
      x: Math.max(0, Math.min(rect.x, window.innerWidth - w)),
      y: Math.max(0, Math.min(rect.y, window.innerHeight - h)),
      w,
      h
    }
  }

  function shiftRect(rect: { x: number; y: number; w: number; h: number }, offset: Point) {
    return clampRectToScreen({ ...rect, x: rect.x + offset.x, y: rect.y + offset.y })
  }

  /** 候选的描述文案：元素看控件类型 + 名称，窗口看标题 */
  function describe(region: CaptureRegion | null): string {
    if (!region) return ''
    if (region.kind === 'screen') return '整屏'
    const title = (region.title ?? '').trim()
    const type = (region.control_type ?? '').trim()
    const text =
      region.kind === 'element'
        ? type && title
          ? `${type} · ${title}`
          : type || title
        : title || (region.kind === 'child' ? type : '')
    return text.length > 22 ? `${text.slice(0, 22)}…` : text
  }

  /** 应用候选栈当前层；`keepIndex` 为真时保留用户滚轮选定的层 */
  function updateHover(pt: Point, keepIndex: boolean) {
    const stack = resolveStack(pt)
    const first = stack.levels[0]
    const key = first ? `${first.kind ?? ''}:${first.x}:${first.y}:${first.w}:${first.h}` : ''
    // 候选集合变了（换到了别的窗口/元素）就回到最细一层
    if (!keepIndex || key !== stackKeyRef.current) {
      stackKeyRef.current = key
      hoverIndexRef.current = 0
    }
    hoverStackRef.current = stack
    const index = Math.min(hoverIndexRef.current, Math.max(stack.levels.length - 1, 0))
    hoverIndexRef.current = index
    const candidate = hasRealCandidate(stack) ? (stack.levels[index] ?? null) : null
    writeHoverLabel(describe(candidate))
    writeSelection(candidate)
  }

  // options / updateHover 通过 ref 透传给探测回调，避免每次渲染重建调度器
  useEffect(function () {
    optionsRef.current = options
    updateHoverRef.current = updateHover
  })

  // 视口尺寸缓存：窗口铺满屏幕，只有 resize 才会变
  useEffect(function () {
    function readSize() {
      screenSizeRef.current = readScreenSize()
    }
    readSize()
    window.addEventListener('resize', readSize)
    return function () {
      window.removeEventListener('resize', readSize)
    }
  }, [])

  // 探测调度器只创建一次；停住才探测，移动过程中不做光标穿透
  useEffect(function () {
    const probe = makeHoverProbe({
      probe: function (x, y) {
        const find = optionsRef.current.probeElements
        return find ? find(x, y) : Promise.resolve([])
      },
      onResult: function (chain) {
        elementsRef.current = chain
        const latest = pointerRef.current
        if (latest && optionsRef.current.phase === 'selecting' && !isDraggingRef.current) {
          updateHoverRef.current(latest, true)
        }
      }
    })
    probeRef.current = probe
    return function () {
      probe.dispose()
      probeRef.current = null
      if (dragFrameRef.current !== null) {
        window.cancelAnimationFrame(dragFrameRef.current)
        dragFrameRef.current = null
      }
    }
  }, [])

  // 阶段切换（选择 → 标注 → 编辑）时停掉在途探测：结果回来会按旧阶段改选区
  useEffect(
    function () {
      probeRef.current?.cancel()
    },
    [options.phase]
  )

  // 关掉元素检测时清掉残留的元素链
  useEffect(
    function () {
      if (options.isElementDetect) return
      elementsRef.current = []
      probeRef.current?.cancel()
    },
    [options.isElementDetect]
  )

  /** 请求一次元素级细化（节流与收敛都在调度器里） */
  function requestProbe(pt: Point) {
    if (!options.isElementDetect) return
    const stack = hoverStackRef.current
    if (!stack || !hasRealCandidate(stack)) return
    probeRef.current?.request(pt)
  }

  function handlePress(event: StageEvent) {
    // 右键：框选阶段取消当前悬停/选区（不进入标注），其余阶段交给右键菜单
    if (event.evt.button === 2) {
      if (options.phase === 'selecting') {
        snapCandidateRef.current = null
        options.onUpdateSelection(null)
        writeHoverLabel('')
      }
      return
    }
    const pt = readPointer(event)
    if (!pt) return

    // 上一次拖拽若因窗口失焦没收到 mouseup，标志会残留：按下时先复位，
    // 否则接下来的 mousemove 会被当成「正在拖拽」而跳过悬停。
    if (isDraggingRef.current) {
      isDraggingRef.current = false
      hasMovedRef.current = false
      cancelledRef.current = false
    }

    if (options.phase === 'editing') return

    // 工具激活时任意位置都能起笔（含已有标注内部）：
    // - 拖拽 = 画新图形（连续画）
    // - 轻点已有标注 = 选中它（由标注层 click 处理并退出工具）
    probeRef.current?.cancel()

    isPressedRef.current = true
    beginRef.current = pt
    isDraggingRef.current = true
    if (options.phase === 'selecting') options.onDraggingChange?.(true)
    hasMovedRef.current = false
    panOffsetRef.current = { x: 0, y: 0 }
    panLastRef.current = null

    if (options.phase === 'selecting') {
      // 单击直接采用「当前悬停层」（滚轮可能已经换过层）；关闭检测时不吸附
      if (!options.isWindowDetect && !options.isElementDetect) {
        snapCandidateRef.current = null
        return
      }
      const stack = resolveStack(pt)
      hoverStackRef.current = stack
      const index = Math.min(hoverIndexRef.current, Math.max(stack.levels.length - 1, 0))
      hoverIndexRef.current = index
      snapCandidateRef.current = hasRealCandidate(stack) ? (stack.levels[index] ?? null) : null
      return
    }

    if (cancelledRef.current) return

    if (!options.selection) return
    const inBounds =
      pt.x >= options.selection.x &&
      pt.x <= options.selection.x + options.selection.w &&
      pt.y >= options.selection.y &&
      pt.y <= options.selection.y + options.selection.h
    if (!inBounds) return

    if (options.phase === 'annotating') {
      if (!options.graphics) return
      const newID = UUID()
      draftIDRef.current = newID
      let nextIndex: number | undefined
      if (options.graphics === 'index') {
        nextIndex =
          options.annotations
            .filter(function (a) {
              return a.type === 'index'
            })
            .reduce(function (max, a) {
              return Math.max(max, a.index ?? 0)
            }, 0) + 1
      }
      options.onUpdateAnnotations(function (prev) {
        return prev.concat([
          {
            id: newID,
            type: options.graphics!,
            color: options.color,
            thickness: options.thickness,
            fontSize: options.fontSize,
            filled: options.filled,
            opacity: options.opacity,
            index: nextIndex,
            points: [{ x: pt.x, y: pt.y }]
          }
        ])
      })
    }
  }

  function handleMove(event: StageEvent) {
    const pt = readPointer(event)
    if (!pt) return

    if (options.phase === 'selecting' && isDraggingRef.current) {
      if (event.evt.buttons === 0) {
        // 按下后拖到窗外松开：收不到 mouseup，这里兜底取消
        isDraggingRef.current = false
        options.onDraggingChange?.(false)
        isPressedRef.current = false
        cancelledRef.current = true
        cancelScheduledSelection()
        return
      }
      if (
        Math.abs(pt.x - beginRef.current.x) >= MIN_DRAG_PX ||
        Math.abs(pt.y - beginRef.current.y) >= MIN_DRAG_PX
      ) {
        hasMovedRef.current = true
      }
      const nextSelection = event.evt.shiftKey
        ? constrainRatioRect(beginRef.current, pt, true)
        : {
            x: Math.min(beginRef.current.x, pt.x),
            y: Math.min(beginRef.current.y, pt.y),
            w: Math.abs(pt.x - beginRef.current.x),
            h: Math.abs(pt.y - beginRef.current.y)
          }
      let shifted = nextSelection
      // 空格平移：整体移动选区，偏移在本次拖拽内累计（松开空格继续缩放也不跳）
      if (spaceHeldRef.current) {
        const last = panLastRef.current ?? pt
        if (panLastRef.current) {
          panOffsetRef.current = {
            x: panOffsetRef.current.x + (pt.x - last.x),
            y: panOffsetRef.current.y + (pt.y - last.y)
          }
        }
        panLastRef.current = pt
        shifted = shiftRect(nextSelection, panOffsetRef.current)
      } else {
        panLastRef.current = null
      }
      scheduleSelection(shifted)
      return
    }

    if (options.phase === 'selecting' && (options.isWindowDetect || options.isElementDetect)) {
      updateHover(pt, true)
      requestProbe(pt)
      return
    }

    if (cancelledRef.current) return

    if (options.phase === 'annotating' && draftIDRef.current) {
      if (options.graphics && POINT_SHAPES.has(options.graphics)) return
      let clamped = clampPointToSelection(pt, options.selection)
      if (options.graphics && RATIO_GRAPHICS.has(options.graphics)) {
        clamped = constrainRatioPoint(beginRef.current, clamped, event.evt.shiftKey)
        clamped = clampPointToSelection(clamped, options.selection)
      }
      const draftID = draftIDRef.current
      options.onUpdateAnnotations(function (prev) {
        return prev.map(function (value) {
          if (value.id !== draftID) return value
          if (MULTI_POINT_GRAPHICS.has(value.type)) {
            return {
              ...value,
              points: value.points.concat([{ x: clamped.x, y: clamped.y }])
            }
          }
          return {
            ...value,
            points: [value.points[0], { x: clamped.x, y: clamped.y }]
          }
        })
      })
    }
  }

  function handleRelease(event: StageEvent) {
    const pt = readPointer(event)
    if (!pt) return

    // 排队中的中间帧作废：下面写的是最终选区
    cancelScheduledSelection()

    const pressed = isPressedRef.current
    const moved = hasMovedRef.current
    isPressedRef.current = false
    if (options.phase === 'selecting') options.onDraggingChange?.(false)
    isDraggingRef.current = false
    cancelledRef.current = false
    hasMovedRef.current = false

    // 没按下过（例如遮罩刚出现时按下发生在遮罩之外）→ 不能凭空生成选区
    if (!pressed && options.phase === 'selecting') return

    const dx = pt.x - beginRef.current.x
    const dy = pt.y - beginRef.current.y
    const tooSmall = Math.abs(dx) < MIN_DRAG_PX && Math.abs(dy) < MIN_DRAG_PX

    if (options.phase === 'selecting') {
      if (tooSmall) {
        const snap = snapCandidateRef.current
        snapCandidateRef.current = null
        if (snap) {
          options.onUpdateSelection(snap)
          options.onUpdatePhase('editing')
          return
        }
        options.onUpdateSelection(null)
        return
      }
      snapCandidateRef.current = null
      const finalSelection = event.evt.shiftKey
        ? constrainRatioRect(beginRef.current, pt, true)
        : {
            x: Math.min(beginRef.current.x, pt.x),
            y: Math.min(beginRef.current.y, pt.y),
            w: Math.abs(dx),
            h: Math.abs(dy)
          }
      options.onUpdateSelection(shiftRect(finalSelection, panOffsetRef.current))
      panOffsetRef.current = { x: 0, y: 0 }
      panLastRef.current = null
      options.onUpdatePhase('editing')
      return
    }

    if (options.phase === 'annotating' && draftIDRef.current) {
      const draftID = draftIDRef.current
      draftIDRef.current = null

      const isSinglePoint = options.graphics ? POINT_SHAPES.has(options.graphics) : false
      if (!isSinglePoint && tooSmall && !moved) {
        options.onUpdateAnnotations(function (prev) {
          return prev.filter(function (v) {
            return v.id !== draftID
          })
        })
        return
      }

      let clamped = clampPointToSelection(pt, options.selection)
      if (options.graphics && RATIO_GRAPHICS.has(options.graphics)) {
        clamped = constrainRatioPoint(beginRef.current, clamped, event.evt.shiftKey)
        clamped = clampPointToSelection(clamped, options.selection)
      }
      const next = options.annotations.map(function (value) {
        if (value.id !== draftID) return value
        if (isSinglePoint) return value
        if (MULTI_POINT_GRAPHICS.has(value.type)) {
          return {
            ...value,
            points: value.points.concat([{ x: clamped.x, y: clamped.y }])
          }
        }
        return {
          ...value,
          points: [value.points[0], { x: clamped.x, y: clamped.y }]
        }
      })
      options.onUpdateAnnotations(next)
      const isMultiPoint = options.graphics ? MULTI_POINT_GRAPHICS.has(options.graphics) : false
      // 单发工具画完即选中（可移动）；画笔/荧光笔保持连续，不抢选中
      options.commitHistory(next, isMultiPoint ? [] : [draftID])
      if (!isMultiPoint) {
        options.onCreated?.(draftID)
      }
      if (isSinglePoint && options.graphics === 'text') {
        options.annotationRef.current?.startEditing(draftID, '')
      }
    }
  }

  function handleWheel(deltaY: number, shiftKey: boolean): boolean {
    if (options.phase !== 'selecting') return false
    if (!options.isWindowDetect && !options.isElementDetect) return false
    // 指针还没进过窗口（刚进截屏态就滚轮）时用当前选区中心兜底
    const pt = pointerRef.current ?? selectionCenter(optionsRef.current.selection)
    if (!pt) return false
    // 换层前先停掉元素探测：结果回来会按 keepIndex 把刚选好的层顶掉
    probeRef.current?.cancel()

    const stack = resolveStack(pt)
    if (stack.levels.length <= 1) return false
    hoverStackRef.current = stack

    const current = Math.min(hoverIndexRef.current, stack.levels.length - 1)
    // 向上滚 = 更粗（窗口级），向下滚 = 更细（元素级）
    const delta = deltaY < 0 ? 1 : -1
    const next = shiftKey ? stepGroup(stack, current, delta) : stepLevel(stack, current, delta)
    hoverIndexRef.current = next
    const candidate = hasRealCandidate(stack) ? (stack.levels[next] ?? null) : null
    writeHoverLabel(describe(candidate))
    writeSelection(candidate)
    return true
  }

  /**
   * 种一次悬停：进入截屏态后由上层按光标位置调用。
   * 与 mousemove 走同一条 `updateHover` 路径，所以候选栈 / 层级 / 角标文案完全一致。
   */
  function seedHover(x: number, y: number) {
    if (!options.isWindowDetect && !options.isElementDetect) return
    const point = { x, y }
    pointerRef.current = point
    updateHover(point, false)
    requestProbe(point)
  }

  // 方向键微调选区：编辑阶段，Shift=10px；落在输入控件（文字编辑）上时不抢按键
  useEffect(
    function () {
      if (options.phase !== 'editing') return
      function onKeyDown(event: KeyboardEvent) {
        const target = event.target as HTMLElement | null
        if (target) {
          const tag = target.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return
        }
        const sel = optionsRef.current.selection
        if (!sel) return
        const step = event.shiftKey ? 10 : 1
        let dx = 0
        let dy = 0
        if (event.key === 'ArrowLeft') dx = -step
        else if (event.key === 'ArrowRight') dx = step
        else if (event.key === 'ArrowUp') dy = -step
        else if (event.key === 'ArrowDown') dy = step
        else return
        event.preventDefault()
        optionsRef.current.onUpdateSelection({
          x: Math.max(0, Math.min(sel.x + dx, window.innerWidth - sel.w)),
          y: Math.max(0, Math.min(sel.y + dy, window.innerHeight - sel.h)),
          w: sel.w,
          h: sel.h
        })
      }
      window.addEventListener('keydown', onKeyDown)
      return function () {
        window.removeEventListener('keydown', onKeyDown)
      }
    },
    [options.phase]
  )

  // 空格平移：拖拽选区期间按住空格 = 整体移动选区（Snipaste 手感）
  useEffect(
    function () {
      if (options.phase !== 'selecting') return
      function onKeyDown(event: KeyboardEvent) {
        if (event.code !== 'Space' || spaceHeldRef.current) return
        const target = event.target as HTMLElement | null
        if (
          target &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        ) {
          return
        }
        event.preventDefault()
        spaceHeldRef.current = true
        panLastRef.current = pointerRef.current
      }
      function onKeyUp(event: KeyboardEvent) {
        if (event.code !== 'Space') return
        spaceHeldRef.current = false
        panLastRef.current = null
      }
      window.addEventListener('keydown', onKeyDown)
      window.addEventListener('keyup', onKeyUp)
      return function () {
        window.removeEventListener('keydown', onKeyDown)
        window.removeEventListener('keyup', onKeyUp)
        spaceHeldRef.current = false
        panLastRef.current = null
      }
    },
    [options.phase]
  )

  function resetDragState() {
    isDraggingRef.current = false
    options.onDraggingChange?.(false)
    isPressedRef.current = false
    cancelledRef.current = false
    hasMovedRef.current = false
    snapCandidateRef.current = null
    lastAppliedRef.current = ''
    panOffsetRef.current = { x: 0, y: 0 }
    panLastRef.current = null
    cancelScheduledSelection()
    probeRef.current?.cancel()
    writeHoverLabel('')
  }

  return {
    regionsRef,
    hoverLabel,
    seedHover,
    handlePress,
    handleMove,
    handleRelease,
    handleWheel,
    resetDragState
  }
}

export type { CaptureStageApi, Phase, Selection, UseCaptureStageOptions }
export { useCaptureStage }
