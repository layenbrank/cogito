/**
 * 启动插件的最小契约 + 装配器。
 *
 * 装配表就是一串 `Plugin`（见 `boot/index.ts`）：
 * - `blocking: true` 的按数组顺序**串行 await**，失败直接冒泡到致命页（首屏依赖它）；
 * - 其余 fire-and-forget：装完即走，失败只留痕，不挡首屏。
 */
interface Plugin {
  /** 排查日志用的短名（`[boot] xxx 失败`） */
  name: string
  blocking?: boolean
  setup: () => void | Promise<void>
}

function isBlocking(plugin: Plugin): boolean {
  return plugin.blocking === true
}

/** 非阻塞插件：异步失败与非异步抛错都收在这里，不影响启动 */
function fire(plugin: Plugin): void {
  try {
    void Promise.resolve(plugin.setup()).catch(function (error) {
      console.warn(`[boot] ${plugin.name} 失败`, error)
    })
  } catch (error) {
    console.warn(`[boot] ${plugin.name} 失败`, error)
  }
}

/**
 * 按注册顺序装配。
 *
 * blocking 那批用 reduce 串起来（而不是 `for + await`）——语义就是「前一个完成才跑下一个」，
 * 也避免被静态检查当成「可并行的循环里在 await」。
 */
async function runPlugins(plugins: readonly Plugin[]): Promise<void> {
  await plugins.filter(isBlocking).reduce<Promise<void>>(function (chain, plugin) {
    return chain.then(function () {
      return plugin.setup()
    })
  }, Promise.resolve())
  for (const plugin of plugins) {
    if (!isBlocking(plugin)) fire(plugin)
  }
}

export { runPlugins }
export type { Plugin }
