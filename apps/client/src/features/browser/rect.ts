/**
 * 把占位 div 的 rect 持续上报给 Rust，由它 `set_bounds` 到原生子 webview 上；
 * 浮层压过来时走 VS Code 同款「暂停」：先截一帧 → HTML 变暗占位 → 再 hide 原生层。
 *
 * 换层必须重叠，否则会出现空帧闪烁：
 * - 进入：占位先 paint → 再 hide webview
 * - 离开：先 show webview 并等合成 → 再拆占位
 *
 * 遮挡判定（`overlay-cover.ts`）：显式标记 `data-webview="false"` 优先，
 * 未打标记的手写浮层靠 hit-test 兜底 —— 只认标记的话，漏一处就是「浮层被页面盖住」。
 * 与穿透用的 `data-region` 无关，不要混用。
 *
 * `frameScope` 是「当前画面属于谁」的额外标识（传标签页 URL）：它变了说明页面换了一页，
 * 缓存帧立刻失效 —— 否则导航完立刻开菜单会铺上一页的旧画面。
 */
import { useEffect, useRef, useState } from 'react'

import {
  BROWSER_VISIBILITY_RESET,
  POST_BROWSER_SCREENSHOT,
  PUT_BROWSER_LAYOUT,
  PUT_BROWSER_VISIBLE
} from '@/apis/browser'
import { useIsomorphicLayoutEffect } from '@/hooks/use-isomorphic-layout-effect'

import { findCoveringOverlay, hasCoverMarker, isStillCovering } from './overlay-cover'

/**
 * 截图超时预算。
 *
 * 这个值直接决定两件事：
 * 1. 菜单晚多久出现（超时就先拿旧帧让位，不把浮层堵在 webview 下面）；
 * 2. 会不会铺出「上一次的画面」—— 超时就退回缓存帧，而那帧很可能已经是旧画面。
 * 快速通道（`fast`，单帧 JPEG）正常几十毫秒，200ms 是给冷启动 / 编码卡顿的余量。
 */
const PAUSE_SHOT_MS = 200
/**
 * 拿不到暂停帧后的退避。
 *
 * 「截图失败 → 不藏页面」必须配节流，否则遮挡一直在时每个 tick 都会去试一次截图：
 * 失败路径反而比成功路径更贵。
 */
const PAUSE_RETRY_MS = 1000
/** 原生 show 后给合成器一点时间，再撤 HTML 占位 */
const RESUME_SETTLE_MS = 32
/**
 * 缓存帧的保鲜期（也是离场补拍的节流间隔）。
 *
 * VS Code 是 1s，因为它只能靠轮询；我们是按需拍，可以更严：
 * 滚动完立刻开菜单是很常见的动作，1s 就会铺上滚动前的画面（用户看到的就是
 * 「截图不够实时」）。250ms 只让「连续开关同一批菜单」复用，其余一律重拍。
 */
const FRAME_TTL_MS = 250
/** 尺寸变化小于这个值不上报，避免 hover 级重排把 IPC 打满 */
const RECT_EPSILON = 0.5
/**
 * hit-test 兜底的节流间隔。
 *
 * 遮挡判定每帧都跑：显式标记那一步是一次 `querySelectorAll`（便宜），但兜底是
 * 9 × `document.elementsFromPoint`（贵）。流式输出时整个应用每秒能攒出 60 次
 * DOM 变更 → 60 次 tick，全量兜底会把主线程吃满，所以兜底只按这个间隔真跑。
 *
 * 代价：未打标记的手写浮层最晚晚 100ms 才让位；打标记的仍然零延迟。
 */
const OVERLAY_PROBE_MS = 100

function sleep(ms: number) {
  return new Promise<void>(function (resolve) {
    window.setTimeout(resolve, ms)
  })
}

/** 等两帧 rAF，确保 React 已把占位画进屏幕 */
function waitPaint() {
  return new Promise<void>(function (resolve) {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        resolve()
      })
    })
  })
}

/**
 * 占位图进屏幕并完成解码，再 hide 原生层才不会漏空帧。
 *
 * 「等两帧」和「解码」互不依赖，必须并行：串起来就白等一次解码（10~30ms），
 * 而这段时间正好卡在「点了菜单但还没显示」的关键路径上。
 */
async function settlePauseFrame(src: string | null) {
  const decoded = src ? decodeFrame(src) : Promise.resolve()
  await Promise.all([waitPaint(), decoded])
}

/** 预热解码：data URL 也要过一遍解码器，第一次铺上去才不会闪白 */
function decodeFrame(src: string): Promise<void> {
  return new Promise<void>(function (resolve) {
    const image = new Image()
    image.src = src
    if (typeof image.decode === 'function') {
      image.decode().then(
        function () {
          resolve()
        },
        function (error: unknown) {
          console.warn('browser: 暂停帧解码失败', error)
          resolve()
        }
      )
      return
    }
    // 老内核没有 `decode()`：退回 onload / onerror，也不阻塞
    image.onload = function () {
      resolve()
    }
    image.onerror = function () {
      resolve()
    }
  })
}

/**
 * hit-test 缓存的有效性：委托给 `overlay-cover` 的同一套「还盖着吗」校验。
 *
 * 只查几何就会踩「浮层关了但页面不回来」：`visibility: hidden` / `pointer-events: none`
 * 的残留浮层仍占着矩形，会让占位永久不撤。
 */
function useBrowserRect(active: boolean, activeLabel: string | null, frameScope: string | null) {
  const ref = useRef<HTMLDivElement | null>(null)
  const activeLabelRef = useRef(activeLabel)
  const frameScopeRef = useRef(frameScope)
  // 写入放布局副作用：渲染可能被丢弃/重放，渲染期间写 ref 会把未提交的值漏给已跑起来的回调
  useIsomorphicLayoutEffect(function () {
    activeLabelRef.current = activeLabel
    frameScopeRef.current = frameScope
  })

  const [isPaused, updatePaused] = useState(false)
  const [pauseSrc, updatePauseSrc] = useState<string | null>(null)

  /**
   * 缓存帧 + 拍它那一刻的「标签页 + 占位区尺寸」。
   *
   * 尺寸或页面变了，旧帧的比例 / 内容和占位区就对不上：拖 splitter、切设备档位
   * 会换成另一个宽高比，切标签页会留下上一个页面的画面。复用旧帧只会显示一张
   * 错位的图，所以键不一致时宁可按「没有缓存」重新拍（最多多等 `PAUSE_SHOT_MS`）。
   */
  const lastFrameRef = useRef<{ src: string; key: string } | null>(null)
  const lastFrameAtRef = useRef(0)
  const lastVisibleRef = useRef<boolean | null>(null)
  const lastRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(
    null
  )
  /** 已在开发日志里提示过的「没打标记的浮层」，避免每帧刷同一条 */
  const warnedCoverRef = useRef<WeakSet<Element>>(new WeakSet())
  /** 上一次 hit-test 兜底命中的浮层；还盖着就直接沿用，不用重采 9 个点 */
  const lastHitRef = useRef<HTMLElement | null>(null)
  const lastProbeAtRef = useRef(0)
  /** 上一次「拍不到帧」的退避截止时间戳 */
  const nextAttemptAtRef = useRef(0)
  const generationRef = useRef(0)
  const pausingRef = useRef(false)
  const leavingRef = useRef(false)

  useEffect(
    function () {
      const node = ref.current
      if (!active || !node) {
        generationRef.current += 1
        pausingRef.current = false
        leavingRef.current = false
        lastVisibleRef.current = null
        lastRectRef.current = null
        lastHitRef.current = null
        lastProbeAtRef.current = 0
        nextAttemptAtRef.current = 0
        updatePaused(false)
        updatePauseSrc(null)
        void PUT_BROWSER_VISIBLE(false).catch(function (error) {
          console.warn('browser: 上报可见性失败', error)
        })
        return
      }

      let frame = 0

      /** 占位区当前尺寸（取整，亚像素抖动不该把缓存判成失效） */
      function boxKey(): string {
        const element = ref.current
        if (!element) return ''
        const rect = element.getBoundingClientRect()
        return `${Math.round(rect.width)}x${Math.round(rect.height)}`
      }

      /** 缓存帧的适用条件：同一个标签页、同一页（URL 未变）、同一块占位区 */
      function frameKey(label: string): string {
        return `${label}|${frameScopeRef.current ?? ''}|${boxKey()}`
      }

      /** 正在飞的截图：并发调用共享同一次，避免 `with_webview` / `CapturePreview` 堆起来 */
      let captureInFlight: Promise<string | null> | null = null

      /**
       * 拍一帧当前页面，作为「原生层藏起来」时的占位图（顺带记下适用范围）。
       *
       * 两条硬约束：
       * 1. **只在页面可见时拍**：WebView2 对 hidden 控件调 `CapturePreview` 可能一直不回调，
       *    那边卡住的又是主线程 —— 表现出来就是整个应用都不能刷不能拖；
       * 2. **同时只飞一次**：每次截图都要在主线程上走 `with_webview`，菜单连续开关时
       *    很容易堆出好几次，等于把 UI 线程排满。
       */
      function captureFrame(label: string, requireVisible = true): Promise<string | null> {
        // 只有「确定可见」才拍：对 hidden 控件调 CapturePreview 可能永远不回调，
        // 而那边挂的是主线程。`null`（还没上报过）也当作不可见，宁可不拍。
        // `requireVisible=false` 给「藏层之后补拍占位」用：Rust 侧 pause_frame 会自己
        // reveal（非 automate）或直接对 parked 视图截帧（automate），所以还能拍。
        if (requireVisible && lastVisibleRef.current !== true) return Promise.resolve(null)
        if (captureInFlight) return captureInFlight
        const run = runCapture(label)
        captureInFlight = run
        const settle = function () {
          if (captureInFlight === run) captureInFlight = null
        }
        void run.then(settle, settle)
        return run
      }

      async function runCapture(label: string): Promise<string | null> {
        // 先取尺寸：截图往返期间面板可能被拖动，键要多记录快照时刻的盒子
        const key = frameKey(label)
        try {
          // `fast`：单帧 JPEG、不校空白不重试 —— 让位热路径不能用完整截图链路
          const shot = await POST_BROWSER_SCREENSHOT(label, 'jpeg', true)
          if (!shot?.base64) return null
          const src = `data:${shot.mimeType};base64,${shot.base64}`
          // 单飞保证这张就是最新一张，直接落地
          lastFrameAtRef.current = Date.now()
          lastFrameRef.current = { src, key }
          return src
        } catch (error) {
          console.warn('browser: 截暂停帧失败', error)
          return null
        }
      }

      /**
       * 页面重新露出来后补拍一帧。
       *
       * 没有这一步，缓存帧永远是「第一次暂停时那一刻」：用户导航到别的页面再
       * 打开菜单，会看到上一页的旧画面（VS Code 用 1s 轮询重拍，见
       * `webContentsViewHost.ts::_captureScreenshot`）。
       */
      function refreshFrame() {
        const label = activeLabelRef.current
        if (!label) return
        if (Date.now() - lastFrameAtRef.current < FRAME_TTL_MS) return
        // 缓存帧由 `captureFrame` 自己记，这里只管触发补拍
        void captureFrame(label)
      }

      async function reportVisible(visible: boolean) {
        if (visible === lastVisibleRef.current) return
        try {
          await PUT_BROWSER_VISIBLE(visible)
          // 仅 IPC 成功后才锁住本地态，失败保持可重试（否则会永久白屏）
          lastVisibleRef.current = visible
        } catch (error) {
          lastVisibleRef.current = null
          console.warn('browser: 上报可见性失败', error)
        }
      }

      function reportRect(rect: DOMRect) {
        const next = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        const previous = lastRectRef.current
        if (
          previous &&
          Math.abs(previous.left - next.left) < RECT_EPSILON &&
          Math.abs(previous.top - next.top) < RECT_EPSILON &&
          Math.abs(previous.width - next.width) < RECT_EPSILON &&
          Math.abs(previous.height - next.height) < RECT_EPSILON
        ) {
          return
        }
        lastRectRef.current = next
        void PUT_BROWSER_LAYOUT(next.left, next.top, next.width, next.height).catch(
          function (error) {
            console.warn('browser: 上报 rect 失败', error)
          }
        )
      }

      /** hydrate / 重建会把 Rust webview 藏掉，但本地 lastVisible 可能仍是 true → 卡死白屏 */
      function onVisibilityReset() {
        lastVisibleRef.current = false
        pausingRef.current = false
        leavingRef.current = false
        nextAttemptAtRef.current = 0
        updatePaused(false)
        updatePauseSrc(null)
        schedule()
      }

      async function enterPause() {
        if (pausingRef.current || lastVisibleRef.current === false) return

        const generation = generationRef.current + 1
        generationRef.current = generation
        pausingRef.current = true
        leavingRef.current = false

        const label = activeLabelRef.current
        const cached = lastFrameRef.current
        // 只复用「同一个标签页 + 同一页 + 同一块占位区」的帧，否则比例/内容都对不上
        const cacheHit = label && cached?.key === frameKey(label) ? cached.src : null
        /**
         * 保鲜期内的帧直接铺；过期帧**也直接铺**，只是随后在后台补拍换掉。
         *
         * 为什么不再「过期就先重拍再藏」：藏层才是「菜单能不能点到」的唯一开关，
         * 先重拍等于让菜单在原生层底下多压一拍（最多 `PAUSE_SHOT_MS`），用户看到的
         * 就是「菜单先被 webview 盖住、然后才翻上来」。过期帧顶多旧一瞬间，
         * 后台补拍会把它换成最新画面（VS Code 的 1s 轮询重拍同思路，我们更快）。
         */
        const fresh = cacheHit !== null && Date.now() - lastFrameAtRef.current < FRAME_TTL_MS
        let frameSrc = cacheHit
        if (frameSrc) updatePauseSrc(frameSrc)
        // 压暗先开始淡入
        updatePaused(true)

        // 没有缓存帧：必须在 webview 还可见时先拍一张，否则藏掉就是露底（bg-muted）
        if (!frameSrc && label) {
          const captured = await Promise.race([
            captureFrame(label),
            sleep(PAUSE_SHOT_MS).then(function () {
              return null
            })
          ])
          if (generation !== generationRef.current) {
            pausingRef.current = false
            return
          }
          if (captured) {
            frameSrc = captured
            updatePauseSrc(captured)
          }
        }

        if (!frameSrc) {
          /**
           * 一帧都没拿到：**先不藏页面**。
           *
           * 藏了就是一块不动的灰底 —— 用户看到的是「页面没了、刷新/拖拽都不灵」，
           * 比「浮层被页面盖住」糟得多（后者至少有真实页面）。所以这里直接放弃本轮，
           * 退避 `PAUSE_RETRY_MS` 再试，别把失败路径变成每帧一次截图。
           */
          nextAttemptAtRef.current = Date.now() + PAUSE_RETRY_MS
          pausingRef.current = false
          updatePaused(false)
          updatePauseSrc(null)
          if (import.meta.env.DEV) {
            console.warn('[browser/rect] 拿不到暂停帧，本轮不藏页面（1s 后重试）')
          }
          return
        }

        if (generation !== generationRef.current) {
          pausingRef.current = false
          return
        }

        await settlePauseFrame(frameSrc)
        if (generation !== generationRef.current) {
          pausingRef.current = false
          return
        }

        await reportVisible(false)
        pausingRef.current = false
        if (generation !== generationRef.current) return

        // 过期帧后台补拍，把占位图换成最新画面（不挡上面藏层的时机）。
        // webview 此时已藏 / park，所以绕开「必须可见」的守卫：Rust 侧 pause_frame
        // 会自己 reveal（非 automate）或对 parked 视图截帧（automate）。
        if (!fresh && label) {
          void (async function () {
            const captured = await Promise.race([
              captureFrame(label, false),
              sleep(PAUSE_SHOT_MS).then(function () {
                return null
              })
            ])
            if (generation === generationRef.current && captured) {
              updatePauseSrc(captured)
            }
          })()
        }
      }

      async function leavePause() {
        if (leavingRef.current) return

        leavingRef.current = true
        const generation = generationRef.current + 1
        generationRef.current = generation
        pausingRef.current = false

        // 占位先留着，等原生层真正露出来再拆，避免中间空帧
        await reportVisible(true)
        if (generation !== generationRef.current) {
          leavingRef.current = false
          // 已露出且没被新的 enter 接手时清掉占位，避免卡在 isPaused
          if (lastVisibleRef.current === true && !pausingRef.current) {
            updatePaused(false)
            updatePauseSrc(null)
          }
          return
        }

        await sleep(RESUME_SETTLE_MS)
        if (generation !== generationRef.current) {
          leavingRef.current = false
          if (lastVisibleRef.current === true && !pausingRef.current) {
            updatePaused(false)
            updatePauseSrc(null)
          }
          return
        }

        updatePaused(false)
        updatePauseSrc(null)
        leavingRef.current = false
        // 页面又露出来了：顺手刷新缓存帧，下次让位不至于显示旧画面
        refreshFrame()
      }

      /**
       * 谁盖在占位区上。
       *
       * 分三层，从便宜到贵，**顺序不能换**：
       * 1. 显式标记（`data-webview="false"`）—— 每帧都查。这一步同时承担「浮层关了」
       *    的判定（`hidden` / `aria-hidden` / 穿透 / 尺寸归零），省不得；
       * 2. 上一轮 hit-test 命中的未标记浮层 —— 只用来省掉 9 点采样，所以复用前
       *    必须重新走一遍「还盖着吗」的同款校验，否则浮层关掉后页面会永久卡在占位态；
       * 3. 9 点 hit-test 兜底 —— 按 `OVERLAY_PROBE_MS` 节流。
       */
      function resolveCover(element: HTMLDivElement, rect: DOMRect): HTMLElement | null {
        const marked = findCoveringOverlay(element, { probe: false })
        if (marked) {
          lastHitRef.current = null
          return marked
        }
        const cached = lastHitRef.current
        if (cached && isStillCovering(cached, rect)) return cached
        lastHitRef.current = null

        const now = Date.now()
        if (now - lastProbeAtRef.current < OVERLAY_PROBE_MS) return null
        lastProbeAtRef.current = now
        const hit = findCoveringOverlay(element)
        lastHitRef.current = hit
        if (import.meta.env.DEV && Date.now() - now > 4) {
          console.warn(
            `[browser/rect] 遮挡判定耗时 ${Date.now() - now}ms，检查占位区周围的 DOM 规模`
          )
        }
        return hit
      }

      function tick() {
        frame = 0
        const element = ref.current
        if (!element) return
        const rect = element.getBoundingClientRect()

        reportRect(rect)

        const blocked = resolveCover(element, rect)
        if (blocked) {
          if (
            import.meta.env.DEV &&
            !hasCoverMarker(blocked) &&
            !warnedCoverRef.current.has(blocked)
          ) {
            warnedCoverRef.current.add(blocked)
            console.warn(
              '[browser/rect] 浮层没打 data-webview="false"，已按 hit-test 让位（建议补标记）：',
              blocked
            )
          }
          if (lastVisibleRef.current === false && !pausingRef.current) return
          if (Date.now() < nextAttemptAtRef.current) return
          void enterPause()
          return
        }
        if (lastVisibleRef.current !== true || pausingRef.current || leavingRef.current) {
          void leavePause()
        }
      }

      function schedule() {
        if (frame !== 0) return
        frame = requestAnimationFrame(tick)
      }

      const resizeObserver = new ResizeObserver(schedule)
      resizeObserver.observe(node)

      // 只盯让位标记与显隐 / 定位相关属性：`style` / `class` 是浮层「挪位置」的唯一信号
      // （VS Code 的 overlay 观察器同款 filter），tick 里用 rAF 合并、rect 有 epsilon 去重。
      const layerObserver = new MutationObserver(schedule)
      layerObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-webview', 'aria-hidden', 'hidden', 'style', 'class']
      })

      window.addEventListener('resize', schedule)
      window.addEventListener('scroll', schedule, true)
      window.addEventListener(BROWSER_VISIBILITY_RESET, onVisibilityReset)
      schedule()

      return function () {
        resizeObserver.disconnect()
        layerObserver.disconnect()
        window.removeEventListener('resize', schedule)
        window.removeEventListener('scroll', schedule, true)
        window.removeEventListener(BROWSER_VISIBILITY_RESET, onVisibilityReset)
        if (frame !== 0) cancelAnimationFrame(frame)
        generationRef.current += 1
        pausingRef.current = false
        leavingRef.current = false
      }
    },
    [active]
  )

  return { ref, isPaused, pauseSrc }
}

export { useBrowserRect }
