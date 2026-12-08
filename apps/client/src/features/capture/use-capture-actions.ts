import type { RefObject } from 'react'

import type { PresentInput } from '@/components/contextmenu/host'
import {
  copyAnnotations,
  deleteAnnotations,
  groupAnnotations,
  moveAnnotationsLayer,
  toggleAnnotationsLock,
  ungroupAnnotations
} from '@/features/capture/capture-annotation-ops'
import { buildCaptureContextMenuItems } from '@/features/capture/capture-context-menu'
import {
  expandSelectionIDs,
  removeSelectionGroup
} from '@/features/capture/capture-selection'
import type { AnnotationHandle } from '@/features/capture/components/annotation'
import type { GraphicsEnum, GraphicsProps } from '@/features/capture/components/graphics'
import { buildCaptureExport } from '@/features/capture/capture-export'
import type { CaptureHistorySnapshot } from '@/features/capture/use-capture-history'
import type { Phase } from '@/features/capture/use-capture-stage'

/** 工具栏可改的默认样式字段（与 `Setting.CaptureStyle` 同形） */
type CaptureStylePatch = Partial<{
  color: string
  thickness: number
  filled: boolean
  opacity: number
  fontSize: number
}>

interface CaptureActionsInput {
  annotations: GraphicsProps[]
  selectedIDs: string[]
  selection: { x: number; y: number; w: number; h: number } | null
  phase: Phase
  annotationRef: RefObject<AnnotationHandle | null>
  presentContextMenu: (payload: PresentInput) => void
  commitHistory: (next: GraphicsProps[], selectedIDs?: string[]) => void
  undo: () => CaptureHistorySnapshot | null
  redo: () => CaptureHistorySnapshot | null
  resetHistory: () => void
  resetDragState: () => void
  onUpdateAnnotations: (next: GraphicsProps[]) => void
  onUpdateSelectedIDs: (ids: string[]) => void
  onUpdateSelectedID: (id: string | null) => void
  onUpdateColor: (color: string) => void
  onUpdateThickness: (thickness: number) => void
  onUpdateFilled: (filled: boolean) => void
  onUpdateOpacity: (opacity: number) => void
  onUpdateFontSize: (fontSize: number) => void
  /** 工具栏直改样式时持久化默认值（debounce 由上层做）；选中标注不改默认值 */
  onCommitStyle?: (patch: CaptureStylePatch) => void
  onUpdateGraphics: (shape: GraphicsEnum | null) => void
  onUpdatePhase: (phase: Phase) => void
  onUpdateSelection: (selection: { x: number; y: number; w: number; h: number } | null) => void
  onExit?: () => void
  onTexture?: (input: { src: string; w: number; h: number }) => void
  /** 重新抓一帧（会先整体重置）；不传则只重置不重拍 */
  onRetake?: () => void
  sessionID: string
  onHistoryWritten?: () => void
}

function useCaptureActions(input: CaptureActionsInput) {
  function commitSelection(nextIDs: string[]) {
    input.onUpdateSelectedIDs(nextIDs)
    input.onUpdateSelectedID(nextIDs[nextIDs.length - 1] ?? null)
  }

  function syncToolbarFromAnnotation(item: GraphicsProps) {
    input.onUpdateColor(item.color)
    input.onUpdateThickness(item.thickness ?? 2)
    if (item.opacity !== null && item.opacity !== undefined) input.onUpdateOpacity(item.opacity)
    if (item.filled !== null && item.filled !== undefined) input.onUpdateFilled(item.filled)
    if (item.fontSize !== null && item.fontSize !== undefined) {
      input.onUpdateFontSize(item.fontSize)
    }
  }

  function restoreSnapshot(snapshot: CaptureHistorySnapshot) {
    input.onUpdateAnnotations(snapshot.annotations)
    const valid = snapshot.selectedIDs.filter(function (id) {
      return snapshot.annotations.some(function (a) {
        return a.id === id
      })
    })
    commitSelection(valid)
  }

  function handleUndo() {
    const snapshot = input.undo()
    if (!snapshot) return
    restoreSnapshot(snapshot)
  }

  function handleRedo() {
    const snapshot = input.redo()
    if (!snapshot) return
    restoreSnapshot(snapshot)
  }

  function handleDelete() {
    if (input.selectedIDs.length === 0) return
    const ids = expandSelectionIDs(input.selectedIDs, input.annotations)
    const next = deleteAnnotations(input.annotations, ids)
    input.onUpdateAnnotations(next)
    input.commitHistory(next, [])
    commitSelection([])
  }

  function handleUpdateGraphics(next: GraphicsEnum | null) {
    input.onUpdateGraphics(next)
    if (next) {
      input.onUpdatePhase('annotating')
      // 进工具清空选中：工具激活期间不挂变换手柄（见 use-controller），
      // 旧选中留着只会在退出工具时突然冒出一堆多选
      commitSelection([])
      return
    }
    if (input.selection) input.onUpdatePhase('editing')
  }

  function handleSelect(id: string | null, options?: { additive?: boolean }) {
    if (!id) {
      commitSelection([])
      return
    }
    const current = input.annotations.find(function (a) {
      return a.id === id
    })
    if (!current) return

    if (options?.additive) {
      const exists = input.selectedIDs.includes(id)
      const nextIDs = exists
        ? removeSelectionGroup(input.selectedIDs, id, input.annotations)
        : expandSelectionIDs([...input.selectedIDs, id], input.annotations)
      commitSelection(nextIDs)
    } else {
      commitSelection(expandSelectionIDs([id], input.annotations))
    }
    syncToolbarFromAnnotation(current)
  }

  function handleSelectMany(ids: string[], options?: { additive?: boolean }) {
    const additive = options?.additive === true
    // 普通框选替换选中，Shift 框选并入；什么都没框到时保持原选中不动
    const merged = additive ? [...input.selectedIDs, ...ids] : ids
    if (merged.length === 0) return

    const expanded = expandSelectionIDs(merged, input.annotations)
    if (expanded.length === 0) return
    commitSelection(expanded)
    const primaryID = expanded[expanded.length - 1]
    const current = primaryID
      ? input.annotations.find(function (a) {
          return a.id === primaryID
        })
      : undefined
    if (current) syncToolbarFromAnnotation(current)
  }

  function writeAnnotations(next: GraphicsProps[], nextSelection?: string[]) {
    input.onUpdateAnnotations(next)
    input.commitHistory(next, nextSelection ?? input.selectedIDs)
    if (nextSelection) commitSelection(nextSelection)
  }

  function handleContextMenuAnnotation(payload: {
    id: string
    clientX: number
    clientY: number
    keepSelection?: boolean
  }) {
    const target = input.annotations.find(function (a) {
      return a.id === payload.id
    })
    if (!target) return

    let menuIDs = input.selectedIDs
    if (!payload.keepSelection && !input.selectedIDs.includes(payload.id)) {
      if (target.groupID) {
        menuIDs = input.annotations
          .filter(function (a) {
            return a.groupID === target.groupID
          })
          .map(function (a) {
            return a.id
          })
      } else {
        menuIDs = [payload.id]
      }
      commitSelection(menuIDs)
      syncToolbarFromAnnotation(target)
    } else if (menuIDs.length === 0) {
      menuIDs = [payload.id]
    }

    const actionIDs = menuIDs.includes(payload.id) ? menuIDs : [payload.id]
    const items = buildCaptureContextMenuItems({
      annotations: input.annotations,
      target,
      actionIDs,
      actions: {
        moveLayer(ids, direction) {
          const next = moveAnnotationsLayer(input.annotations, ids, direction)
          if (next) writeAnnotations(next)
        },
        group(ids) {
          const next = groupAnnotations(input.annotations, ids)
          if (next) writeAnnotations(next, ids)
        },
        ungroup(groupID) {
          writeAnnotations(ungroupAnnotations(input.annotations, groupID))
        },
        toggleLock(ids) {
          const result = toggleAnnotationsLock(input.annotations, ids)
          if (!result) return
          input.onUpdateAnnotations(result.next)
          input.commitHistory(result.next, result.nextLocked ? [] : input.selectedIDs)
          if (result.nextLocked) commitSelection([])
        },
        copy(ids) {
          const result = copyAnnotations(input.annotations, ids)
          if (result) writeAnnotations(result.next, result.cloneIDs)
        },
        remove(ids) {
          writeAnnotations(deleteAnnotations(input.annotations, ids), [])
        }
      }
    })

    input.presentContextMenu({
      x: payload.clientX,
      y: payload.clientY,
      items
    })
  }

  function handleAnnotationChange(next: GraphicsProps, options?: { history?: boolean }) {
    const shouldCommit = options?.history !== false
    const updated = input.annotations.map(function (v) {
      return v.id === next.id ? next : v
    })
    input.onUpdateAnnotations(updated)
    if (shouldCommit) input.commitHistory(updated, input.selectedIDs)
  }

  function handleAnnotationsBatchChange(nexts: GraphicsProps[]) {
    if (nexts.length === 0) return
    const map = new Map(
      nexts.map(function (item) {
        return [item.id, item] as const
      })
    )
    const updated = input.annotations.map(function (v) {
      return map.get(v.id) ?? v
    })
    input.onUpdateAnnotations(updated)
    input.commitHistory(updated, input.selectedIDs)
  }

  function updateSelectedProperty(patch: Partial<GraphicsProps>) {
    if (input.selectedIDs.length === 0) return
    const ids = expandSelectionIDs(input.selectedIDs, input.annotations)
    const idSet = new Set(ids)
    const updated = input.annotations.map(function (v) {
      return idSet.has(v.id) ? { ...v, ...patch } : v
    })
    input.onUpdateAnnotations(updated)
    input.commitHistory(updated, input.selectedIDs)
  }

  function handleUpdateColor(next: string) {
    input.onUpdateColor(next)
    input.onCommitStyle?.({ color: next })
    updateSelectedProperty({ color: next })
  }
  function handleUpdateThickness(next: number) {
    input.onUpdateThickness(next)
    input.onCommitStyle?.({ thickness: next })
    updateSelectedProperty({ thickness: next })
  }
  function handleUpdateFilled(next: boolean) {
    input.onUpdateFilled(next)
    input.onCommitStyle?.({ filled: next })
    updateSelectedProperty({ filled: next })
  }
  function handleUpdateOpacity(next: number) {
    input.onUpdateOpacity(next)
    input.onCommitStyle?.({ opacity: next })
    updateSelectedProperty({ opacity: next })
  }
  function handleUpdateFontSize(next: number) {
    input.onUpdateFontSize(next)
    input.onCommitStyle?.({ fontSize: next })
    updateSelectedProperty({ fontSize: next })
  }

  /** 清空当前选区与标注，回到初始选择态（不重新抓屏） */
  function resetStage() {
    input.onUpdateSelection(null)
    input.onUpdateGraphics(null)
    commitSelection([])
    input.onUpdateAnnotations([])
    input.onUpdatePhase('selecting')
    input.resetDragState()
    input.resetHistory()
  }

  /** 重新截图：整体重来（清空标注后让上层重新抓帧） */
  function handleRefresh() {
    resetStage()
    input.onRetake?.()
  }

  function handleEscape() {
    if (input.phase === 'annotating') {
      handleUpdateGraphics(null)
      return
    }
    if (input.selectedIDs.length > 0) {
      handleSelect(null)
      return
    }
    // 窗口选择阶段（还没落定选区）直接退出：悬停会自动选中，
    // 若在这里只清空选区，就变成需要按两次 ESC
    if (input.phase === 'selecting') {
      input.onExit?.()
      return
    }
    if (input.selection) {
      resetStage()
      return
    }
    input.onExit?.()
  }

  const exportActions = buildCaptureExport({
    annotationRef: input.annotationRef,
    sessionID: input.sessionID,
    onExit: input.onExit,
    onTexture: input.onTexture,
    onHistoryWritten: input.onHistoryWritten
  })

  return {
    handleUndo,
    handleRedo,
    handleDelete,
    handleUpdateGraphics,
    handleSelect,
    handleSelectMany,
    handleContextMenuAnnotation,
    handleAnnotationChange,
    handleAnnotationsBatchChange,
    handleUpdateColor,
    handleUpdateThickness,
    handleUpdateFilled,
    handleUpdateOpacity,
    handleUpdateFontSize,
    handleRefresh,
    handleEscape,
    ...exportActions
  }
}

export { useCaptureActions }
