/**
 * capture 可复用引擎：供磁贴、图库等其他模块按需嵌入。
 *
 * 契约：这里的每个导出都只依赖「一张图 + 交互画布」，不依赖 overlay 窗口、
 * `capture:*` 命令或截屏状态机。overlay 专用编排仍留在 `features/capture/capture.tsx`。
 *
 * 迁移计划（见 docs/apps/client/ 决策记录）：`capture.tsx` 后续逐步改为消费此入口，
 * 其他模块一律从 `@/features/capture/engine` 导入，不再直接引用 `components/*`。
 */

// 标注画布（Konva：图形渲染 / 命中 / 变换 / renderPng）
export { Annotation } from '@/features/capture/components/annotation'
export type { AnnotationHandle, AnnotationProps } from '@/features/capture/components/annotation'
export type { GraphicsEnum, GraphicsProps } from '@/features/capture/components/graphics'

// 框选
export {
  MIN_DRAG_PX,
  MULTI_POINT_GRAPHICS,
  POINT_SHAPES,
  RATIO_GRAPHICS,
  clampPointToSelection,
  constrainRatioPoint,
  constrainRatioRect,
  expandSelectionIDs,
  removeSelectionGroup
} from '@/features/capture/capture-selection'
export type { Point } from '@/features/capture/capture-selection'
export { MIN_SEL, clampSelectionRect } from '@/features/capture/components/selection-clamp'
export type { HandleType } from '@/features/capture/components/selection-clamp'

// 放大镜（像素级采样 / 取色 / 十字准星）
import Magnifier from '@/features/capture/components/magnifier'
export { Magnifier }

// OCR（调用 + 块级点选 + 图片划选层）
export { useCaptureOcr } from '@/features/capture/use-capture-ocr'
export { OcrSurface } from '@/features/capture/components/ocr-surface'
export { OcrTextOverlay } from '@/features/capture/components/ocr-text-overlay'
export type { OcrTextOverlayProps } from '@/features/capture/components/ocr-text-overlay'

// 长截屏控制条（采集 / 拼接 / 复制·保存·贴图）
export { LongCaptureBar } from '@/features/capture/components/long-capture-bar'
export type { LongCaptureBarProps } from '@/features/capture/components/long-capture-bar'
