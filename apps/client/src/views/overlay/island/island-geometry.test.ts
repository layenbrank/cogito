import { describe, expect, it } from 'vitest'

import {
  DOCK_VISIBLE_RATIO,
  SCREEN_MARGIN,
  clampIslandPoint,
  findCollapseOrigin,
  findIslandOrientation,
  findNearestEdge,
  fromRatio,
  resolveDockPoint,
  resolveExpansionAnchor,
  toRatio
} from '@/views/overlay/island/island-geometry.ts'

const viewport = { width: 1920, height: 1080 }
const size = { width: 40, height: 40 }
const surface = { width: 460, height: 460 }

describe('island geometry', () => {
  it('吸附最近的边，超过阈值就自由漂浮', () => {
    expect(findNearestEdge({ x: 800, y: 10 }, size, viewport)).toBe('top')
    expect(findNearestEdge({ x: 800, y: 1020 }, size, viewport)).toBe('bottom')
    expect(findNearestEdge({ x: 4, y: 500 }, size, viewport)).toBe('left')
    expect(findNearestEdge({ x: 1876, y: 500 }, size, viewport)).toBe('right')
    expect(findNearestEdge({ x: 900, y: 500 }, size, viewport)).toBeNull()
  })

  it('贴边后只露一小截', () => {
    const top = resolveDockPoint('top', { x: 900, y: 2 }, size, viewport)
    expect(top.y).toBe(-Math.round(size.height * (1 - DOCK_VISIBLE_RATIO)))
    const left = resolveDockPoint('left', { x: 2, y: 500 }, size, viewport)
    expect(left.x).toBe(-Math.round(size.width * (1 - DOCK_VISIBLE_RATIO)))
    const bottom = resolveDockPoint('bottom', { x: 900, y: 1030 }, size, viewport)
    expect(bottom.y).toBe(viewport.height - Math.round(size.height * DOCK_VISIBLE_RATIO))
  })

  it('贴边时沿边方向仍被夹在屏内', () => {
    const docked = resolveDockPoint('top', { x: -200, y: 0 }, size, viewport)
    expect(docked.x).toBeGreaterThanOrEqual(0)
    const dockedRight = resolveDockPoint('top', { x: 5000, y: 0 }, size, viewport)
    expect(dockedRight.x).toBeLessThanOrEqual(viewport.width - size.width)
  })

  it('自由态收进屏内', () => {
    expect(clampIslandPoint({ x: -50, y: -50 }, size, viewport)).toEqual({ x: 8, y: 8 })
  })

  it('左右边纵向、上下边横向', () => {
    expect(findIslandOrientation('left')).toBe('vertical')
    expect(findIslandOrientation('right')).toBe('vertical')
    expect(findIslandOrientation('top')).toBe('horizontal')
    expect(findIslandOrientation(null)).toBe('horizontal')
  })

  it('展开朝空间大的那一侧长，岛留在原位', () => {
    // 屏幕中段：右下都有地方，往右下长，形变中心是岛的左上角
    expect(resolveExpansionAnchor({ x: 600, y: 300 }, size, surface, viewport)).toEqual({
      left: 600,
      vertical: { top: 300 },
      maxHeight: surface.height,
      originX: 'left',
      originY: 'top'
    })
  })

  it('靠右下角时翻到反方向，面板贴着岛的下沿往上长', () => {
    const anchor = resolveExpansionAnchor({ x: 1850, y: 1000 }, size, surface, viewport)
    expect(anchor).toEqual({
      left: 1850 + size.width - surface.width,
      // 钉住岛的下沿：面板底边与岛底边重合（1080 - 40 = 1040），与内容实际高度无关
      vertical: { bottom: viewport.height - (1000 + size.height) },
      maxHeight: surface.height,
      originX: 'right',
      originY: 'bottom'
    })
  })

  it('贴边时岛不动，面板贴齐屏边长进屏内', () => {
    // 贴左边：岛有一截在屏外，面板贴齐左边（否则岛露出的那截会从面板下探出来）
    const docked = resolveExpansionAnchor({ x: -22, y: 500 }, size, surface, viewport)
    expect(docked.left).toBe(0)
    expect(docked.originX).toBe('left')
    // 贴底边：向上长，底边贴齐屏幕下沿，不会溢出
    const bottom = resolveExpansionAnchor({ x: 900, y: 1062 }, size, surface, viewport)
    expect(bottom.originY).toBe('bottom')
    expect(bottom.vertical).toEqual({ bottom: 0 })
  })

  it('窗口放不下整块面板时取空间大的一侧，高度上限跟着收', () => {
    const tiny = { width: 500, height: 400 }
    const anchor = resolveExpansionAnchor({ x: 100, y: 20 }, size, surface, tiny)
    expect(anchor.left).toBe(tiny.width - surface.width - SCREEN_MARGIN)
    expect(anchor.vertical).toEqual({ top: 0 })
    expect(anchor.originX).toBe('left')
    expect(anchor.maxHeight).toBe(tiny.height - SCREEN_MARGIN)
  })

  it('收起态形变中心压在贴边那条边上', () => {
    expect(findCollapseOrigin('left')).toBe('left center')
    expect(findCollapseOrigin('right')).toBe('right center')
    expect(findCollapseOrigin('top')).toBe('top center')
    expect(findCollapseOrigin('bottom')).toBe('bottom center')
    expect(findCollapseOrigin(null)).toBe('center')
  })

  it('相对坐标可往返', () => {
    const ratio = toRatio({ x: 960, y: 108 }, viewport)
    expect(ratio.ratioX).toBeCloseTo(0.5)
    expect(ratio.ratioY).toBeCloseTo(0.1)
    const back = fromRatio(ratio.ratioX, ratio.ratioY, viewport)
    expect(Math.round(back.x)).toBe(960)
    expect(Math.round(back.y)).toBe(108)
  })
})
