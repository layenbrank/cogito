# 工程文档索引

本仓库**只有一个文档根**：`docs/`。所有工程文档、应用专题、运维手册与第三方参考都收在这里，按受众与类型分层。

> 原 `markdown/`（内部工程笔记）与 `apps/*/docs/`（应用文档）已全部并入本目录。新增文档请落到下表的对应层，不要在各 app / package 目录里另起 `docs/`。

## 分层约定

| 层           | 放什么                                                   | 不放什么                       |
| ------------ | -------------------------------------------------------- | ------------------------------ |
| `apps/`      | 单个应用的架构、模块、API、打包、安全、排查              | 跨应用通用内容                 |
| `packages/`  | 单个包的职责、对外契约、贡献流程                         | 业务应用逻辑                   |
| `guides/`    | 环境搭建、构建、测试、发版等**操作步骤**                 | 架构说明（放 `apps/packages`） |
| `ops/`       | CI/CD、镜像、商店上架与合规                              | 日常开发流程                   |
| `reference/` | 第三方库 API 笔记、长文资料索引                          | 本仓自己的设计                 |
| `decisions/` | ADR：已做出的技术决策及其理由（**append-only，不改写**） | 待办的方案讨论                 |

**链接约定**：引用代码时优先用「仓库根相对」的行内代码写法，如 `apps/studio/src/main.ts`；确需可点击的 Markdown 链接时，从文档所在层正确回溯（如 `docs/apps/studio/architecture.md` → `../../../apps/studio/src/main.ts`）。不要写 `../src/...` 这类依赖「文档恰好挨着代码」的路径——文档与代码分层后必然失效。

## 应用（apps/）

### Studio（Electron 桌面壳）

| 文档                                                   | 说明                                                  |
| ------------------------------------------------------ | ----------------------------------------------------- |
| [README.md](./apps/studio/README.md)                   | 入口与索引                                            |
| [architecture.md](./apps/studio/architecture.md)       | 进程模型、分层、组合根                                |
| [ipc-contract.md](./apps/studio/ipc-contract.md)       | IPC 契约规范：平台约束、三处 satisfies 闭环、错误模型 |
| [modules.md](./apps/studio/modules.md)                 | 模块划分                                              |
| [api-reference.md](./apps/studio/api-reference.md)     | IPC 接口参考                                          |
| [development.md](./apps/studio/development.md)         | 开发与调试                                            |
| [examples.md](./apps/studio/examples.md)               | 典型用法示例                                          |
| [security.md](./apps/studio/security.md)               | 安全模型                                              |
| [packaging.md](./apps/studio/packaging.md)             | 打包与分发                                            |
| [troubleshooting.md](./apps/studio/troubleshooting.md) | 常见问题                                              |

### Backend Console（纯 Web 运维控制台）

| 文档                                                  | 说明                   |
| ----------------------------------------------------- | ---------------------- |
| [README.md](./apps/backend/README.md)                 | 入口与索引             |
| [product-design.md](./apps/backend/product-design.md) | 产品定位、IA、体验原则 |
| [architecture.md](./apps/backend/architecture.md)     | 前端分层与 cogito 边界 |
| [development.md](./apps/backend/development.md)       | 本地开发               |

### Client（Tauri 桌面应用）

#### 数据层与外壳

| 文档                                                                       | 说明                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------- |
| [apis.md](./apps/client/apis.md)                                           | 接口层 `src/apis`：Rust command / HTTP 的唯一出口       |
| [persist.md](./apps/client/persist.md)                                     | 前端持久化分层：Store / Keyring / SQLite 各管什么       |
| [zustand-dexie-rxjs.md](./apps/client/zustand-dexie-rxjs.md)               | Zustand + Dexie + RxJS 数据层                           |
| [components-api.md](./apps/client/components-api.md)                       | 业务组件 API                                            |
| [components-semantic.md](./apps/client/components-semantic.md)             | 组件语义化 class                                        |
| [tauri-remote.md](./apps/client/tauri-remote.md)                           | 远程 URL：外跳 opener，不再用 Webview `remote.urls`     |
| [tauri-command-database/](./apps/client/tauri-command-database/README.md)  | Tauri command / database 分层；Schema Reminder 统一改动 |
| [updater-sidecar-file-lock.md](./apps/client/updater-sidecar-file-lock.md) | Windows 更新时 corex-serve 文件锁：根因与双保险方案     |
| [build-fingerprint.md](./apps/client/build-fingerprint.md)                 | 宿主构建指纹：先确认跑的是哪份二进制                    |
| [bundle.md](./apps/client/bundle.md)                                       | 桌面端产物体积策略与首屏预算                            |
| [crash-diagnostics.md](./apps/client/crash-diagnostics.md)                 | `0xc0000374` 堆破坏：排查记录与结论                     |
| [dev-two-instances.md](./apps/client/dev-two-instances.md)                 | 正式包 + dev 实例同时跑：identifier / 管道 / 端口隔离   |

#### Agent（对话、终端、任务、编排）

| 文档                                                             | 说明                                                                 |
| ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| [agent-orchestration.md](./apps/client/agent-orchestration.md)   | agentd 编排层：拓扑、能力对照、取消与超时语义（决策见对应 ADR）      |
| [agent-auth.md](./apps/client/agent-auth.md)                     | 鉴权与模型供应商分流：Cogito 登录 / 个人 Key / CLI 登录别混          |
| [agent-run-status.md](./apps/client/agent-run-status.md)         | 回合尾注：四类结束结局各给一句人话                                   |
| [agent-dock.md](./apps/client/agent-dock.md)                     | 磁贴内对话坞：一个坞、不跳页                                         |
| [agent-terminal.md](./apps/client/agent-terminal.md)             | 会话终端折叠、正在执行列表、agent 用右栏终端跑命令                   |
| [agent-review.md](./apps/client/agent-review.md)                 | 右栏审阅：Git 工作台                                                 |
| [agent-tasks.md](./apps/client/agent-tasks.md)                   | 任务（automation 域）：定义 / 触发 / 执行记录                        |
| [agent-composer-aside.md](./apps/client/agent-composer-aside.md) | 输入区与右栏 IA：边写边做的事 vs 翻找类                              |
| [plan-mode.md](./apps/client/plan-mode.md)                       | 计划模式：正文是唯一执行依据                                         |
| [bridge-token.md](./apps/client/bridge-token.md)                 | 桥令牌：为什么落盘、怎么用（桥本体见 Extension · agent-bridge）       |
| [agent-audit.md](./apps/client/agent-audit.md)                   | Agent 全链路审查快照（F-001…F-040）；多数 ADR 的缺陷编号出处         |
| [agent-fix-roadmap.md](./apps/client/agent-fix-roadmap.md)       | 修复路线图 R0–R5（R0–R4 已落地，R5 见 `decisions/agent-r5-hardening`） |

#### 右栏浏览器

| 文档                                                     | 说明                                        |
| -------------------------------------------------------- | ------------------------------------------- |
| [browser-playwright.md](./apps/client/browser-playwright.md) | browse：Playwright 驱动的自动化执行者   |
| [browser-address-bar.md](./apps/client/browser-address-bar.md) | 地址栏语义：改地址不加载的正解        |
| [browser-overlay.md](./apps/client/browser-overlay.md)   | 浮层让位：原生子 webview 之上的 HTML 怎么画 |
| [browser-picker.md](./apps/client/browser-picker.md)     | 元素拾取（CDP `Overlay`）                   |
| [browser-device.md](./apps/client/browser-device.md)     | 设备模拟：H5 移动端调试                     |

#### 空间、图库与其它

| 文档                                                                   | 说明                                      |
| ---------------------------------------------------------------------- | ----------------------------------------- |
| [knowledge.md](./apps/client/knowledge.md)                             | 空间（LLM Wiki 范式）：原文不可变、Wiki 由 LLM 维护 |
| [knowledge-user-guide.md](./apps/client/knowledge-user-guide.md)       | 空间使用说明（用户向）                    |
| [knowledge-editor-gap-analysis.md](./apps/client/knowledge-editor-gap-analysis.md) | 编辑器能力对照与差距清单（含待办） |
| [gallery.md](./apps/client/gallery.md)                                 | 图库重构方案：文件是真相，索引是派生物    |
| [gallery-decisions.md](./apps/client/gallery-decisions.md)             | 图库重构的取舍与被否候选                  |
| [magnetic-tile-styles.md](./apps/client/magnetic-tile-styles.md)       | 磁贴样式适配：档位 × 组件 × 断言          |
| [code-window.md](./apps/client/code-window.md)                         | 代码窗口（`/code`）                       |
| [tools.md](./apps/client/tools.md)                                     | 在线工具（FFmpeg / Pandoc）按需下载与卸载 |
| [assistant-ui-elements.md](./apps/client/assistant-ui-elements.md)     | assistant-ui 元素接入对照                 |
| [composer-chip-wire-format.md](./apps/client/composer-chip-wire-format.md) | composer chip 线格式与破坏性变更      |
| [attachment-preview.md](./apps/client/attachment-preview.md)           | 附件缩略图：为什么自己拿 `<img>`          |
| [capture-sharpness-and-selection.md](./apps/client/capture-sharpness-and-selection.md) | 截图清晰度与选区 |

### Extension（浏览器扩展）

| 文档                                             | 说明                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| [README.md](./apps/extension/README.md)          | 架构总览：入口、双路执行（桥 / 云端）、平台层、存储、命令、已知缺口 |
| [agent-bridge.md](./apps/client/agent-bridge.md) | 本机 agent 代理（`/api/v1/agent/*`）的鉴权与安全边界                |

## 包（packages/）

各包的职责与对外契约见其 README（如 [`packages/design/README.md`](../packages/design/README.md)）。
跨包的架构说明按需在 `packages/<name>/` 下新建专题文档。

## 指南（guides/）

| 文档                                                                  | 说明                                    |
| --------------------------------------------------------------------- | --------------------------------------- |
| [vite.md](./guides/vite.md)                                           | Vite 配置约定                           |
| [zustand.md](./guides/zustand.md)                                     | Zustand 基础用法                        |
| [type-discipline.md](./guides/type-discipline.md)                     | 类型纪律：边界处解码，内部不造 `any`     |
| [agent-conventions.md](./guides/agent-conventions.md)                 | Agent 会话高频约定备忘（通用）          |
| [agent-conventions.project.md](./guides/agent-conventions.project.md) | 本项目特有约定（窗口壳、磁贴、路由…）   |

## 运维（ops/）

| 文档                                                           | 说明                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------------------------- |
| [ci-cd.md](./ops/ci-cd.md)                                     | CI/CD：Secrets 概念、两类签名、工作流与发版操作                      |
| [testing.md](./ops/testing.md)                                 | Vitest / Jest 约定与示例入口                                         |
| [pnpm-and-native-mirrors.md](./ops/pnpm-and-native-mirrors.md) | pnpm 配置与 Electron 镜像                                            |
| [distribution-publish.md](./ops/distribution-publish.md)       | 分发产物发布流程                                                     |
| [cloudflare-tunnel-nginx.md](./ops/cloudflare-tunnel-nginx.md) | Cloudflare Tunnel + 本机 nginx：把内网服务发布到公网（含配置与排障） |

### Microsoft Store（ops/store/）

| 文档                                                                           | 说明                                              |
| ------------------------------------------------------------------------------ | ------------------------------------------------- |
| [store-submission-guide.zh-CN.md](./ops/store/store-submission-guide.zh-CN.md) | 上架填写总手册（属性 / 包 / 一览 / 版权与许可等） |
| [store-package-handoff.md](./ops/store/store-package-handoff.md)               | 包 URL、R2 / Worker 托管与包页字段                |
| [privacy-policy.zh-CN.md](./ops/store/privacy-policy.zh-CN.md)                 | 隐私声明（属性页）                                |
| [license-terms.zh-CN.md](./ops/store/license-terms.zh-CN.md)                   | 许可条款（一览页）                                |
| [认证说明.md](./ops/store/认证说明.md)                                         | 认证测试人员说明                                  |

## 第三方参考（reference/）

| 文档                                                                           | 说明                                                                               |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [icons.md](./reference/icons.md)                                               | Iconify React/Vue 与 unplugin-icons；本仓库离线约定                                |
| [dnd-kit-grid.md](./reference/dnd-kit-grid.md)                                 | @dnd-kit 网格拖拽笔记（client / studio）                                           |
| [sortablejs.md](./reference/sortablejs.md)                                     | Sortable.js API 笔记（client / extension）                                         |
| [konva.md](./reference/konva.md)                                               | Konva 长文笔记（截图标注）                                                         |
| [ai-coding-agent-architecture.md](./reference/ai-coding-agent-architecture.md) | VS Code Copilot / Cursor / Codex / Cline / OpenHands 的 agent 架构对照与可迁移结论 |

## 决策记录（decisions/）

| 文档                                                                             | 说明                                                                                                |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [prisma-to-drizzle.md](./decisions/prisma-to-drizzle.md)                         | Studio 本地库从 Prisma 迁到 Drizzle 的选型依据                                                      |
| [renderer-vite-root-cause.md](./decisions/renderer-vite-root-cause.md)           | Studio renderer 构建根因分析                                                                        |
| [durable-execution-engine.md](./decisions/durable-execution-engine.md)           | cogito 可靠执行引擎：duroxide 而非 pg_durable                                                       |
| [approval-channel.md](./decisions/approval-channel.md)                           | cogito agent 写操作的人工审批通道：闸门在编排、决定走邮箱                                           |
| [no-langchain.md](./decisions/no-langchain.md)                                   | compute agent 运行时：自持薄层，不引入 LangChain / LangGraph                                        |
| [agent-orchestration-langgraph.md](./decisions/agent-orchestration-langgraph.md) | 桌面端 agent 编排：循环宿主搬到 agentd（LangGraph.js + Agent Protocol）；supersede 上一条的适用范围 |
| [agent-run-event-log.md](./decisions/agent-run-event-log.md)                     | 运行事件日志成为会话唯一真相：持久化、(epoch, seq) 游标、gap 语义                                   |
| [agent-approval-service.md](./decisions/agent-approval-service.md)               | 审批与追问升级为一等持久请求：状态机、重放、幂等结案、多客户端广播                                  |
| [agent-run-state-machine.md](./decisions/agent-run-state-machine.md)             | run 状态机收敛为单一实现：`runTurn` 上提到 `@cogito/agent-runtime`                                  |
| [agent-policy-enforcement.md](./decisions/agent-policy-enforcement.md)           | 策略与执行分离：硬禁用不可被公开接口撤销，agentd 侧工具闸门与输入校验                               |
| [agent-r5-hardening.md](./decisions/agent-r5-hardening.md)                       | R5「加固」的正确形状：不给可见终端套沙箱（状态：提议）                                              |
| [automation-hardening.md](./decisions/automation-hardening.md)                   | 定时任务加固：取舍与不变量                                                                          |
| [agentd-enterprise-arch.md](./decisions/agentd-enterprise-arch.md)               | agentd 企业级架构取舍                                                                               |
| [security-boundary.md](./decisions/security-boundary.md)                         | 安全边界：本机 agent / 桥 / 云端各信任什么                                                          |
| [agent-goal-mode.md](./decisions/agent-goal-mode.md)                             | 目标模式：状态机与驱动循环搬进 agentd，完成由 `cogito_goal_update` 工具信号决定                     |
| [knowledge-wiki-editor-first.md](./decisions/knowledge-wiki-editor-first.md)     | 知识库：staging-only 写入、一页一概念、15 种内置 type、index 收敛到 Rust；编辑器优先布局（D1–D24） |

## 调试入口

不另维护长篇 DEBUG 指南。日常调试请使用：

- 仓库 `.vscode/` 启动与任务配置
- 各应用 README：`apps/client`、`apps/studio`、`apps/extension` 等
