import { Icon } from '@iconify/react/offline'
import { useEffect, useState, type CSSProperties } from 'react'

import {
  MagneticTile,
  type MarkerProps
} from '@/features/magnetic-tile/magnetic-tile.tsx'
import { markerClass } from '@/features/magnetic-tile/marker'
import { findGalleryGrid } from '@/features/magnetic-tiles/gallery/layout'
import styles from '@/features/magnetic-tiles/gallery/marker.module.scss'
import {
  fetchGalleryMarkerThumbs,
  readGalleryMarkerThumbs
} from '@/features/magnetic-tiles/gallery/preview-cache'

type Props = Omit<MarkerProps, 'children'>

/**
 * 图库磁贴：拼贴网格的列 / 行由 `findGalleryGrid` 按形状与档位算出，
 * 图片一律 object-fit: cover 填满格子，多出来的图聚合成最后一格的 `+N`。
 */
function Marker(props: Props) {
  const [thumbs, onThumbs] = useState(function () {
    return readGalleryMarkerThumbs() ?? []
  })

  useEffect(function () {
    let active = true
    void fetchGalleryMarkerThumbs().then(function (next) {
      if (active) onThumbs(next)
    })
    return function () {
      active = false
    }
  }, [])

  const grid = findGalleryGrid(props.size, props.shape, props.direction, thumbs.length)
  const visible = thumbs.slice(0, grid.capacity)
  const rest = thumbs.length - visible.length
  const gridStyle = {
    '--cell-gap': `${grid.gap}px`,
    gridTemplateColumns: `repeat(${grid.cols}, minmax(0, 1fr))`,
    gridTemplateRows: `repeat(${grid.rows}, minmax(0, 1fr))`
  } as CSSProperties

  return (
    <MagneticTile.Marker
      {...props}
      className={markerClass(
        styles,
        props.size,
        props.shape,
        props.direction,
        styles[grid.variant],
        rest > 0 ? styles.hasMore : null
      )}>
      {visible.length === 0 ? (
        <span
          className={styles.empty}
          aria-hidden>
          <Icon
            icon="lucide:images"
            className={styles.emptyIcon}
          />
        </span>
      ) : (
        <div
          className={styles.mosaic}
          style={gridStyle}
          data-count={String(visible.length)}
          data-more={String(rest)}>
          {visible.map(function (src, index) {
            // 圆形只有一个圆形内容器，压一层遮罩会把整张贴黑；只显示首图
            const showsMore = index === visible.length - 1 && rest > 0 && grid.variant !== 'circle'
            return (
              <span
                key={`${src}-${index}`}
                className={styles.cell}>
                <img
                  src={src}
                  alt=""
                  className={styles.image}
                  loading="lazy"
                  decoding="async"
                />
                {showsMore ? <span className={styles.more}>+{rest}</span> : null}
              </span>
            )
          })}
        </div>
      )}
    </MagneticTile.Marker>
  )
}

export default Marker
