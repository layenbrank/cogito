/**
 * 墙面对外发布 / 嵌套壳只读快照。
 *
 * 主窗把墙面快照写到同源 localStorage（dev 另走中继），嵌套壳只读 —— 后者没有 IPC，
 * 写操作本来就会失败（预览不该能改库）。
 */
import { adoptSnapshot, publishSnapshot } from '@/features/window/preview-snapshot'

import type { Plugin } from './plugin.ts'

/**
 * 主窗：挂发布器。
 * 内部只认真主窗 —— overlay 窗也跑这段 bootstrap，但它从不初始化镜像 store，
 * 发出去的是一面空墙，会把预览端盖成空的。
 */
const viewPlugin: Plugin = {
  name: 'view',
  setup() {
    publishSnapshot()
  }
}

/** 嵌套壳：没有 IPC，只读主窗发布的快照（必须先于渲染） */
const mirrorPlugin: Plugin = {
  name: 'mirror',
  blocking: true,
  setup() {
    adoptSnapshot()
  }
}

export { mirrorPlugin, viewPlugin }
