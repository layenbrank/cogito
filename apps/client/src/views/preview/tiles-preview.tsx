/**
 * 开发期磁贴样式预览（仅 DEV 路由）。
 *
 * 为什么不在墙上目检：墙面里的磁贴尺寸取决于用户自己的排版，一次只能看到
 * 「碰巧存在」的那几档；而样式适配要覆盖 size 1–4 × 方/圆/横矩/竖矩。
 * 这里用**生产路径**（MagneticTile.Section + 各 marker）把矩阵铺开：
 * 几何、类名、CSS 变量全走真实代码，只是数据取不到时呈现空态。
 *
 * 路由：/preview/tiles（只在 import.meta.env.DEV 注册，不进生产构建）
 */
import { MagneticTile } from '@/features/magnetic-tile/magnetic-tile.tsx'
import CalendarMarker from '@/features/magnetic-tiles/calendar/marker.tsx'
import ClockMarker from '@/features/magnetic-tiles/clock/marker.tsx'
import CollectionMarker from '@/features/magnetic-tiles/collection/marker.tsx'
import CountdownMarker from '@/features/magnetic-tiles/countdown/marker'
import GalleryMarker from '@/features/magnetic-tiles/gallery/marker.tsx'
import {
  setCollectionMarkerPreviewsForPreview,
  type CollectionPreview
} from '@/features/magnetic-tiles/collection/preview-cache'
import { setGalleryMarkerThumbsForPreview } from '@/features/magnetic-tiles/gallery/preview-cache'

/** 矩阵顺序：先看方形四档，再看横矩/竖矩/圆形，便于逐档目检 */
const LAYOUTS: ReadonlyArray<{
  size: MagneticTile.Size
  shape: MagneticTile.Shape
  direction: MagneticTile.Direction
}> = [
  { size: 1, shape: 'square', direction: 'horizontal' },
  { size: 2, shape: 'square', direction: 'horizontal' },
  { size: 3, shape: 'square', direction: 'horizontal' },
  { size: 4, shape: 'square', direction: 'horizontal' },
  { size: 1, shape: 'rectangle', direction: 'horizontal' },
  { size: 2, shape: 'rectangle', direction: 'horizontal' },
  { size: 3, shape: 'rectangle', direction: 'horizontal' },
  { size: 4, shape: 'rectangle', direction: 'horizontal' },
  { size: 1, shape: 'rectangle', direction: 'vertical' },
  { size: 2, shape: 'rectangle', direction: 'vertical' },
  { size: 3, shape: 'rectangle', direction: 'vertical' },
  { size: 4, shape: 'rectangle', direction: 'vertical' },
  { size: 1, shape: 'circle', direction: 'horizontal' },
  { size: 2, shape: 'circle', direction: 'horizontal' },
  { size: 3, shape: 'circle', direction: 'horizontal' },
  { size: 4, shape: 'circle', direction: 'horizontal' }
]

/**
 * 样例缩略图：预览页跑在无 IPC 的浏览器里，图库会一直是空态；
 * 用 SVG 渐变块代替真图，才能在 lv1–lv4 看到拼贴密度与 +N 聚合。
 */
function buildSampleThumbs(count: number) {
  return Array.from({ length: count }, function (_, index) {
    const hue = 18 + index * 27
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="hsl(' + hue + ' 70% 62%)"/>' +
      '<stop offset="1" stop-color="hsl(' + (hue + 24) + ' 65% 44%)"/>' +
      '</linearGradient></defs><rect width="80" height="80" fill="url(#g)"/></svg>'
    return 'data:image/svg+xml;utf8,' + svg.replace(/#/g, '%23').replace(/"/g, "'")
  })
}

/**
 * 样例集合成员：同样的道理，收藏磁贴靠 IPC 取成员图标，浏览器里只能看到空文件夹；
 * 这里注入 12 个「字形兜底」成员（无图时 marker 直接渲染 label），
 * 才能在 lv1–lv4 看到预览格数量与排布随档位变化。
 */
function buildSampleMembers(count: number) {
  const glyphs = ['G', 'N', 'F', 'B', 'X', 'M', 'T', 'R', 'S', 'P', 'W', 'D']
  return Array.from({ length: count }, function (_, index) {
    const hue = 12 + index * 29
    return {
      src: null,
      label: glyphs[index % glyphs.length],
      surface: `hsl(${hue} 68% 46%)`,
      ink: null
    } satisfies CollectionPreview
  })
}

/** 预览页专用集合 id：marker 需要 id 才会去取成员 */
const PREVIEW_COLLECTION_ID = 'preview-collection'

setGalleryMarkerThumbsForPreview(buildSampleThumbs(12))
setCollectionMarkerPreviewsForPreview(PREVIEW_COLLECTION_ID, buildSampleMembers(12))

type Widget = 'calendar' | 'clock' | 'countdown' | 'collection' | 'gallery'

const WIDGETS: ReadonlyArray<{ key: Widget; label: string; Marker: typeof CalendarMarker }> = [
  { key: 'calendar', label: '日历', Marker: CalendarMarker },
  { key: 'clock', label: '时钟', Marker: ClockMarker },
  { key: 'countdown', label: '倒计时', Marker: CountdownMarker },
  { key: 'collection', label: '收藏（样例成员）', Marker: CollectionMarker },
  { key: 'gallery', label: '图库（样例图）', Marker: GalleryMarker }
]

function toPreviewID(widget: Widget, layout: (typeof LAYOUTS)[number]) {
  return `preview-${widget}-${layout.size}-${layout.shape}-${layout.direction}`
}

export default function TilesPreview() {
  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-8 overflow-auto bg-background p-6 text-foreground">
      <header className="flex shrink-0 flex-col gap-1">
        <h1 className="text-lg font-semibold">磁贴样式矩阵（开发预览）</h1>
        <p className="text-xs text-muted-foreground">
          size 1–4 × 方形 / 横矩 / 竖矩 / 圆形；几何与类名走生产路径，数据为空态。
        </p>
      </header>
      {WIDGETS.map(function (widget) {
        return (
          <section
            key={widget.key}
            data-preview-section={widget.key}
            className="flex shrink-0 flex-col gap-3">
            <h2 className="text-sm font-medium text-muted-foreground">{widget.label}</h2>
            <div
              className="grid gap-[var(--magnetic-tile-row-gap)]"
              style={{
                // 12 列够放下最宽的横矩 lv4（span 8）；行高锁成网格单元，
                // 否则跨多行的磁贴会把 auto 行撑成互相重叠
                gridTemplateColumns: 'repeat(12, var(--magnetic-tile-unit))',
                gridAutoRows: 'var(--magnetic-tile-unit)',
                gridAutoFlow: 'row dense'
              }}>
              {LAYOUTS.map(function (layout) {
                return (
                  <MagneticTile.Section
                    key={toPreviewID(widget.key, layout)}
                    id={toPreviewID(widget.key, layout)}
                    index={0}
                    title={`${widget.key} ${layout.size}`}
                    url={null}
                    round={null}
                    mark={null}
                    size={layout.size}
                    shape={layout.shape}
                    direction={layout.direction}
                    mirrorID="preview"
                    updatedAt={0}
                    createdAt={0}
                    textColor={null}
                    component={widget.key}
                    description=""
                    collectionID={null}
                    downloadCount={0}
                    background={null}
                    backdrop={null}
                    archivedAt={null}
                    onDoubleClick={function (event) {
                      // 预览页不激活任何东西，避免双击跳出矩阵
                      event.preventDefault()
                      event.stopPropagation()
                    }}>
                    {widget.key === 'collection' ? (
                      <CollectionMarker
                        id={PREVIEW_COLLECTION_ID}
                        size={layout.size}
                        shape={layout.shape}
                        direction={layout.direction}
                      />
                    ) : (
                      <widget.Marker
                        size={layout.size}
                        shape={layout.shape}
                        direction={layout.direction}
                      />
                    )}
                  </MagneticTile.Section>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
