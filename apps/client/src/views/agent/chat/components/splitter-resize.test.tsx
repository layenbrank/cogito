import '@testing-library/jest-dom/vitest'
import { act, render } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  Splitter,
  SplitterHandle,
  SplitterPane,
  type GroupHandle,
  type PaneHandle
} from '@cogito/design/components/splitter'

/**
 * agent 三栏在「假窄」窗口里的回归：最小化那一帧客户区只剩一百多 px，
 * 之后放大 / 最大化 / 恢复都必须把中栏要回来（旧实现会把它当成用户折叠，永久 0 宽）。
 *
 * jsdom 没有 ResizeObserver 也没有布局：容器宽用 `getBoundingClientRect` 造，
 * observer 换成可手动触发的假实现。
 */

let containerWidth = 1400

class FakeResizeObserver {
  callback: ResizeObserverCallback
  disconnected = false

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    observers.push(this)
  }

  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    this.disconnected = true
  }

  trigger(): void {
    if (this.disconnected) return
    this.callback([], this)
  }
}

let observers: FakeResizeObserver[] = []

function resizeTo(width: number): void {
  containerWidth = width
  act(function () {
    for (const observer of observers) observer.trigger()
  })
}

const groupRef = createRef<GroupHandle | null>()
const planRef = createRef<PaneHandle | null>()

function Harness() {
  return (
    <Splitter
      id="agent-workbench"
      groupRef={groupRef}
      orientation="horizontal">
      <SplitterPane
        id="session"
        defaultSize={260}
        min={220}
        max={300}
        preservePixel
        collapsedSize={0}>
        <span>session</span>
      </SplitterPane>
      <SplitterHandle />
      <SplitterPane
        id="main"
        defaultSize={520}
        min={400}
        collapsedSize={0}>
        <span>main</span>
      </SplitterPane>
      <SplitterHandle />
      <SplitterPane
        id="plan"
        paneRef={planRef}
        defaultSize={340}
        min={280}
        max={4800}
        preservePixel
        collapsedSize={0}>
        <span>plan</span>
      </SplitterPane>
    </Splitter>
  )
}

beforeEach(function () {
  containerWidth = 1400
  observers = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return {
      width: containerWidth,
      height: 600,
      top: 0,
      left: 0,
      right: containerWidth,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: function () {}
    }
  })
})

afterEach(function () {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Splitter 容器缩放', function () {
  it('keeps the middle pane alive through a fake-narrow frame and restores it', function () {
    render(<Harness />)
    const boot = groupRef.current?.findLayout()
    expect(boot).toBeDefined()
    expect(boot?.main).toBeGreaterThan(40)

    resizeTo(300)
    const squeezed = groupRef.current?.findLayout()
    expect(squeezed?.main).toBeGreaterThan(0)
    expect((squeezed?.session ?? 0) + (squeezed?.main ?? 0) + (squeezed?.plan ?? 0)).toBeCloseTo(
      100,
      4
    )

    resizeTo(1400)
    const restored = groupRef.current?.findLayout()
    expect(restored?.main).toBeCloseTo(boot?.main ?? 0, 1)
  })

  it('gives the extra width to the middle pane on maximize', function () {
    render(<Harness />)
    const boot = groupRef.current?.findLayout()

    resizeTo(1900)
    const wider = groupRef.current?.findLayout()
    expect(wider?.main).toBeGreaterThan(boot?.main ?? 0)
    expect(wider?.session).toBeLessThanOrEqual(20)
  })

  it('keeps a user-collapsed pane closed across a narrow frame', function () {
    render(<Harness />)
    act(function () {
      planRef.current?.collapse()
    })
    expect(planRef.current?.isCollapsed()).toBe(true)

    resizeTo(300)
    resizeTo(1400)
    expect(planRef.current?.isCollapsed()).toBe(true)

    act(function () {
      planRef.current?.expand()
    })
    expect(planRef.current?.isCollapsed()).toBe(false)
    expect(groupRef.current?.findLayout().plan).toBeGreaterThan(20)
  })
})
