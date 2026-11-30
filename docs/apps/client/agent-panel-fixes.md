# Agent 右栏 / composer 修复：决策记录

> 2026-11-25。覆盖「右栏 10 项问题」的实现决策、被否掉的候选方案、已验证的证据，
> 以及刻意留到后续处理的债务。每个决策都按「最佳实现」选，不是最小改动。

## 1. 文案：知识库 → 空间

**决策**：agent 右栏 tab、知识浏览面板、任务表单、场景/工具/命令栏标签统一叫「空间」。

**候选**
| 方案 | 结论 |
| --- | --- |
| 保留「知识库」 | ✗ 与全栈改名冲突 |
| 「知识空间」 | ✗ 与 `views/knowledge/locale.ts` 既有键不一致 |
| **「空间」** | ✓ 与 `locale.ts:291-303`、决策 D29（`docs/decisions/knowledge-wiki-editor-first.md`）一致 |
| 「Wiki」 | ✗ 那是空间里的页面形态，不是容器名 |

**落点**：`aside.tsx`（tab 唯一来源）、`knowledge-browser.tsx`（20+ 处）、`knowledge-doc-pane.tsx`、
`task-form.tsx`、`aside-tasks.tsx`、`scenarios.ts`、`tool-labels.ts`、`chat/labels.ts`、
`tile-hints.ts`、`command-bar/constants.ts`、`session-mcp.ts`。
代码字段本来就是 `spaceID` / `spaceId`，只动文案，不动标识符。

---

## 2. `/dict` 400：租户口径

**根因**：`apps/service` 的 `dict/controller.rs::tenant_of()` 把 `X-Tenant-ID` 当必填头，
缺失 → `MISSING_PARAMETER(200001)` → **400**；该接口不吃 `ver`/`lang`/ETag。
客户端 `http.ts` 只在「租户缓存命中」时才加头，而租户是懒解析的，冷启动那一发必然漏头。

**候选**
| 方案 | 结论 |
| --- | --- |
| 服务端把租户头改成可选 | ✗ 改契约 + 破坏配额归属语义 |
| `http.ts` 兜底一个默认租户 | ✗ 猜身份，跨账号串数据 |
| **客户端先解析租户再同步** | ✓ 不改契约、不猜身份 |
| 等第一次发消息顺带同步 | ✗ 未发消息前字典一直是旧的 |

**落点**
- `main.tsx`：`dict.bootstrap()` 之后 `await syncActiveTenant()`，成功才 `syncRemote()`。
- `stores/dict.ts::syncRemote()`：`findActiveTenantID()` 为空直接返回（防再次漏头）。
- `stores/dict.ts`：按「租户 + 15s」去重（见 §9），避免「租户解析回调」与 bootstrap 各跑一轮
  「拉目录 + 合并 SQLite + 重读全量类型」。

**已确认**：只有 `/dict` 需要租户头；`GET_DICT_TYPES` 走本地 Tauri invoke（SQLite），不受影响。

---

## 3. 任务卡：执行按钮与记录进卡内

**决策**：给 `@cogito/design/assistant/schedule-card` 增加 `actions` / `error` 槽，
把状态 pill、模式标签、立即执行、更多菜单、失败原因全部搬进卡片；执行记录本来就在卡内
（`data-slot="schedule-card-runs"`）。

**候选**
| 方案 | 结论 |
| --- | --- |
| 在 client 里另画一张卡 | ✗ 与 design 层重复，样式会漂 |
| 直接引 assistant-ui `elements` 包 | ✗ 只为一个卡片引入运行时依赖 |
| **给现有 design 组件加 slots** | ✓ 保持 assistant-ui anatomy，样式单一来源 |

**注意**：卡片仍用「撑满的透明按钮 + `pointer-events-none`」实现整卡可点，
所以卡内交互区必须自己抬起指针事件：
`**:data-[slot=schedule-card-switch]:pointer-events-auto`、
`**:data-[slot=schedule-card-actions]:pointer-events-auto`（已确认 Tailwind 生成该选择器）。

---

## 4. 任务 tab 误报「未登录」

**根因**：`cloudStatus: 'off'` 同时表示「没令牌」和「没/解析不出租户」；
且初值就是 `'off'` —— 面板一挂载立刻渲染「未登录」，已登录用户也会看到。

**候选**
| 方案 | 结论 |
| --- | --- |
| 直接用 `useSessionStore.user` 判定 | △ 可行，但 `user` 是「有没有资料」，不是「有没有令牌」 |
| **`cloudStatus` 显式四态 + `idle` 初值** | ✓ 语义清楚，且能区分「没租户」 |
| 只在渲染时调 `isAuthenticated()` | ✗ 拿不到「正在确认空间」这类中间态 |

**落点**：`stores/automation.ts`
- `cloudStatus: 'idle' | 'ok' | 'off' | 'no-tenant' | 'error'`，初值 `idle`；
- `refreshCloud` 按令牌判「未登录」，有令牌但租户空 → `no-tenant`；
- 订阅 `subscribeAuthToken`（`force`）→ 登录/切号/退登自动重拉；
- 加请求序号 `cloudSeq`，只认最后一次响应（避免旧账号列表盖新账号）。

UI：`aside-tasks.tsx` 三种提示分别给「未登录」/「正在确认账号空间…」+ 重试 / 错误 + 重试。

---

## 5. 审阅「待拉取 / 待推送」同一批文件

**根因**：两侧都用**两点** diff（`HEAD @{u}` 与 `@{u} HEAD`），文件集合必然相同（只是 A/D 互换）。
ahead/behind 数值本身是对的（`rev-list --left-right --count @{u}...HEAD`）。

**候选**
| 方案 | 结论 |
| --- | --- |
| 前端按 ahead 数量二次过滤 | ✗ 拿不到 merge-base，近似且易错 |
| **Rust 改成三点范围** | ✓ `git diff --name-status -z HEAD...@{u}` / `@{u}...HEAD`，语义精确 |
| `rev-list --name-only` 组合 | ✗ 要处理去重与 A/D 语义，收益不大 |

**附带优化**：某一侧计数为 0 时不再起 `git diff` 子进程（大仓库省 1–2 次进程启动）。

---

## 6. 历史面板：非仓库 / 探测失败 / 未就绪 三态

**根因**：只判 `rootPath` 就发 `GET_GIT_SEARCH`；Tauri 的错误是序列化对象，
`cause instanceof Error` 为假 → 落到字面量「读取提交历史失败」。

**候选**
| 方案 | 结论 |
| --- | --- |
| 只判 `snapshot.isRepo` | △ 能挡住非仓库，但探测失败也会被说成「不是仓库」 |
| 解析错误对象拿 message | ✗ 非仓库本来就不该发请求，治标 |
| **派生 `canReadHistory` + 渲染期合成错误** | ✓ 单一真值源、不闪错文案 |

**落点**：`canReadHistory = rootPath && !isPending && !error && isRepo`；
`visibleCommits = canReadHistory ? commits : []`（切到非仓库不再显示上个仓库的提交）；
`shownError = snapshot.error ?? error`；effect 里只剩一个守卫，不再 setState 清数据。

---

## 7. 已结束的终端不再有入口

**根因**：`TerminalTab.exited` 有数据但没人读：命令行整行可点、终端会话列表不过滤、
`findTab()` 会命中死 tab 并 `writeActive`。

**候选**
| 方案 | 结论 |
| --- | --- |
| 入口置灰但可点 | ✗ 用户诉求就是「不该再跳」 |
| 点进去给提示再切 | ✗ 多一步、仍然跳到死标签 |
| **入口不出现** | ✓ 详情面板只回答「现在在跑什么」 |

**落点**
- `CommandRow`：只有 `running` / `waiting` 可点（`canJump`），死行去箭头与 hover；
- `TerminalsSection`：只列 `!exited`（这一段的语义是「后台仍然活着的会话」）；
- `aside.tsx::findTab()`：三处匹配都加 `!tab.exited`；
- `ensureTerminalTab()`：原来「只要有 tab 就返回」，可能把**已退出**的 tab 设为 active →
  改为「优先激活活会话，全都退出了才新建」，否则点「终端」只会看到一屏旧输出。

---

## 8. 「滚动到底部」常显

**根因**：`@assistant-ui/react@0.15.32` 的 `createActionButton` 在贴底时不是返回 `null`，
而是 `disabled={!callback}` —— 按钮仍在 DOM 里占位。旧注释「贴底直接返回 null」已过期。

**候选**
| 方案 | 结论 |
| --- | --- |
| 读内部 `ThreadViewport` store | ✗ 没导出；`useAuiState` 的 `AssistantState` 里也没有 viewport |
| 自建滚动监听 | ✗ 要复刻阈值/ResizeObserver/镜像同步，易与库行为打架 |
| **`disabled:hidden data-[disabled]:hidden`** | ✓ 贴底时整块退出布局，零内部依赖 |

**已确认链路**：`createActionButton` → `Primitive.button`（Radix）→ `asChild` 经 Slot 合并 →
`TooltipIconButton` → base-ui `Button` → 原生 `disabled`（base-ui 同时给 `data-disabled`）。
**已在构建产物 CSS 中确认**生成 `:disabled{display:none}` 与 `[data-disabled]{display:none}`。

---

## 9. 右栏挂载时的重复请求（性能）

**现状**：右栏按需挂载，切一次 tab 会重跑面板 mount effect：任务 / 工作区 / 文件夹 / 空间 /
provider / 字典三项。其中 `GET_JOBS`（云端任务）是**网络请求**。

**候选**
| 方案 | 结论 |
| --- | --- |
| 不做 | ✗ 切 tab 就打一次网 |
| 每个 store 各加 TTL | ✗ 六处重复逻辑 |
| **只在自动刷新路径加「租户 + 时效」去重，写操作/按钮强制** | ✓ 影响面最小、语义最好 |

**落点**
- `stores/automation.ts`：`CLOUD_TTL_MS = 15s` + `lastCloudAt`；
  `refresh(options?: { force?: boolean })` / `refreshCloud(options?)`；
  **登录态变化、保存/启停/删除后、面板刷新按钮、重试按钮一律 `force`**；
  失败不记时间戳（下次进面板能自动重试）。
- `stores/dict.ts`：`SYNC_DEDUPE_MS = 15s` + `lastSync{tenantID, at}`（按租户记，换账号不受影响）。

**刻意没做**：本地 IPC（workspaces / folders / spaces / provider / dict.bootstrap）保持每次重读 ——
它们读的是本地 SQLite，开销在毫秒级，加缓存只会引入「切回来是旧的」这类问题。

---

## 10. 终端 fnm / profile

**根因**：`spawn_session` 用 portable-pty 裸起 pwsh（**没有** `-NoProfile`/`-Command`，profile 会执行），
但 portable-pty 在 Windows 上会快照宿主环境后用**注册表** PATH 覆盖，
于是启动本进程的终端注入的目录（fnm 的 version 目录、scoop、临时工具链）全丢；
而注册表那份在部分机器上是 REG_SZ、带未展开的 `%LOCALAPPDATA%`（死路径）。

**候选**
| 方案 | 结论 |
| --- | --- |
| 加 `-NoProfile` | ✗ 直接把 fnm 的 PATH 注入切断，症状更确定地复现 |
| 只在 profile 里补 `fnm env` | ✗ 改用户机器，不归应用管 |
| 传绝对 shell 路径 + 覆盖成宿主 PATH | △ 会丢注册表项 |
| **合并：宿主 ∪ 注册表（去重，大小写不敏感）** | ✓ 既不丢继承也不丢注册表 |

**已确认**（portable-pty 0.9 源码）
- `CommandBuilder::env()` 用 `EnvEntry::map_key()` 归一化键 → 写 `PATH` 不会产生 `Path`+`PATH` 两份；
- `environment_block()` 序列化全部条目（含调用方设置的非 base 项）；
- 它会展开 `REG_EXPAND_SZ`。

**落点**：`src-tauri/src/utils/terminal.rs`
- `merge_search_path(host, registry_merged)`：去重合并，宿主在前；
- `default_shell()` 返回**绝对路径**（探测 PATH 与 spawn PATH 曾不是同一份，可能解析到另一个 pwsh）。

**仍需实机确认**：若 profile 自身报错（如缺 `oh-my-posh` / `posh-git`），那是 profile 内容问题，
需要右栏终端里 `$PROFILE`、`Get-Command fnm`、`$env:PATH -split ';'` 的输出。

---

## 11. `::` 提示词列表的键盘滚动跟随

**根因**：滚动口在 `PromptLibrary` 内部（`#prompt-library-list`），而 `composer-triggers` 的
effect 只滚自己的 `listRef`；prompt 分支提前 return，`listRef` 从未挂上。

**决策**：提示词行加 `data-highlighted`、列表加 `scroll-py-1.5`；
取容器逻辑抽成模块级 `findScrollList(triggerID, promptRoot, listRoot)`（顺带避免把组件的
控制流复杂度顶上去），复用已有 `scrollActiveRowIntoView`。

---

## 12. 「换 props 就重置状态」统一改成渲染期对比（补充轮）

**问题**：`useEffect` 里按 `props.open` / `props.src` / `props.path` 重置 state，会先拿旧值画一帧，
而且状态变成「两份真相」。doctor 把它们归为 `no-reset-all-state-on-prop-change` /
`no-adjust-state-on-prop-change`。

**候选**
| 方案 | 结论 |
| --- | --- |
| 调用点给 `key` 让组件重挂 | △ 最省事，但会连带重建 Monaco / 手势状态（如文件预览、颜色选择器），代价过大 |
| 保留 effect | ✗ 会闪旧帧 |
| **渲染期对比 + 必要时pure派生** | ✓ 无闪帧、无双真相，且不改变组件生命周期 |

**落点**
| 文件 | 改法 |
| --- | --- |
| `agent/chat/components/aside-files-preview.tsx` | 换文件用 `fileKey` 渲染期比对复位 `saveStatus`；「保存后又改脏」改成派生 `shownSaveStatus`（删掉 effect） |
| `features/magnetic-tile/collection-dialog.tsx` | 打开时清空标题 → 渲染期比对 `open` |
| `features/magnetic-tiles/navigation/marker.tsx` | 图标加载失败不再用 `isBroken` + effect 复位，改为记 `failedSrc`（**纯派生**，换地址自动重试） |
| `gallery/ui/batch-rename-dialog.tsx` | 打开时清空 7 个字段 → 渲染期比对 `open` |
| `gallery/ui/shell/confirm-dialog.tsx` | 打开/换默认值时复位输入 → 渲染期比对 `open + defaultValue` |

**效果**：`no-reset-all-state-on-prop-change` 从 5 → **0**，`no-adjust-state-on-prop-change` 从 12 → 1
（剩下 `marketplace/.../color-palette.tsx` 的 HSV 与 props 双向同步，涉及手势快照，需单独改）。

---

## 13. 任务面板停在「正在确认账号空间」

**现象**：已登录，但任务面板一直显示「正在确认账号空间，服务端任务稍后自动补上」，点重试也没变化。

**根因**：`syncActiveTenant()` 为了不挡主路径，把所有失败（网络 / 鉴权 / `GET /tenants` 返回空数组）
都折成 `null`；面板只能笼统说「正在确认」。重试按钮虽然带了 `force`，但内部 `syncActiveTenant()`
没接这个语义，且解析成功后是直接拿返回值、没有重读缓存（令牌中途换了时，请求其实不会带 `X-Tenant-ID`）。

**候选**
| 方案 | 结论 |
| --- | --- |
| `syncActiveTenant` 直接抛错 | ✗ 会打断发消息主路径 |
| 面板只看 `isAuthenticated()` | ✗ 拿不到「为什么没有租户」 |
| 客户端自动补建租户 | ✗ 服务端职责（`tenant.ts` 注释也明确不补建） |
| **暴露失败原因 + 有界自动重试** | ✓ 用户看得懂、网络瞬断能自愈、断网不会无限打接口 |

**落点**
- `features/quota/tenant.ts`：新增 `findTenantResolveIssue()`，区分
  `request-failed`（带原始 message）与 `no-tenant`（`/tenants` 返回空）；空结果时留一条明确日志。
- `stores/automation.ts`：`refreshCloud` 透传 `force` 给租户解析；解析后**重读缓存**再判断
  ；
  请求失败后 20s 自动重试（最多 3 次，手动刷新重置计数；`resetRetry` 区分自动与手动）；
  `cloudError` 直接给可展示的原因。
- `aside-tasks.tsx`：`no-tenant` 分支显示具体原因（「获取账号空间失败：…」/「账号下还没有可用空间」）+ 重试。

**本机诊断（2026-11-25 实测）**
- `127.0.0.1:3000` 有服务在听，`/api/v1/tenants` 无 token 返回 **401**（路由与鉴权正常）。
- `api.cogito-corex.cn` DNS 正常、TCP 443 可连，但 curl 的 TLS 握手 8s 超时；本机代理端口 7892
  **未监听** —— 也就是说这台机器当前无法直连线上 API。若跑的是指向线上的正式包，
  `GET /tenants` 必然失败，这正是面板卡住的原因。

---

## 14. `main.tsx` 拆分启动流程

**问题**：`main.tsx` 同时承担「入口装配」和「7 个领域的启动副作用」（图标、诊断、会话底座、
终端、ACP、知识库、字典、墙面对外发布、崩溃补报），200 行，改任何一处都要读懂整条链路。

**候选**
| 方案 | 结论 |
| --- | --- |
| 只加注释分层 | ✗ 仍是单文件，副作用与装配混在一起 |
| 全部塞进一个 `bootstrap.ts` | △ 行数转移，仍是一个大文件 |
| 按域拆函数、再手写顺序调用 | △ 层次清楚，但加一步要改两处 |
| **插件装配：每步一个 `Plugin`，装配表驱动** | ✓ 加一项 = 写入表；统一兜错；`main.tsx` 只剩装配 |
| feature 自注册 boot hook | △ 最可扩展，但当前只有 8 步，隐式注册更难排查 |

**结构**
```
src/boot/
  plugin.ts  Plugin 类型 + runPlugins（blocking 串行，其余 fire-and-forget）
  index.ts   两张装配表 DESKTOP / EMBEDDED + bootDesktop/bootEmbedded/reportCrashes
  icons.ts   iconsPlugin
  diag.ts    prepareShell() + diagPlugin
  session.ts sessionPlugin（唯一 blocking 的业务插件）
  agent.ts   termPlugin / agentPlugin
  space.ts   spacePlugin
  dict.ts    dictPlugin
  view.ts    viewPlugin / mirrorPlugin
```

**命名约定**：目录 `boot`、类型 `Plugin`、执行器 `runPlugins`，插件导出一律 `<短名>Plugin`
（`diagPlugin` / `termPlugin` / `dictPlugin`），日志前缀统一 `[boot]`；
不再用 `Step` / `bootstrapDesktop` / `installKnowledgeBridges` 这类名字。

**结果**：`main.tsx` 200 → **68 行**，只剩「`prepareShell` → `createRoot` → 两分支 → `renderApp` → 致命兜底」；
原有执行顺序（日志桥先于异常上报、崩溃补报在首屏之后、嵌套壳不跑主窗步骤）逐条保留。

---

## 15. 启动链路的长名字收短（补充轮）

**问题**：`main.tsx` 拆完之后，被装进装配表的那几个入口仍是「动词 + 宾语 + 补语」的长名字
（`bootstrapTerminalSessions` / `watchAgentTerminal` / `installSubagentRunner` /
`startPublishingMirrorWall` / `adoptMirrorWallSnapshot`），读代码要在脑内做缩写。

**规则**（`docs/guides/agent-conventions.md`「命名」+ `AGENTS.md`）：
- 名字里只留**动作 + 对象**，中间层（`bootstrap` / `install` / `start` / `Runner` / `Wall`）不进标识符，
  名词性领域信息由**文件路径**承担（`features/terminal/agent-tabs.ts` → `syncTerminals`）。
- 禁用动词：`get`（→ `find` / `fetch`）、`apply`、`create`、`load`（→ `bootstrap`）；
  灌数据进 store 用 `hydrate`（仓库既有用法：`hydrateAuthToken` / `hydrateSession`）。
- 成对的动作/名词同形：`publishSnapshot` ↔ `adoptSnapshot`，`syncTerminals` ↔ `watchAgentTerm`。
- 内部实现才需要区分的（`hydrateSnapshot`）留内部，不进导出面。

| 旧名 | 新名 | 落点 |
| --- | --- | --- |
| `bootstrapTerminalSessions` | `syncTerminals` | `features/terminal/agent-tabs.ts` |
| `watchAgentTerminal` | `watchAgentTerm` | 同上 |
| `watchIdleClosed` | `watchIdleExit` | 同上 |
| `BootstrapOptions` / `BootstrapResult` | `SyncOptions` / `SyncResult` | 同上 |
| `installSubagentRunner` | `watchSubagents` | `features/agent/acp/subagent.ts` |
| `startPublishingMirrorWall` | `publishSnapshot` | `features/window/preview-snapshot.ts` |
| `adoptMirrorWallSnapshot` | `adoptSnapshot` | 同上 |
| `adoptMirrorWall`（内部） | `hydrateSnapshot` | 同上 |

第二批（`boot/diag.ts` 顶部那组 `install*`，同样是中间层赘词）：

| 旧名 | 新名 | 落点 |
| --- | --- | --- |
| `installLogBridge` | `bridgeLogs` | `lib/diagnostics/log-bridge.ts` |
| `installExceptionReporting` | `watchExceptions` | `utils/exception-report.ts` |
| `installLongTaskMonitor` | `watchLongTasks` | `lib/perf/longtask.ts` |
| `installBrowserChipLabels` | `labelChips` | `features/browser/chip-labels.ts` |

（`shell-mode` 的 `adoptShellMode` 名字未动 —— 它是「采纳外部决定的壳模式」，与 `adoptSnapshot` 同形；
曾经改成 `applyShellMode`，因规范禁用 `apply` 已回退。）

监听类一律 `watch<复数对象>`（`watchExceptions` / `watchLongTasks` / `watchSubagents`），
与已有的 `watchAgentTerm` / `watchIdleExit` / `watchAppearance` 同一形状。

**注意**：IDE 的「重命名符号」对跨模块导出只做**本地别名**（`import { X as Y }`），
不会改定义与消费点；这类重命名必须手改「定义 + 导出列表 + 全部调用点 + 测试 + 文档」。

---

## 验证

| 项 | 结果 |
| --- | --- |
| `tsc --build`（apps/client） | 通过 |
| `eslint .`（apps/client，全量） | 0 问题 |
| `vitest run`（apps/client 全量） | 214 文件 / 1505 用例通过 |
| `vitest run`（packages/design 全量） | 56 文件 / 492 用例通过 |
| `cargo check -p cogito-command` + `cargo check`（主 crate） | 通过 |
| `vite build`（apps/client） | 通过（13s）；产物 CSS 已确认生成 `:disabled{display:none}`、`[data-disabled]{display:none}`、`**:data-[slot=schedule-card-actions]` 变体 |
| react-doctor | 基线从 173 降到 **101**（0 error）；`no-ref-current-in-render`、`no-reset-all-state-on-prop-change`、`js-set-map-lookups` 已归零 |

---

## 已知债务（本次刻意未做）

> 当前 doctor 基线：101 warning / 0 error。下面按「为什么现在不做」排序。

1. **巨型组件 / 高复杂度**（`no-giant-component` 26、`no-high-complexity-react-function` 40）：
   `aside-tasks.tsx`（≈950 行）、`aside-busy.tsx`（≈1200 行）、`aside-history.tsx`（≈650 行）等。
   拆分建议：先按「列表 / 详情 / 表单」拆文件，再抽 `useTaskRuns`、`useSessionCommands` 这类数据 hook。
   不建议为了消告警做无收益的拆参 —— 这些函数的复杂度来自真实分支（三份任务来源、六种命令状态）。
2. **`async-await-in-loop` 18 处**：刻意串行（ACP 请求顺序、附件顺序、知识库摄取、目录深扫的 limit 语义）。
   已在 `doctor.config.ts` 对其中一批做了豁免；剩下的要逐条确认语义后才可并行化。
3. **`only-export-components` 8 处**：组件文件里混了常量/工具导出（Fast Refresh 会整页刷新）。
   修法是把这些导出搬到同目录的小模块，属于跨文件机械改动，宜连同该目录的其它整理一起做。
4. **`no-array-index-as-key` 4 处**：现有 key 是 `${前缀}-${index}` 的复合键（列表项没有稳定 id），
   强行换 id 会引入重复 key 风险。
5. **零散 5 条**：
   - `no-adjust-state-on-prop-change`（`color-palette.tsx`）：HSV 与 props 双向同步 + 手势快照，要单独设计；
   - `no-derived-useState`（`task-form.tsx`）：表单用 `props.draft` 初始化是合理的，按规则改需父层持有状态；
   - `no-effect-chain`（`explorer-tree.tsx`）：展开态兜底拉取分两轮完成（父目录先到），是设计本身；
   - `prefer-use-effect-event`（`gallery-page.tsx`）：需确认 `@types/react` 是否已提供 `useEffectEvent`；
   - `rerender-state-only-in-handlers`（`virtual-grid.tsx`）：`scrollTop` 实际参与渲染窗口计算，疑似误报。
6. **`stores/session.ts` 的 `user` 不是死代码**：`sidebar`、`overview/caption/account`、
   `settings/surfaces/account` 都在用（任务面板没读它，但那不是「未登录」误报的原因）。
