import { parseFrontMatter } from '@/views/knowledge/lib/front-matter.ts'

/**
 * 标题优先级：frontmatter `title` > 正文一级标题 > 文件名。
 * wiki 页的标题写在 frontmatter 里（正文从 ## 起），不读它就会把 slug 当标题。
 */
function findDocTitle(markdown: string, path: string | null): string {
  const frontTitle = parseFrontMatter(markdown)
    .frontMatter?.match(/^title:\s*(.+)$/m)?.[1]
    ?.trim()
    .replace(/^["']|["']$/g, '')
  if (frontTitle) return frontTitle

  const heading = markdown
    .split('\n')
    .find(function (line) {
      return line.startsWith('# ')
    })
    ?.replace(/^#\s+/, '')
    .trim()
  if (heading) return heading
  const name = path?.split(/[\\/]/).pop() ?? ''
  return name.replace(/\.md$/i, '') || '未命名笔记'
}

function toSafeFileName(title: string): string {
  return title
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 80)
}

export { findDocTitle, toSafeFileName }
