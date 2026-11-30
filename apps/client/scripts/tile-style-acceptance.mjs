/**
 * 磁贴样式验收脚本（DEV 用，不进构建）。
 *
 * 目的：把「日历 / 时钟 / 倒计时 / 收藏 / 图库」在 size 1–4 × 方/圆/横矩/竖矩
 * 下的真实渲染拉出来，逐档断言：
 *   1. 内容不横向溢出（scrollWidth > clientWidth 且 overflow 可见）
 *   2. 文本不是被硬裁成半截（非 ellipsis 的 hidden 溢出）
 *   3. 磁贴实际盒尺寸等于网格公式（unit * n + gap * (n-1)）
 * 并把每个组件一行截图落到 agent 缓存目录，供人工目检。
 *
 * 用法：node scripts/tile-style-acceptance.mjs [--base http://localhost:8200]
 * 前置：dev server 在跑（pnpm dev），且主窗在跑（墙面有快照）。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { chromium } from 'playwright'

const UNIT = 60
const GAP = 30

const VIEWPORTS = [
  { name: 'compact', width: 1280, height: 800 },
  { name: 'regular', width: 1440, height: 900 },
  { name: 'wide', width: 1920, height: 1080 }
]

const SECTIONS = ['calendar', 'clock', 'countdown', 'collection', 'gallery']

function findTrackPx(span) {
  return span <= 1 ? UNIT : span * UNIT + (span - 1) * GAP
}

function findExpectedBox(size, shape, direction) {
  if (shape === 'rectangle') {
    return direction === 'horizontal'
      ? { w: findTrackPx(size * 2), h: findTrackPx(size) }
      : { w: findTrackPx(size), h: findTrackPx(size * 2) }
  }
  const side = findTrackPx(size)
  return { w: side, h: side }
}

/** 页面内测量：返回每块磁贴的盒尺寸、溢出与硬裁切清单 */
function measureTiles() {
  function shortText(node) {
    return (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60)
  }

  function describe(node) {
    const cls = typeof node.className === 'string' ? node.className : ''
    return {
      tag: node.tagName.toLowerCase(),
      cls: cls.split(' ').filter(Boolean).slice(0, 2).join('.'),
      text: shortText(node)
    }
  }

  const tiles = Array.from(document.querySelectorAll('[data-id^="preview-"]'))
  return tiles.map(function (tile) {
    const parts = (tile.getAttribute('data-id') || '').split('-')
    // preview-<component>-<size>-<shape>-<direction>
    const component = parts[1]
    const size = Number(parts[2])
    const shape = parts[3]
    const direction = parts[4]
    const rect = tile.getBoundingClientRect()
    const surface = tile.firstElementChild
    const spills = []
    const clips = []

    if (surface) {
      const nodes = [surface, ...surface.querySelectorAll('*')]
      for (const node of nodes) {
        if (!(node instanceof HTMLElement)) continue
        const cs = getComputedStyle(node)
        if (node.hidden || cs.display === 'none' || cs.visibility === 'hidden') continue
        // 绝对定位的水印 / 装饰由父级 overflow 裁剪，是有意的出血，不算溢出；
        // 容器自身的 scrollWidth 也会被这类绝对定位子节点撑大，一并跳过
        if (cs.position === 'absolute' || cs.position === 'fixed') continue
        const hasAbsoluteChild = Array.from(node.children).some(function (child) {
          const childPosition = getComputedStyle(child).position
          return childPosition === 'absolute' || childPosition === 'fixed'
        })
        if (hasAbsoluteChild) continue
        const overflowX = cs.overflowX
        const overflowY = cs.overflowY
        const isTextLeaf = node.childElementCount === 0 && (node.textContent || '').trim().length > 0

        // 1) 可见溢出：内容比盒宽，且没有被 hidden/auto 收住
        if (overflowX === 'visible' && node.scrollWidth > node.clientWidth + 1) {
          spills.push({ ...describe(node), scrollWidth: node.scrollWidth, clientWidth: node.clientWidth })
        }
        // 2) 硬裁切文本：overflow hidden/auto + 非 ellipsis + 单行文本被切
        if (
          isTextLeaf &&
          cs.textOverflow !== 'ellipsis' &&
          (overflowX === 'hidden' || overflowX === 'auto' || overflowX === 'clip') &&
          node.scrollWidth > node.clientWidth + 1
        ) {
          clips.push({ ...describe(node), axis: 'x', scrollWidth: node.scrollWidth, clientWidth: node.clientWidth })
        }
        if (
          isTextLeaf &&
          (overflowY === 'hidden' || overflowY === 'clip') &&
          node.scrollHeight > node.clientHeight + 1
        ) {
          clips.push({ ...describe(node), axis: 'y', scrollHeight: node.scrollHeight, clientHeight: node.clientHeight })
        }
      }
    }

    // 图库：拼贴格数由 layout.ts 决定，这里只读渲染结果（data-count / data-more）
    const mosaic = tile.querySelector('[data-count]')

    // 档位密度：可见文本叶子数（越大档应当展示越多字段），以及关键区块是否出现
    // 类名形如 `<file>-<local>-<hash>`，用 "-local-" 片段避免撞哈希里的随机字符
    const densityText = []
    if (surface) {
      for (const node of surface.querySelectorAll('*')) {
        if (!(node instanceof HTMLElement)) continue
        if (node.childElementCount > 0) continue
        const text = (node.textContent || '').trim()
        if (!text) continue
        const cs = getComputedStyle(node)
        if (cs.display === 'none' || cs.visibility === 'hidden') continue
        const nodeRect = node.getBoundingClientRect()
        if (nodeRect.width < 1 || nodeRect.height < 1) continue
        densityText.push(text)
      }
    }

    const marks = {
      gods: !!tile.querySelector('[class*="-gods-"]'),
      iso: !!tile.querySelector('[class*="-iso-"]'),
      surfaces: !!tile.querySelector('[class*="-surfaces-"]'),
      cells: tile.querySelectorAll('[class*="-previewCell-"]').length
    }

    return {
      component,
      size,
      shape,
      direction,
      box: { w: Math.round(rect.width), h: Math.round(rect.height) },
      count: mosaic ? mosaic.children.length : null,
      more: mosaic ? Number(mosaic.getAttribute('data-more') || '0') : null,
      density: densityText.length,
      marks,
      spills,
      clips
    }
  })
}

async function openBrowser() {
  try {
    return await chromium.launch({ channel: 'msedge' })
  } catch (error) {
    console.warn('[acceptance] msedge 不可用，改用内置 chromium：', error.message)
    return await chromium.launch()
  }
}

async function run() {
  const baseArgIndex = process.argv.indexOf('--base')
  const base = baseArgIndex >= 0 ? process.argv[baseArgIndex + 1] : 'http://localhost:8200'
  const outFlag = process.argv.indexOf('--out')
  const outDir =
    outFlag >= 0
      ? process.argv[outFlag + 1]
      : join(process.env.COGITO_AGENT_CACHE || tmpdir(), 'tiles-acceptance')
  await mkdir(outDir, { recursive: true })

  const browser = await openBrowser()
  const report = { base, outDir, viewports: [], walls: [] }

  try {
    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: 1,
        colorScheme: 'light'
      })
      const page = await context.newPage()
      const previewURL = base + '/preview/tiles'
      await page.goto(previewURL, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('[data-id^="preview-"]', { timeout: 20000 })
      // 让 CSS 变量 / 字体 / 布局稳定
      await page.waitForTimeout(600)

      console.log('[acceptance] ' + viewport.name + ' 矩阵已渲染，开始测量')
      const tiles = await page.evaluate(measureTiles)
      const entry = { viewport: viewport.name, size: [viewport.width, viewport.height], tiles: [], screenshots: [] }

      for (const tile of tiles) {
        const expected = findExpectedBox(tile.size, tile.shape, tile.direction)
        entry.tiles.push({
          ...tile,
          expected,
          boxOK: Math.abs(tile.box.w - expected.w) <= 1 && Math.abs(tile.box.h - expected.h) <= 1
        })
      }

      for (const section of SECTIONS) {
        const node = await page.$('[data-preview-section="' + section + '"]')
        if (!node) continue
        await node.scrollIntoViewIfNeeded()
        // 组件区往往比视口高（竖矩 lv4 一列就有 690px），不放高视口时 element.screenshot 会被裁掉，
        // 目检竖矩等于看不到下半截
        const sectionBox = await node.boundingBox()
        if (sectionBox && sectionBox.height + 40 > viewport.height) {
          await page.setViewportSize({
            width: viewport.width,
            height: Math.min(Math.ceil(sectionBox.height + 40), 4000)
          })
          await page.waitForTimeout(150)
          await node.scrollIntoViewIfNeeded()
        }
        await page.waitForTimeout(120)
        const file = join(outDir, viewport.name + '-' + section + '.png')
        await node.screenshot({ path: file })
        entry.screenshots.push(file)
      }
      // 复位：后面的特写与墙面截图仍按原视口
      await page.setViewportSize({ width: viewport.width, height: viewport.height })

      console.log('[acceptance] ' + viewport.name + ' 矩阵截图完成，转到墙面')
      // 逐档特写（只在 regular 跑）：方形 lv1–lv4 单独出图，便于目检密度递进
      if (viewport.name === 'regular') {
        for (const section of SECTIONS) {
          for (const size of [1, 2, 3, 4]) {
            const tileNode = await page.$('[data-id="preview-' + section + '-' + size + '-square-horizontal"]')
            if (!tileNode) continue
            const file = join(outDir, 'tile-' + section + '-lv' + size + '.png')
            await tileNode.screenshot({ path: file })
            entry.screenshots.push(file)
          }
        }
      }

      // 真墙面：尺寸由用户排版决定，只截整屏 + 记录溢出
      await page.goto(base + '/overview?embedded=1', { waitUntil: 'domcontentloaded' })
      await page.waitForTimeout(1200)
      const wallFile = join(outDir, viewport.name + '-wall.png')
      await page.screenshot({ path: wallFile })
      const wallOverflow = await page.evaluate(function () {
        const grid = document.querySelector('[data-mirror-pane]')
        if (!grid) return { tiles: 0, spills: [] }
        const tiles = Array.from(grid.querySelectorAll(':scope > [data-id]'))
        const spills = []
        for (const tile of tiles) {
          const surface = tile.firstElementChild
          if (!surface) continue
          for (const node of [surface, ...surface.querySelectorAll('*')]) {
            if (!(node instanceof HTMLElement)) continue
            const cs = getComputedStyle(node)
            if (cs.overflowX !== 'visible') continue
            if (node.scrollWidth > node.clientWidth + 1) {
              spills.push({
                tile: tile.getAttribute('data-id'),
                cls: typeof node.className === 'string' ? node.className.split(' ')[0] : '',
                text: (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
                scrollWidth: node.scrollWidth,
                clientWidth: node.clientWidth
              })
            }
          }
        }
        return { tiles: tiles.length, spills }
      })
      report.walls.push({ viewport: viewport.name, screenshot: wallFile, ...wallOverflow })
      report.viewports.push(entry)
      await context.close()
    }
  } finally {
    await browser.close()
  }

  /**
   * 图库专项：档位必须真的改变拼贴密度（V5）。
   * 期望值对齐 features/magnetic-tiles/gallery/layout.ts 的满铺方案；
   * 样例图固定 12 张（见 views/preview/tiles-preview.tsx）。
   */
  const GALLERY_MIN_AT_LV4 = {
    'square/horizontal': 9,
    'rectangle/horizontal': 10,
    'rectangle/vertical': 12,
    'circle/horizontal': 1
  }

  function summarizeGallery(tiles) {
    const groups = new Map()
    for (const tile of tiles) {
      if (tile.component !== 'gallery') continue
      const key = tile.shape + '/' + tile.direction
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ size: tile.size, count: tile.count, more: tile.more })
    }

    const fails = []
    for (const [key, cells] of groups) {
      const bySize = new Map(cells.map(function (cell) { return [cell.size, cell] }))
      const lv1 = bySize.get(1)
      const lv4 = bySize.get(4)
      const expected = GALLERY_MIN_AT_LV4[key] ?? 0

      if (!lv4) {
        fails.push(key + ' 缺少 lv4')
      } else if (lv4.count < expected) {
        fails.push(key + ' lv4 只有 ' + lv4.count + ' 格，期望 ≥' + expected)
      }
      // 圆形是「单图放大」，不参与密度递增
      if (!key.startsWith('circle') && lv1 && lv4 && lv4.count <= lv1.count) {
        fails.push(key + ' 档位未生效：lv1=' + lv1.count + ' lv4=' + lv4.count)
      }
      for (const cell of cells) {
        if (cell.count !== null && cell.count < 1) fails.push(key + ' lv' + cell.size + ' 没有格')
      }
    }

    return {
      fails,
      groups: Array.from(groups, function ([variant, cells]) {
        return { variant, cells }
      })
    }
  }

  /**
   * 档位密度专项（V4）：大档必须比小档展示更多信息，且计划里点名的字段在大档可达。
   * 门槛对齐 findCapacity 的真实上限（Size ≤ 4，横矩 +1 ⇒ capacity ≤ 5）。
   */
  function summarizeDensity(tiles) {
    const fails = []
    const byComponent = new Map()
    for (const tile of tiles) {
      if (!byComponent.has(tile.component)) byComponent.set(tile.component, [])
      byComponent.get(tile.component).push(tile)
    }

    for (const [component, cells] of byComponent) {
      // 图库的「密度」是拼贴格（data-count），不是文字行数；由 V5 专项判，别在这里重复判反
      if (component === 'gallery') continue
      const groups = new Map()
      for (const cell of cells) {
        const key = cell.shape + '/' + cell.direction
        if (!groups.has(key)) groups.set(key, new Map())
        groups.get(key).set(cell.size, cell)
      }

      for (const [variant, bySize] of groups) {
        const lv1 = bySize.get(1)
        const lv4 = bySize.get(4)
        // 圆形是「单值放大」，不参与行数递增
        if (!lv1 || !lv4 || variant.startsWith('circle')) continue
        if (lv4.density <= lv1.density) {
          fails.push(component + ' ' + variant + ' 密度未递增：lv1=' + lv1.density + ' lv4=' + lv4.density)
        }
      }

      if (component === 'calendar') {
        for (const cell of cells) {
          if (cell.size !== 4) continue
          if (!cell.marks.gods) fails.push('calendar lv4 ' + cell.shape + '/' + cell.direction + ' 缺 gods')
          if (!cell.marks.iso) fails.push('calendar lv4 ' + cell.shape + '/' + cell.direction + ' 缺 iso')
        }
      }

      if (component === 'countdown') {
        for (const cell of cells) {
          if (cell.size < 4 || cell.shape === 'circle') continue
          if (!cell.marks.surfaces) {
            fails.push('countdown lv' + cell.size + ' ' + cell.shape + '/' + cell.direction + ' 缺发薪/薪酬面板')
          }
        }
      }

      if (component === 'collection') {
        for (const [variant, bySize] of groups) {
          const lv1 = bySize.get(1)
          const lv4 = bySize.get(4)
          if (!lv1 || !lv4 || variant.startsWith('circle')) continue
          if (lv4.marks.cells <= lv1.marks.cells) {
            fails.push('collection ' + variant + ' 预览格未递增：lv1=' + lv1.marks.cells + ' lv4=' + lv4.marks.cells)
          }
        }
      }
    }

    return { fails }
  }

  const summary = {
    outDir,
    gallery: summarizeGallery(report.viewports[1] ? report.viewports[1].tiles : []),
    density: summarizeDensity(report.viewports[1] ? report.viewports[1].tiles : []),
    viewports: report.viewports.map(function (entry) {
      return {
        viewport: entry.viewport,
        tiles: entry.tiles.length,
        boxMismatch: entry.tiles.filter(function (t) { return !t.boxOK }).map(function (t) {
          return t.component + ' ' + t.size + ' ' + t.shape + ' ' + t.direction + ' got ' + t.box.w + 'x' + t.box.h + ' want ' + t.expected.w + 'x' + t.expected.h
        }),
        spills: entry.tiles.filter(function (t) { return t.spills.length > 0 }).map(function (t) {
          return t.component + ' lv' + t.size + ' ' + t.shape + '/' + t.direction + ': ' + t.spills.map(function (s) { return s.tag + '.' + s.cls + '(' + s.scrollWidth + '>' + s.clientWidth + ') ' + s.text }).join(' | ')
        }),
        clips: entry.tiles.filter(function (t) { return t.clips.length > 0 }).map(function (t) {
          return t.component + ' lv' + t.size + ' ' + t.shape + '/' + t.direction + ': ' + t.clips.map(function (c) { return c.tag + '.' + c.cls + '[' + c.axis + '] ' + c.text }).join(' | ')
        })
      }
    }),
    walls: report.walls.map(function (wall) {
      return { viewport: wall.viewport, tiles: wall.tiles, spills: wall.spills.length, screenshot: wall.screenshot }
    })
  }

  const reportFile = join(outDir, 'report.json')
  await writeFile(reportFile, JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify(summary, null, 2))
}

run().catch(function (error) {
  console.error(error)
  process.exit(1)
})
