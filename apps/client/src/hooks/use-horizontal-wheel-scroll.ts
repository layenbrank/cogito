/**
 * 竖向滚轮 → 横向滚动，用 rAF 插值做到「丝滑且可打断」。
 *
 * 为什么不用 `scrollLeft += event.deltaY`：
 * 一次滚轮事件的 `deltaY` 常常是 100 上下，直接加就是一格一格地跳；
 * 触控板/高分辨率滚轮还会在一帧里塞进十几个事件，逐次相加速度不均。
 *
 * 为什么不用 CSS `scroll-behavior: smooth`：
 * 它和这里的插值会互相打断 —— 每次给 `scrollLeft` 赋值都会重启一段新的
 * 平滑动画，连续滚动表现为「追不上、一顿一顿」。二者只能留一个。
 *
 * 为什么目标值要夹在 `[0, scrollWidth - clientWidth]` 里：
 * 不夹的话，滚到底之后继续滚会攒下一大坨位移，反向滚时先「还债」，
 * 表现为明显的一段空转延迟。
 */
import { useEffect, type RefObject } from 'react'

/** 每帧追赶剩余距离的比例：越大越跟手、越小越飘 */
const EASE = 0.28
/** 剩余距离小于它就直接吸附到位，免得浮点数无限逼近 */
const SNAP = 0.5
/** `deltaMode === 1` 表示按「行」计量（Firefox 常见），按一行 16px 折算 */
const LINE_HEIGHT = 16

function useHorizontalWheelScroll<T extends HTMLElement>(ref: RefObject<T | null>) {
  useEffect(
    function () {
      const node = ref.current
      if (node === null) return undefined
      // 函数声明会被提升，TS 不会在其内部保留外层的窄化：闭包里统一用这个非空别名
      const el = node

      /** 滚动目标位置（真实 `scrollLeft` 每帧向它靠拢） */
      let target = el.scrollLeft
      /** 非 0 表示 rAF 正在跑：同一时刻只允许一条动画链 */
      let frame = 0

      function maxScroll() {
        return el.scrollWidth - el.clientWidth
      }

      function step() {
        const remaining = target - el.scrollLeft
        if (Math.abs(remaining) < SNAP) {
          el.scrollLeft = target
          frame = 0
          return
        }
        el.scrollLeft += remaining * EASE
        frame = window.requestAnimationFrame(step)
      }

      function handleWheel(event: WheelEvent) {
        // 触控板的横向手势本来就是横滑，交回原生，不要抢
        if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
        if (maxScroll() <= 0) return
        // 竖向滚轮在这条标签栏里只用于横滚，别再带动外层
        event.preventDefault()
        const unit = event.deltaMode === 1 ? LINE_HEIGHT : 1
        target = Math.min(maxScroll(), Math.max(0, target + event.deltaY * unit))
        if (frame === 0) frame = window.requestAnimationFrame(step)
      }

      /**
       * 用户自己拖滚动条 / 触控板横滑时把目标拉回真实位置。
       * 只在动画没跑的时候同步：动画期间 `scrollLeft` 是我们自己在改，
       * 跟着它走会把目标值越拉越近、滚动直接停住。
       */
      function handleScroll() {
        if (frame === 0) target = el.scrollLeft
      }

      // 必须 passive: false 才能 preventDefault，否则竖向滚轮会冒泡去滚外层
      el.addEventListener('wheel', handleWheel, { passive: false })
      el.addEventListener('scroll', handleScroll, { passive: true })
      return function () {
        el.removeEventListener('wheel', handleWheel)
        el.removeEventListener('scroll', handleScroll)
        if (frame !== 0) window.cancelAnimationFrame(frame)
      }
    },
    [ref]
  )
}

export { useHorizontalWheelScroll }
