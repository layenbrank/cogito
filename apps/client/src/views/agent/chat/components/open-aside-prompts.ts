/**
 * 从输入区 `::` 面板底部的「管理提示词」打开右栏「提示词」。
 * 由 `AgentChat`（展开右栏）与 `AgentAside`（切页签）各自订阅；
 * 输入区只负责发事件，不持有 aside 状态。
 */

const AGENT_OPEN_ASIDE_PROMPTS = 'agent:open-aside-prompts'

function openAsidePrompts() {
  window.dispatchEvent(new CustomEvent(AGENT_OPEN_ASIDE_PROMPTS))
}

function subscribeAsidePrompts(handler: () => void): () => void {
  function onEvent() {
    handler()
  }
  window.addEventListener(AGENT_OPEN_ASIDE_PROMPTS, onEvent)
  return function () {
    window.removeEventListener(AGENT_OPEN_ASIDE_PROMPTS, onEvent)
  }
}

export { AGENT_OPEN_ASIDE_PROMPTS, openAsidePrompts, subscribeAsidePrompts }
