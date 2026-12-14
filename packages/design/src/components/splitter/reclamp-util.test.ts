import { describe, expect, it } from 'vitest'

import { bootstrapPtgSizes, reclampPtgSizes } from './reclamp-util'
import type { PaneItem } from './types'

/** agent 三栏：两侧保像素宽，中栏吃余量 */
function agentPanes(): PaneItem[] {
  const base: Omit<PaneItem, 'id' | 'defaultSize' | 'min' | 'max' | 'preservePixel'> = {
    collapsedSize: 0,
    collapsible: {},
    resizable: true,
    destroyOnHidden: false
  }
  return [
    { ...base, id: 'session', defaultSize: 260, min: 220, max: 300, preservePixel: true },
    { ...base, id: 'main', defaultSize: 520, min: 400, preservePixel: false },
    { ...base, id: 'plan', defaultSize: 340, min: 280, max: 4800, preservePixel: true }
  ]
}

/** 组件在 bootstrap 后种下的像素快照 */
function snapshotsOf(ptgs: number[], px: number) {
  return { session: ptgs[0]! * px, plan: ptgs[2]! * px }
}

function toPixels(ptgs: number[], px: number) {
  return ptgs.map(function (ptg) {
    return ptg * px
  })
}

function sumOf(ptgs: number[]) {
  return ptgs.reduce(function (a, b) {
    return a + b
  }, 0)
}

describe('bootstrapPtgSizes', function () {
  it('keeps the side panes near their pixel defaults on a wide container', function () {
    const { ptgs, collapsed } = bootstrapPtgSizes({ panes: agentPanes(), containerPx: 1400 })
    expect(collapsed).toEqual([false, false, false])
    expect(sumOf(ptgs)).toBeCloseTo(1, 6)
    expect(ptgs[0]! * 1400).toBeLessThanOrEqual(300)
    expect(ptgs[2]! * 1400).toBeGreaterThan(400)
    expect(ptgs[1]! * 1400).toBeGreaterThan(400)
  })

  it('reads collapse intent from the seed layout zeroes', function () {
    const { ptgs, collapsed } = bootstrapPtgSizes({
      panes: agentPanes(),
      layout: { session: 0, main: 0, plan: 100 },
      containerPx: 1400
    })
    expect(collapsed).toEqual([true, true, false])
    expect(ptgs[0]).toBe(0)
    expect(ptgs[1]).toBe(0)
  })
})

describe('reclampPtgSizes', function () {
  it('squeezes proportionally instead of collapsing the elastic pane', function () {
    const panes = agentPanes()
    const boot = bootstrapPtgSizes({ panes, containerPx: 1400 })
    const snapshots = snapshotsOf(boot.ptgs, 1400)
    const squeezed = reclampPtgSizes({
      panes,
      prevPtgs: boot.ptgs,
      prevPx: 1400,
      nextPx: 300,
      collapsed: boot.collapsed,
      snapshots
    })

    expect(squeezed.ptgs[1]!).toBeGreaterThan(0)
    expect(sumOf(squeezed.ptgs)).toBeCloseTo(1, 6)
    // 挤压帧不改快照：恢复时才有原像素宽可回
    expect(squeezed.snapshots).toEqual(snapshots)
  })

  it('restores every pane once the container grows back', function () {
    const panes = agentPanes()
    const boot = bootstrapPtgSizes({ panes, containerPx: 1400 })
    const squeezed = reclampPtgSizes({
      panes,
      prevPtgs: boot.ptgs,
      prevPx: 1400,
      nextPx: 300,
      collapsed: boot.collapsed,
      snapshots: snapshotsOf(boot.ptgs, 1400)
    })
    const restored = reclampPtgSizes({
      panes,
      prevPtgs: squeezed.ptgs,
      prevPx: 300,
      nextPx: 1400,
      collapsed: boot.collapsed,
      snapshots: squeezed.snapshots
    })

    const px = toPixels(restored.ptgs, 1400)
    expect(px[0]).toBeCloseTo(boot.ptgs[0]! * 1400, 0)
    expect(px[2]).toBeCloseTo(boot.ptgs[2]! * 1400, 0)
    expect(px[1]).toBeCloseTo(boot.ptgs[1]! * 1400, 0)
  })

  it('keeps a user-collapsed pane at zero while the others take the space', function () {
    const panes = agentPanes()
    const boot = bootstrapPtgSizes({ panes, containerPx: 1400 })
    const next = reclampPtgSizes({
      panes,
      prevPtgs: boot.ptgs,
      prevPx: 1400,
      nextPx: 1400,
      collapsed: [false, false, true],
      snapshots: snapshotsOf(boot.ptgs, 1400)
    })

    expect(next.ptgs[2]).toBe(0)
    expect(next.ptgs[1]!).toBeGreaterThan(boot.ptgs[1]!)
    expect(sumOf(next.ptgs)).toBeCloseTo(1, 6)
  })

  it('gives the growth to the elastic pane on a wider container', function () {
    const panes = agentPanes()
    const boot = bootstrapPtgSizes({ panes, containerPx: 1400 })
    const wider = reclampPtgSizes({
      panes,
      prevPtgs: boot.ptgs,
      prevPx: 1400,
      nextPx: 1900,
      collapsed: boot.collapsed,
      snapshots: snapshotsOf(boot.ptgs, 1400)
    })

    expect(wider.ptgs[1]!).toBeGreaterThan(boot.ptgs[1]!)
    expect(wider.ptgs[1]! * 1900).toBeGreaterThan(1100)
  })

  it('ignores a non-measurable container', function () {
    const panes = agentPanes()
    const boot = bootstrapPtgSizes({ panes, containerPx: 1400 })
    const next = reclampPtgSizes({
      panes,
      prevPtgs: boot.ptgs,
      prevPx: 1400,
      nextPx: 0,
      collapsed: boot.collapsed,
      snapshots: snapshotsOf(boot.ptgs, 1400)
    })

    expect(next.ptgs).toEqual(boot.ptgs)
  })
})
