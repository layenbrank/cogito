interface SourceEditorController {
  jumpToLine: (line: number) => void
  openFind: (withReplace: boolean) => void
}

let controller: SourceEditorController | null = null

function rememberSourceEditor(next: SourceEditorController | null): void {
  controller = next
}

function jumpSourceLine(line: number): boolean {
  if (!controller) return false
  controller.jumpToLine(line)
  return true
}

function openSourceFind(withReplace: boolean): boolean {
  if (!controller) return false
  controller.openFind(withReplace)
  return true
}

export { jumpSourceLine, openSourceFind, rememberSourceEditor }
export type { SourceEditorController }
