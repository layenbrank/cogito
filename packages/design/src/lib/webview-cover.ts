/**
 * Browser 子 webview 让位标记 —— **唯一**配置，用法对齐 `data-region`。
 *
 * - `data-webview="false"`：实体浮层；与浏览器占位区相交时暂停原生 webview
 * - `data-webview="true"`：**UI chrome / 指针捕获层**（拖拽遮罩、全屏 drag mask 等）；
 *   它本来就该盖住一切，但页面不需要为它让位，遮挡判定直接跳过
 * - 不写：按普通元素处理，未标记的实体浮层由 hit-test 兜底发现
 *
 * 与穿透用的 `data-region` 无关，不要混用。
 */

const WEBVIEW_COVER_SOLID = 'false' as const
/** 指针捕获 / 拖拽遮罩：盖住一切但不该触发让位 */
const WEBVIEW_COVER_CHROME = 'true' as const

const WEBVIEW_COVER_SELECTOR = `[data-webview='${WEBVIEW_COVER_SOLID}']` as const
const WEBVIEW_CHROME_SELECTOR = `[data-webview='${WEBVIEW_COVER_CHROME}']` as const

function webviewCoverProps(): { 'data-webview': typeof WEBVIEW_COVER_SOLID } {
  return { 'data-webview': WEBVIEW_COVER_SOLID }
}

function webviewChromeProps(): { 'data-webview': typeof WEBVIEW_COVER_CHROME } {
  return { 'data-webview': WEBVIEW_COVER_CHROME }
}

export {
  WEBVIEW_CHROME_SELECTOR,
  WEBVIEW_COVER_CHROME,
  WEBVIEW_COVER_SELECTOR,
  WEBVIEW_COVER_SOLID,
  webviewChromeProps,
  webviewCoverProps
}
