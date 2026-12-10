/**
 * 右栏「空间」页签：外壳只负责把 `aui` 与「常驻可见」传给 {@link KnowledgeBrowser}。
 *
 * 版式（抬头 / 检索 / 列表 / 空态）都在 `knowledge-browser.tsx` 里，与 composer 不再共用入口。
 */
import type { useAui } from '@assistant-ui/react'

import { KnowledgeBrowser } from './knowledge-browser.tsx'

interface AsideKnowledgeProps {
  aui: ReturnType<typeof useAui>
}

function AsideKnowledge(props: AsideKnowledgeProps) {
  return (
    <KnowledgeBrowser
      aui={props.aui}
      active
    />
  )
}

export { AsideKnowledge }
