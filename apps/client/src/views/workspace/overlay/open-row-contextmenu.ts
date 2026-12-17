/**
 * 用程序方式在行上触发右键菜单（供 hover `⋯` 按钮复用现有 ContextMenu 委托）。
 * 事件必须落在带 `data-tree-key` 的行元素上，菜单才会解析到该行。
 */
function openRowContextMenu(row: Element | null): void {
  if (!row) return
  const rect = row.getBoundingClientRect()
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: Math.round(rect.left + Math.min(40, rect.width / 2)),
    clientY: Math.round(rect.bottom - 2)
  })
  row.dispatchEvent(event)
}

export { openRowContextMenu }
