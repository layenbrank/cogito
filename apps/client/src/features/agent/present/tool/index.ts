/**
 * 工具结果解析的对外表面。按关注点分文件，导出名与本目录合并前完全一致。
 */
export { parseToolOutputText } from './shared'
export { findCodeLanguage } from './family'
export type { CodeHighlightLanguage } from './family'
export type { ParsedFileTreeNode, ParsedToolSpecial, ParsedToolCard } from './tree'
export { findWritePath, parseWriteTexts, parseWholeFileTexts, parseFragmentPair, readWritePairs, buildLineDiff, parseWriteCodeDiff, fetchWriteCodeDiff, parseWriteChurn, parseWriteDiffStat, findBaseName } from './diff'
export type { WriteDiffStat, WriteDiffKind, WriteDiffLine, WriteCodeDiff, WriteTextPair } from './diff'
export { extractQuery, extractWebQuery, parseWebSources } from './web'
export type { WebSource } from './web'
export { parseCalendarEvents, toClockLabel, toTimelineEvents } from './calendar'
export type { CalendarEvent } from './calendar'
export { parseRetrievalHits } from './retrieval'
export type { RetrievalHit } from './retrieval'
export { parseToolCard, parseToolCardAsync, mapToolCallState } from './state'
