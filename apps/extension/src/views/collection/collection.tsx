import { useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'

import { CollectionSurface } from '@/views/collection/surface.tsx'
import { useCollectionMembers } from '@/views/collection/use-collection-members.ts'

function wantsAddOpen(params: URLSearchParams) {
  return params.get('add') === '1'
}

/** 双击集合磁贴进入的集合页：成员网格、添加已有网址、移出集合。 */
export default function Collection() {
  const params = useParams()
  const [searchParams] = useSearchParams()
  const id = params.id?.trim() ?? ''
  const [stack, onUpdateStack] = useState<string[]>([id])

  // id 变了就把栈重置回它（渲染期调整 state，避免 effect 里同步 setState）
  const [prevID, setPrevID] = useState(id)
  if (prevID !== id) {
    setPrevID(id)
    onUpdateStack([id])
  }

  const currentId = stack[stack.length - 1] || id
  // 不拆解成员：`unbound-method` 会把“从对象里取出的函数”当成方法，
  // 这里都是无 this 的普通函数 / useState setter，用成员访问最直观
  const members = useCollectionMembers(currentId)
  const [isAddOpen, updateAddOpen] = useState(function () {
    return wantsAddOpen(searchParams)
  })

  if (!id) {
    return <p className="p-6 text-sm text-muted-foreground">缺少集合 id</p>
  }

  return (
    <CollectionSurface
      key={id}
      id={id}
      stack={stack}
      onUpdateStack={onUpdateStack}
      title={members.title}
      magneticTiles={members.magneticTiles}
      onUpdateMagneticTiles={members.onUpdateMagneticTiles}
      onReloadMembers={members.reloadMembers}
      isAddOpen={isAddOpen}
      onUpdateAddOpen={updateAddOpen}
    />
  )
}
