/**
 * 知识库（空间）的全局接线，都不依赖「空间页面是否打开」：
 * 本机 API/agent 代理开关、ACP ingest 分析器与入队桥、空间说明书（purpose/schema/overview）。
 */
import { analyzeWithAcp } from '@/views/knowledge/lib/ingest-acp-analyzer.ts'
import { registerIngestAnalyzer } from '@/views/knowledge/lib/ingest-analyze.ts'
import { bootstrapIngestEnqueueBridge } from '@/views/knowledge/lib/ingest-enqueue-bridge.ts'
import { bootstrapWikiApiConfig } from '@/views/knowledge/lib/wiki-api-config.ts'
import { bootstrapWikiContextBridge } from '@/views/knowledge/lib/wiki-context-bridge.ts'

import type { Plugin } from './plugin.ts'

const spacePlugin: Plugin = {
  name: 'space',
  setup() {
    // Rust 侧只是进程内状态，重启后要从设置里灌回去
    bootstrapWikiApiConfig()
    registerIngestAnalyzer(analyzeWithAcp)
    void bootstrapIngestEnqueueBridge().catch(function (error: unknown) {
      console.warn('[boot] ingest 入队桥安装失败', error)
    })
    bootstrapWikiContextBridge()
  }
}

export { spacePlugin }
