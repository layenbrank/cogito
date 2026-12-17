import { useEffect, useState } from 'react'

import { findComponentLabel, findTileHint } from '@/constants/marketplace/tile-hints'
import {
  findNavigationIconSrc,
  findNavigationLabel
} from '@/features/magnetic-tile/mark.ts'
import { buildSurfaceStyle } from '@/features/magnetic-tile/surface-style'
import { TEXT_COLOR } from '@/views/marketplace/workspace/customize/colors.ts'
import {
  parseBackgroundImage,
  parseBackdrop,
  PREVIEW_TITLE_PLACEHOLDER,
  PREVIEW_URL_PLACEHOLDER,
  IMAGE_NONE,
  OPACITY_DEFAULT,
  type FormValues,
  type PicsumImage
} from '@/views/marketplace/workspace/customize/form'

interface PreviewProps {
  watched: Partial<FormValues>
  images: PicsumImage[]
  fallbackColor: string
  keptImageUrl: string | null
  component: MagneticTile.Component
}

const STAGE_PATTERN =
  'bg-muted/50 bg-[radial-gradient(circle_at_center,color-mix(in_oklab,var(--foreground)_10%,transparent)_0.6px,transparent_0.7px)] bg-size-[12px_12px]'

function ColorReadout(props: { label: string; hex: string }) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span
        aria-hidden
        className="size-3.5 rounded-[4px] ring-1 ring-foreground/10"
        style={{ backgroundColor: props.hex }}
      />
      {props.label}
      <span className="font-mono uppercase text-foreground/70">{props.hex}</span>
    </span>
  )
}

function Preview(props: PreviewProps) {
  const title = props.watched.title?.trim() || PREVIEW_TITLE_PLACEHOLDER
  const color = props.watched.color || props.fallbackColor
  const textColor = props.watched.textColor || TEXT_COLOR
  const url = props.watched.url?.trim() || ''
  const mark = props.watched.mark?.trim() || null
  const iconSrc = findNavigationIconSrc(mark, url || null)
  const label = findNavigationLabel(mark, title)
  const [isBrokenIcon, updateBrokenIcon] = useState(false)
  const showsIcon = Boolean(iconSrc) && !isBrokenIcon

  useEffect(
    function () {
      updateBrokenIcon(false)
    },
    [iconSrc]
  )

  const imageUrl = parseBackgroundImage(
    { image: props.watched.image || IMAGE_NONE },
    props.images,
    props.keptImageUrl
  )
  const componentLabel = findComponentLabel(props.component)
  const subtitle =
    props.component === 'navigation'
      ? url || PREVIEW_URL_PLACEHOLDER
      : findTileHint(props.component, componentLabel)

  const surfaceStyle = buildSurfaceStyle({
    round: '16px',
    textColor,
    background: {
      color,
      image: imageUrl,
      size: 'cover',
      position: 'center'
    },
    backdrop: parseBackdrop(
      props.watched.backdropBlur ?? 0,
      props.watched.backdropOpacity ?? OPACITY_DEFAULT
    )
  })

  return (
    <section className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden rounded-2xl bg-card shadow-sm">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">预览</h2>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs leading-4 text-muted-foreground">
            {componentLabel}
          </span>
        </div>
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span
            aria-hidden
            className="size-1.5 rounded-full bg-primary"
          />
          实时预览
        </span>
      </header>

      <div
        className={`flex min-h-0 flex-1 items-center justify-center overflow-auto p-6 ${STAGE_PATTERN}`}>
        <div
          className="relative aspect-[11/5] w-full max-w-[34rem] shrink-0 overflow-hidden rounded-2xl bg-cover bg-center bg-no-repeat shadow-lg ring-1 ring-foreground/5 transition-colors"
          style={surfaceStyle}>
          {props.component === 'navigation' ? (
            <div
              className="absolute top-4 left-4 flex size-12 items-center justify-center overflow-hidden rounded-xl text-lg font-semibold shadow-sm"
              style={{ backgroundColor: color, color: textColor }}
              aria-hidden>
              {showsIcon ? (
                <img
                  key={iconSrc}
                  src={iconSrc!}
                  alt=""
                  className="size-full object-contain p-1.5"
                  onError={function () {
                    updateBrokenIcon(true)
                  }}
                  onLoad={function () {
                    updateBrokenIcon(false)
                  }}
                />
              ) : (
                label
              )}
            </div>
          ) : null}
          <div className="absolute inset-0 flex flex-col justify-end bg-linear-to-t from-black/55 via-transparent to-transparent px-5 py-4">
            <p
              className="text-xl leading-[1.4] font-semibold"
              style={{ color: textColor }}>
              {title}
            </p>
            <p
              className="mt-1 truncate text-[13px]"
              style={{ color: textColor, opacity: 0.85 }}>
              {subtitle}
            </p>
          </div>
        </div>
      </div>

      <footer className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/60 px-4 py-3">
        <ColorReadout
          label="背景"
          hex={color}
        />
        <ColorReadout
          label="文字"
          hex={textColor}
        />
      </footer>
    </section>
  )
}

export type { PreviewProps }
export { Preview }
