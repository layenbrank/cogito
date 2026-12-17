/**
 * agentd 的显式模块装配：名称唯一、依赖声明可校验、按声明顺序挂载、逆序释放。
 *
 * 路由模块本身只做挂载；横切依赖（配置、日志、闸门）仍由组合根注入，避免模块之间互相 import 成环。
 */

interface AgentModule<TTarget = unknown> {
  name: string
  requires?: readonly string[]
  mount(target: TTarget): void
  dispose?(): void | Promise<void>
}

function validateModules<T>(modules: readonly AgentModule<T>[]): void {
  const names = new Set<string>()
  for (const module of modules) {
    if (!module.name || names.has(module.name)) {
      throw new Error(`agent 模块名缺失或重复：${module.name || '(empty)'}`)
    }
    names.add(module.name)
  }
  for (const module of modules) {
    for (const required of module.requires ?? []) {
      if (!names.has(required)) {
        throw new Error(`agent 模块 ${module.name} 依赖未装配的模块 ${required}`)
      }
    }
  }
}

function mountAgentModules<TTarget>(
  target: TTarget,
  modules: readonly AgentModule<TTarget>[]
): void {
  validateModules(modules)
  for (const module of modules) module.mount(target)
}

async function disposeAgentModules<T>(modules: readonly AgentModule<T>[]): Promise<void> {
  for (const module of [...modules].reverse()) {
    await module.dispose?.()
  }
}

export { disposeAgentModules, mountAgentModules, validateModules }
export type { AgentModule }
