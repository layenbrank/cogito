/* eslint-disable no-var */

interface ImportMetaEnv {
  readonly VITE_APP_TITLE: string

  readonly VITE_ENGINE: string
  readonly VITE_COGITO: string
  readonly VITE_INTELLIGENCE: string
  readonly VITE_INTELLIGENCE_TOKEN?: string
  /**
   * 覆盖知识库 Embedding 的部署端点（裸主机名即可：客户端会依次尝试 OpenAI `/v1/embeddings`
   * 与 Ollama `/api/embed`）；留空 = 不烤默认值，由用户在设置里填写。
   */
  readonly VITE_EMBEDDING_ENDPOINT?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

type EnvURL = 'cogito' | 'engine' | 'intelligence'

interface Window {
  MediaStreamTrackProcessor: typeof MediaStreamTrackProcessor
}

var MediaStreamTrackProcessor: {
  prototype: MediaStreamTrackProcessor
  new (options: MediaStreamTrack): TransformStream
}

declare type Recordable<T = any> = Record<string, T>

declare module '*.contribution' {
  const src: string
  export default src
}
