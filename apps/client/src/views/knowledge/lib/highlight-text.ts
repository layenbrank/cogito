interface HighlightSegment {
  text: string
  isMatch: boolean
}

/** 把命中查询词的片段标出来（用于侧栏搜索结果的简单高亮） */
function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (!text) return []
  if (tokens.length === 0) return [{ text, isMatch: false }]

  const escaped = tokens
    .slice()
    .sort(function (a, b) {
      return b.length - a.length
    })
    .map(function (token) {
      return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
  const pattern = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts = text.split(pattern)
  const segments: HighlightSegment[] = []
  for (const part of parts) {
    if (!part) continue
    const isMatch = tokens.some(function (token) {
      return part.toLowerCase() === token.toLowerCase()
    })
    const last = segments[segments.length - 1]
    if (last && last.isMatch === isMatch) last.text += part
    else segments.push({ text: part, isMatch })
  }
  return segments
}

export { splitHighlightSegments }
export type { HighlightSegment }
