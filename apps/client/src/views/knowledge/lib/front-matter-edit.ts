interface FrontMatterEntry {
  key: string
  value: string
}

function parseFrontMatterEntries(raw: string | null): FrontMatterEntry[] {
  if (!raw) return []
  const entries: FrontMatterEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) continue
    const key = trimmed.slice(0, colon).trim()
    const value = trimmed.slice(colon + 1).trim()
    if (key) entries.push({ key, value })
  }
  return entries
}

function unquoteYamlValue(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"')
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function setFrontMatterEntry(raw: string | null, key: string, value: string): string {
  const cleanKey = key.trim()
  if (!cleanKey) return raw ?? ''
  const lines = (raw ?? '').split(/\r?\n/)
  const matcher = new RegExp(`^\\s*${cleanKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`)
  const index = lines.findIndex(function (line) {
    return matcher.test(line)
  })
  const nextLine = value.trim() ? `${cleanKey}: ${value}` : `${cleanKey}:`
  if (index >= 0) lines[index] = nextLine
  else lines.push(nextLine)
  return lines.join('\n').replace(/^\n+|\n+$/g, '')
}

function parseTagList(value: string): string[] {
  let body = value.trim()
  if (body.startsWith('[') && body.endsWith(']')) body = body.slice(1, -1)
  if (!body.trim()) return []
  return body
    .split(',')
    .map(function (tag) {
      return unquoteYamlValue(tag)
    })
    .filter(Boolean)
}

function formatTagList(tags: string[]): string {
  const clean = tags
    .map(function (tag) {
      return tag.trim()
    })
    .filter(Boolean)
  return clean.length ? `[${clean.join(', ')}]` : '[]'
}

export {
  formatTagList,
  parseFrontMatterEntries,
  parseTagList,
  setFrontMatterEntry,
  unquoteYamlValue
}
export type { FrontMatterEntry }
