import { describe, expect, it } from 'vitest'

import { GAP_BY_SIZE, GRID_PLANS, findGalleryGrid, findGalleryVariant } from './layout'

describe('findGalleryVariant', () => {
  it('圆形优先于方向', () => {
    expect(findGalleryVariant('circle', 'horizontal')).toBe('circle')
    expect(findGalleryVariant('circle', 'vertical')).toBe('circle')
  })

  it('矩形按方向区分宽/竖', () => {
    expect(findGalleryVariant('rectangle', 'horizontal')).toBe('wide')
    expect(findGalleryVariant('rectangle', 'vertical')).toBe('tall')
  })

  it('方形与方向无关', () => {
    expect(findGalleryVariant('square', 'horizontal')).toBe('square')
    expect(findGalleryVariant('square', 'vertical')).toBe('square')
  })
})

describe('findGalleryGrid', () => {
  it('圆形恒定 1×1，容量 1', () => {
    for (const size of [1, 2, 3, 4] as const) {
      const grid = findGalleryGrid(size, 'circle', 'horizontal', 6)
      expect(grid).toMatchObject({ cols: 1, rows: 1, capacity: 1 })
    }
  })

  it('满铺时按档位放大容量', () => {
    const capacities = ([1, 2, 3, 4] as const).map(function (size) {
      return findGalleryGrid(size, 'rectangle', 'horizontal', 99).capacity
    })
    expect(capacities).toEqual([3, 6, 8, 10])
  })

  it('竖矩行多列少', () => {
    const grid = findGalleryGrid(4, 'rectangle', 'vertical', 99)
    expect(grid.cols).toBeLessThan(grid.rows)
    expect(grid.capacity).toBe(12)
  })

  it('图片不足时收敛成不留空格的网格', () => {
    const grid = findGalleryGrid(4, 'square', 'horizontal', 4)
    expect(grid).toMatchObject({ cols: 2, rows: 2, capacity: 4 })
    expect(grid.cols * grid.rows).toBe(4)
  })

  it('任何数量下都不产生空格', () => {
    for (const size of [1, 2, 3, 4] as const) {
      for (const count of [1, 2, 3, 4, 5, 7, 9, 12]) {
        const grid = findGalleryGrid(size, 'square', 'horizontal', count)
        const shown = Math.min(count, GRID_PLANS.square[size].cols * GRID_PLANS.square[size].rows)
        expect(grid.cols * grid.rows).toBeGreaterThanOrEqual(shown)
        expect(grid.cols * grid.rows).toBeLessThanOrEqual(grid.capacity)
      }
    }
  })

  it('缝宽随档位递增', () => {
    const gaps = ([1, 2, 3, 4] as const).map(function (size) {
      return GAP_BY_SIZE[size]
    })
    expect(gaps).toEqual([1, 2, 3, 4])
  })
})
