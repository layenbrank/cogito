
import { isEmpty } from 'lodash-es'
import type { StateCreator } from 'zustand'
import { create } from 'zustand'
import { devtools } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'

import { GET_MIRRORS, POST_MIRRORS, PATCH_MIRRORS, DELETE_MIRRORS } from '@/apis/mirror'
import { GET_MAGNETIC_TILES, POST_MAGNETIC_TILES, PATCH_MAGNETIC_TILES, DELETE_MAGNETIC_TILES } from '@/apis/magnetic-tile'

type MirrorWrite = Mirror.Write
type MagneticTileWrite = MagneticTile.Write
type MirrorUpdate = Mirror.Update
type MagneticTileUpdate = MagneticTile.Update

export type { MagneticTileUpdate, MagneticTileWrite, MirrorUpdate, MirrorWrite }

type MirrorPayload = {
  mirror: Mirror
  magneticTiles: MagneticTile[]
}

interface MirrorSlice {
  mirrors: Mirror[]
  active: {
    mirror: Mirror | null
    magneticTile: MagneticTile | null
  }

  toReadMirror: (ID: string) => Promise<Mirror | null>
  /** 预取镜像与磁贴，不写 store（切换时与退场并行） */
  toFetchMirrorPayload: (ID: string) => Promise<MirrorPayload | null>
  /** 原子提交预取结果 */
  toCommitMirrorPayload: (payload: MirrorPayload) => void
  toInsertMirror: (values: MirrorWrite[]) => Promise<void>
  toUpdateMirror: (values: MirrorUpdate[]) => Promise<void>
  toRemoveMirror: (keys: string[]) => Promise<void>

  toUpdateMirrors: (mirrors: Mirror[]) => void
  toInitialize: () => Promise<void>
}

interface MagneticTileSlice {
  magneticTiles: MagneticTile[]

  toReadMagneticTile: (ID: string) => Promise<MagneticTile | null>
  toInsertMagneticTile: (values: MagneticTileWrite[]) => Promise<string[]>
  toUpdateMagneticTile: (values: MagneticTileUpdate[]) => Promise<void>
  toRemoveMagneticTile: (keys: string[]) => Promise<void>

  toUpdateMagneticTiles: (magneticTiles: MagneticTile[]) => void
}

/** 完整 Store 类型 */
type MirrorStore = MirrorSlice & MagneticTileSlice

/** 切片创建器类型 */
type SliceCreator<T> = StateCreator<
  MirrorStore,
  [['zustand/devtools', never], ['zustand/immer', never]],
  [],
  T
>

/** 拖拽重排：change 仅含 index 时跳过 toReadMirror */
function isIndexOnlyUpdate(values: MagneticTileUpdate[]) {
  if (!values.length) return false
  return values.every(function (item) {
    const keys = Object.keys(item.change)
    return keys.length > 0 && keys.every(function (key) {
      return key === 'index'
    })
  })
}

const mirrorSlice: SliceCreator<MirrorSlice> = function (setters, getters) {
  return {
    mirrors: [],
    active: { mirror: null, magneticTile: null },

    async toReadMirror(ID: string) {
      const mirror = getters().mirrors.find((m) => m.id === ID) ?? null
      setters(
        (state) => {
          state.active.mirror = mirror
          state.active.magneticTile = null
        },
        false,
        'toReadMirror'
      )
      if (mirror?.id) {
        const magneticTiles = await GET_MAGNETIC_TILES<MagneticTile[]>({ mirrorID: mirror.id })
        getters().toUpdateMagneticTiles(
          magneticTiles.filter((a) => !a.collectionID).toSorted((a, b) => a.index - b.index)
        )
      }
      return mirror
    },

    async toFetchMirrorPayload(ID: string) {
      const mirror = getters().mirrors.find(function (item) {
        return item.id === ID
      })
      if (!mirror) return null
      const magneticTiles = await GET_MAGNETIC_TILES<MagneticTile[]>({ mirrorID: mirror.id })
      return {
        mirror,
        magneticTiles: magneticTiles
          .filter(function (tile) {
            return !tile.collectionID
          })
          .toSorted(function (a, b) {
            return a.index - b.index
          })
      }
    },

    toCommitMirrorPayload(payload) {
      setters(
        function (state) {
          state.active.mirror = payload.mirror
          state.active.magneticTile = null
          state.magneticTiles = payload.magneticTiles
        },
        false,
        'toCommitMirrorPayload'
      )
    },

    async toInsertMirror(values: MirrorWrite[]) {
      const params = values.length === 1 ? values[0] : values
      await POST_MIRRORS(params)
      const mirrors = await GET_MIRRORS<Mirror[]>()
      getters().toUpdateMirrors(mirrors.toSorted((a, b) => a.index - b.index))
    },

    async toUpdateMirror(values: MirrorUpdate[]) {
      const params = values.length === 1 ? values[0] : values
      await PATCH_MIRRORS(params)
      const mirrors = await GET_MIRRORS<Mirror[]>()
      getters().toUpdateMirrors(mirrors.toSorted((a, b) => a.index - b.index))
    },

    async toRemoveMirror(keys: string[]) {
      const params = keys.length === 1 ? keys[0] : keys
      await DELETE_MIRRORS(params)
      const mirrors = await GET_MIRRORS<Mirror[]>()
      getters().toUpdateMirrors(mirrors.toSorted((a, b) => a.index - b.index))
    },

    toUpdateMirrors(mirrors) {
      setters(
        function (state) {
          state.mirrors = mirrors
          const activeID = state.active.mirror?.id
          if (!activeID) return
          const next = mirrors.find(function (mirror) {
            return mirror.id === activeID
          })
          if (next) state.active.mirror = next
        },
        false,
        'toUpdateMirrors'
      )
    },

    async toInitialize() {
      const mirrors = await GET_MIRRORS<Mirror[]>()
      getters().toUpdateMirrors(
        mirrors.toSorted(function (a, b) {
          return a.index - b.index
        })
      )

      const [first] = getters().mirrors
      if (!first) return

      const activeMirror = getters().active.mirror
      await getters().toReadMirror(activeMirror?.id ?? first.id)

      const [firstApp] = getters().magneticTiles
      if (firstApp && !getters().active.magneticTile) {
        await getters().toReadMagneticTile(firstApp.id)
      }
    }
  }
}

const magneticTileSlice: SliceCreator<MagneticTileSlice> = function (setters, getters) {
  return {
    magneticTiles: [],

    async toReadMagneticTile(ID: string) {
      const magneticTiles = await GET_MAGNETIC_TILES<MagneticTile[]>({ id: ID })
      const [magneticTile] = magneticTiles
      setters(
        (state) => {
          state.active.magneticTile = magneticTile ?? null
        },
        false,
        'toReadMagneticTile'
      )
      return magneticTile
    },

    /** 写入磁贴；返回后端生成的主键（供「新建集合并移入」这类需要 id 的调用方使用） */
    async toInsertMagneticTile(values: MagneticTileWrite[]): Promise<string[]> {
      if (isEmpty(values)) return []
      const params = values.length === 1 ? values[0] : values
      const ids = await POST_MAGNETIC_TILES<string[]>(params)

      const writes = Array.isArray(params) ? params : [params]
      const writtenMirrorIDs = new Set(
        writes.map(function (write) {
          return write.mirrorID
        })
      )
      const activeMirrorID = getters().active.mirror?.id
      // 仅当写入目标包含当前 active 时刷新列表，避免切到其它镜像
      if (activeMirrorID && writtenMirrorIDs.has(activeMirrorID)) {
        await getters().toReadMirror(activeMirrorID)
      }
      return ids
    },

    async toUpdateMagneticTile(values: MagneticTileUpdate[]) {
      const mirrorID = getters().active.mirror?.id
      if (!mirrorID) return
      const params = values.length === 1 ? values[0] : values
      await PATCH_MAGNETIC_TILES(params)
      // index-only（拖拽重排）乐观序已是真相，跳过全量重读避免松手二次抖动
      if (isIndexOnlyUpdate(values)) return
      await getters().toReadMirror(mirrorID)
    },

    async toRemoveMagneticTile(keys: string[]) {
      const mirrorID = getters().active.mirror?.id
      if (!mirrorID) return
      const params = keys.length === 1 ? keys[0] : keys
      await DELETE_MAGNETIC_TILES(params)
      await getters().toReadMirror(mirrorID)
    },

    toUpdateMagneticTiles(magneticTiles) {
      setters({ magneticTiles }, false, 'toUpdateMagneticTiles')
    }
  }
}

const useMirrorStore = create<MirrorStore>()(
  devtools(
    immer(function (...args) {
      return {
        ...mirrorSlice(...args),
        ...magneticTileSlice(...args)
      }
    }),
    {
      name: 'MirrorStore',
      enabled: import.meta.env.DEV
    }
  )
)

export { useMirrorStore }
