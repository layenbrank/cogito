import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'

import type { BoothBucket } from '@/constants/marketplace/buckets'
import { BoothCard } from '@/views/marketplace/workspace/booth/card.tsx'
import { MarketplaceContext } from '@/views/marketplace/workspace/context.tsx'
import { EmptyHint } from '@/views/marketplace/workspace/empty-hint'
import { MOTION } from '@/views/marketplace/workspace/lib/motion.ts'
import { findBoothTiles } from '@/views/marketplace/workspace/lib/tiles.ts'
import { useMirrorStore } from '@/stores/mirror.ts'

type SectionProps = {
  bucket: BoothBucket
}

function Section(props: SectionProps) {
  const listRef = useRef<HTMLDivElement>(null)
  const [scrollRoot, onUpdateScrollRoot] = useState<Element | null>(null)
  const { query, onUpdateQuery, onUpdateBoothBucket } = useContext(MarketplaceContext)
  const isReducedMotion = !!useReducedMotion()
  const magneticTiles = useMirrorStore(function (state) {
    return state.magneticTiles
  })

  const featureTiles = useMemo(
    function () {
      return findBoothTiles(magneticTiles, props.bucket, query)
    },
    [magneticTiles, props.bucket, query]
  )

  const isEmpty = featureTiles.length === 0

  useLayoutEffect(
    function () {
      if (isEmpty) {
        onUpdateScrollRoot(null)
        return
      }
      onUpdateScrollRoot(listRef.current)
    },
    [isEmpty]
  )

  const hasQuery = query.trim().length > 0
  const listMotion = MOTION.listContainer(isReducedMotion)
  const itemMotion = MOTION.listItem(isReducedMotion)

  if (isEmpty) {
    return (
      <EmptyHint
        description={hasQuery ? '未找到匹配磁贴' : '该分类暂无磁贴'}
        actionLabel={hasQuery ? '清除搜索' : props.bucket !== 'all' ? '查看全部' : undefined}
        onAction={
          hasQuery
            ? function () {
                onUpdateQuery('')
              }
            : props.bucket !== 'all'
              ? function () {
                  onUpdateBoothBucket('all')
                }
              : undefined
        }
      />
    )
  }

  return (
    <m.div
      ref={listRef}
      className={[
        'grid min-h-0 flex-1 auto-rows-min content-start gap-3 overflow-auto scroll-smooth p-0.5',
        /* 抬高列地板；必须是 auto-fill 而不是 auto-fit：auto-fit 会把空列折叠，
           列数跟着磁贴数量变 —— 只剩 1 张时整行塌成一列，配合卡片上的 aspect-[4/5]
           就直接被拉成整屏高的巨型卡（越少越明显）。auto-fill 保留空列，
           卡片宽度只由容器宽度决定，1 张和 3 张一样大。 */
        'grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))]'
      ].join(' ')}
      {...listMotion}>
      {featureTiles.map(function (tile) {
        return (
          <m.div
            key={tile.id}
            {...itemMotion}>
            <BoothCard
              tile={tile}
              scrollRoot={scrollRoot}
            />
          </m.div>
        )
      })}
    </m.div>
  )
}

export default Section
