const cursorByPath = new Map<string, number>()

function rememberCursor(path: string, position: number): void {
  if (!path || position < 0) return
  cursorByPath.set(path, position)
}

function findCursor(path: string | null): number | null {
  if (!path) return null
  return cursorByPath.get(path) ?? null
}

export { findCursor, rememberCursor }
