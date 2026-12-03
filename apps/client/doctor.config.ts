import { defineConfig } from 'react-doctor/api'

/**
 * React Doctor 配置（apps/client）
 *
 * `host.tsx`：oxlint-plugin-react-doctor 在分析 `<MenuLayer …>` 用法时会抛
 * `Cannot read properties of undefined (reading 'type')`，整次 lint 批次失败。
 * 排除该文件后其余源码可完整扫描；待上游插件修复后移除此忽略。
 *
 * `src-tauri/.cursor/**`：agent skill / 工具脚本，不是客户端产物。
 */
export default defineConfig({
  ignore: {
    files: ['src/components/contextmenu/host.tsx', 'src-tauri/.cursor/**'],
    // Monaco 必须静态挂 worker；agent-loop / morph 串行 await 为有意语义
    overrides: [
      {
        // Monaco 必须静态挂 worker（悬停/诊断/补全都依赖同一个实例），无法改成按需 import
        files: [
          'src/lib/monaco-environment.ts',
          'src/lib/monaco-theme.ts',
          'src/views/code/workspace/code.tsx',
          'src/views/code/lib/monaco-models.ts',
          'src/views/code/workspace/monaco-host.tsx',
          'src/views/code/workspace/problems.tsx',
          'src/views/knowledge/workspace/source-editor.tsx'
        ],
        rules: ['react-doctor/prefer-dynamic-import']
      },
      {
        // 有意逐条串行：
        // - agent-loop / morph：同一会话的 ACP 请求必须按用户顺序发出
        // - attachment：附加顺序 = 用户选择顺序，并行会让会话里的文件顺序错乱
        // - stores/gallery：日期补齐是后台清扫，逐条探测 + 逐条落库，避免并发拉起大量探测进程
        // - code/lib/fs：深度遍历要在达到条数上限时立刻停止，改并行会破坏 limit 语义
        // - background-turn：事件流按序消费是语义本身（`await` 等新事件），不是可并行的独立工作
        files: [
          'src/features/agent/model/agent-loop.ts',
          'src/features/agent/acp/background-turn.ts',
          'src/databases/morph.ts',
          'src/stores/morph.ts',
          'src/features/agent/attachment.ts',
          'src/stores/gallery.ts',
          'src/views/code/lib/fs.ts',
          'src/stores/signboard.ts',
          'src/views/bookmark/import/mount.ts'
        ],
        rules: ['react-doctor/async-await-in-loop']
      },
      {
        // 复位本来就在 finally 里，只是外面套了 `if (!cancelled)` 守卫（effect 重跑/卸载后不再碰 state）。
        // 分析器看不穿这个守卫；去掉守卫又会撞上 no-state-update-after-await-in-effect，故此处显式豁免。
        files: [
          'src/views/agent/chat/components/composer-context-menu.tsx',
          'src/views/agent/chat/components/composer-triggers.tsx',
          'src/views/agent/chat/components/workspace-file-picker.tsx',
          'src/views/agent/settings/sections/extensions.tsx',
          'src/views/agent/settings/sections/tool-permissions.tsx',
          'src/views/agent/chat/components/aside-skills.tsx',
          'src/views/agent/chat/components/extensions-pane.tsx',
          'src/views/agent/chat/components/knowledge-browser.tsx',
          'src/views/agent/settings/sections/diagnostics.tsx',
          'src/views/agent/settings/sections/use-model-inventory.ts'
        ],
        rules: ['react-doctor/no-loading-flag-reset-outside-finally']
      },
      {
        // 全局键注册/回滚共用一个串行队列与 activeBindings，必须逐个执行；并行会与管理器状态竞态
        files: ['src/keyboard/global.ts'],
        rules: ['react-doctor/async-await-in-loop']
      },
      {
        // 编排卡整块可点是有意的，键盘路径由卡内的「打开」按钮承担（Tab 可达、Enter 触发）。
        // 不能用 `absolute inset-0` 的透明按钮接管点击 —— 曾经这么干过，被同层焦点按钮盖死，整张卡点不开
        // （见 card.test.tsx 里的教训注释），所以这里显式豁免而不是改结构。
        files: ['src/views/directive/library/card.tsx'],
        rules: [
          'react-doctor/no-static-element-interactions',
          'react-doctor/click-events-have-key-events'
        ]
      },
      {
        // 引擎切换条只做 width 过渡：收起态图标与芯片叠在同一盒内，scaleX 会把图标一起压扁
        // （看起来像「搜索框左侧引擎切换消失」），见文件头注释。布局属性不可避免。
        files: ['src/features/command-bar/engine-rail.tsx'],
        rules: ['react-doctor/no-layout-property-animation']
      },
      {
        // 磁贴网格容器只在捕获阶段拦 Ctrl/Cmd+单击做多选，真正的交互控件在里面的磁贴上
        // （各自可聚焦、可键盘激活）。容器本身不可聚焦是故意的 —— 它是 2D 网格，没有有意义的焦点顺序。
        files: ['src/features/controller/controller.tsx'],
        rules: ['react-doctor/no-static-element-interactions']
      },
      {
        // `TaskForm` 的父级已经用 `key={draft.id ?? 'new'}`：换任务时整个表单重挂、state 自然重置。
        // 分析器只看组件内部，看不到 key，于是把「useState(props.draft)」当成 stale 副本。
        files: ['src/views/agent/tasks/task-form.tsx'],
        rules: ['react-doctor/no-derived-useState']
      },
      {
        // 展开态兜底拉取是**逐层**的：父目录先拉到，子层节点才存在；一轮 effect 后自然接上，
        // 这正是文件里那段注释描述的设计。改成一次批量会拿不到尚未存在的子节点。
        files: ['src/views/code/workspace/overlay/explorer-tree.tsx'],
        rules: ['react-doctor/no-effect-chain']
      },
      {
        // `POST_GALLERY_CURATE` 是模块级常量（import 的函数），引用恒定；
        // 列进依赖数组不会造成额外订阅，改 useEffectEvent 反而引入实验 API。
        files: ['src/views/gallery/gallery-page.tsx'],
        rules: ['react-doctor/prefer-use-effect-event']
      },
      {
        // `viewportHeight` 不在 JSX 里出现，但它是可视行数的输入（`scrollTop + viewportHeight +
        // OVERSCAN_ROWS * cellSize`）—— 分析器只查 JSX 用法，误判成死状态。
        files: ['src/views/gallery/ui/grid/virtual-grid.tsx'],
        rules: ['react-doctor/rerender-state-only-in-handlers']
      },
      {
        // 外部 prop（主题色）→ 内部 HSV 编辑态的同步：`committedRef` 记录已同步的值，effect 幂等。
        // 改成渲染期比对需要在渲染期写 ref（不纯，StrictMode 双调用会出偏差），故保留 effect。
        files: ['src/views/marketplace/workspace/customize/color-palette.tsx'],
        rules: ['react-doctor/no-adjust-state-on-prop-change']
      },
      {
        // 这 6 个文件不是「组件 + 杂物」，而是「组件 + 它自己的视图模型」：
        // `toSubagentRoster` / `toAgentHandoff` / `toDiscardTarget` / `toReadOverview` 之类
        // 只服务同文件那个组件，拆出去会把「视图」和「它的派生数据」分居两处。
        // `aside-path-menu.tsx` 更特殊：文件里根本没有 React 组件（只有菜单构造器，因 JSX 图标才用 .tsx），
        // 不存在「Fast Refresh 丢状态」这回事。
        files: [
          'src/features/signin/brand/brand.tsx',
          'src/views/agent/chat/components/agent-run-summary.tsx',
          'src/views/agent/chat/components/aside-path-menu.tsx',
          'src/views/agent/chat/components/tool-card-subagent.tsx',
          'src/views/code/workspace/scm/discard-dialog.tsx',
          'src/views/knowledge/surface/research.tsx'
        ],
        rules: ['react-doctor/only-export-components']
      }
    ]
  }
})
