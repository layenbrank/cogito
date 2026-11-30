import { Avatar, AvatarFallback, AvatarImage } from '@cogito/design/components/avatar'
import clsx from 'clsx'
import { useState } from 'react'

import {
  findNavigationIconSrc,
  findNavigationLabel
} from '@/features/magnetic-tile/mark.ts'
import {
  MagneticTile,
  type MarkerProps
} from '@/features/magnetic-tile/magnetic-tile.tsx'
import styles from '@/features/magnetic-tiles/navigation/marker.module.scss'

type Props = Pick<MagneticTile, 'mark' | 'title'> &
  Omit<MarkerProps, 'children'> & {
    /** overlay 可能未带 url；与 mark 解析 favicon 同源 */
    url?: string | null
  }

/** 形状圆角：design Avatar 无 shape prop，改为圆角类（矩形取圆角矩形） */
const SHAPE_RADIUS: Record<MarkerProps['shape'], string> = {
  circle: 'rounded-full',
  square: 'rounded-sm',
  rectangle: 'rounded-md'
}

export default function Marker(props: Props) {
  const label = findNavigationLabel(props.mark, props.title)
  const iconSrc = findNavigationIconSrc(props.mark, props.url)
  /**
   * 记「哪一张图标加载失败」，而不是一个布尔：
   * 图标地址一变，`failedSrc !== iconSrc` 自动恢复成可尝试状态，不需要 effect 去清。
   */
  const [failedSrc, updateFailedSrc] = useState<string | null>(null)
  const radius = SHAPE_RADIUS[props.shape]
  const showsImage = Boolean(iconSrc) && failedSrc !== iconSrc

  return (
    <MagneticTile.Marker
      size={props.size}
      direction={props.direction}
      shape={props.shape}
      className={clsx([
        styles.marker,
        props.size,
        props.direction,
        props.shape
      ])}>
      <Avatar
        className={clsx(
          // design Avatar 自带 after 描边环；磁贴只要色块 / 图标
          'after:hidden overflow-hidden',
          styles.avatar,
          radius
        )}>
        {showsImage ? (
          <AvatarImage
            src={iconSrc!}
            alt=""
            className={clsx('size-full rounded-none object-contain', radius)}
            onError={function () {
              updateFailedSrc(iconSrc)
            }}
          />
        ) : null}
        <AvatarFallback
          className={clsx(
            'size-full bg-transparent text-[1em] text-inherit',
            radius
          )}>
          {label}
        </AvatarFallback>
      </Avatar>
    </MagneticTile.Marker>
  )
}
