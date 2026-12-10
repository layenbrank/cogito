# 对话活动流（Activity Stream）

对话里的工具调用不再「一卡一型」，而是统一成**一轮一条活动流**：

- 一次调用 → 一行 `ActivityRow`（图标 / 动词 / 等宽对象 / 统计 / 耗时 / 状态，28px 行高）；
- 连续同类调用 → 一个 `ActivitySection`（分区头：探索 / 编辑 / 运行 / 浏览 / 检索 / 子任务 + 步数 + 聚合统计）；
- 整轮过程仍由 `DefaultProcessGroup` 收成一行，最终回答常驻可见。

## 分层

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 模型（纯函数） | `apps/client/src/views/agent/chat/components/activity/model.ts` | `toToolActivity`（分类 / 动词 / 对象 / 统计 / 失败）、`toSectionSummary`（分区头与聚合 ±行 / 失败数） |
| 行原语 | `packages/design/src/assistant/activity-row.tsx` | 28px 行、状态图标、统计格、耗时、可折叠详情、收起前钉滚动 |
| 分区原语 | `packages/design/src/assistant/activity-section.tsx` | 分区头（图标 / 名称 / 步数 / 统计）+ 左侧轨道 |
| 工具行 | `apps/client/.../activity/activity-step.tsx` | 覆盖 `ThreadComponents.ToolFallback`：行 + 变体详情 + 行内审批 |
| 分区 | `apps/client/.../activity/activity-group.tsx` | 覆盖 `ThreadComponents.ToolGroup`：按语义把一段连续调用切成多个分区（探索 / 编辑 / 运行…），再按子节点顺序切片渲染 |
| 整轮外壳 | `apps/client/.../activity/activity-turn.tsx` | 覆盖 `ThreadComponents.ProcessGroup`：复用 `DefaultProcessGroup`，结算收起时额外写一句构成（`探索 8 · 编辑 3 (+120 −30) · 运行 4 · 1 失败`） |
| 接线 | `views/agent/chat/chat.tsx`、`features/agent/dock/dock.tsx` | `ToolFallback: ActivityStep`，`ToolGroup: ActivityGroup`，`ProcessGroup: AgentActivityTurn`；两处还都挂 `ReasoningGroup: AgentProcessGroup`、`RunSummary: AgentRunSummary`（思考折叠与回合小结在同两处一致） |

## 分类口径（`toActivityKind`）

| kind | 判定 | 分区 | 统计 |
| --- | --- | --- | --- |
| `edit` | `usesWriteCard` | 编辑 | `parseWriteDiffStat`；参数里没有 diff（定点替换）时从结果 `matches[].addedLines/removedLines` 汇总 → `+N −M` |
| `run` | `isShellTool` | 运行 | 结果 `elapsedMs` → `8.2s`；`isRunning` → `仍在运行` |
| `web` | `isWebTool` | 检索 | `parseWebSources().length` |
| `browser` | `isBrowserTool`（排在 `read` 之前，否则 `browser_read` 会被当成读文件） | 浏览 | `total`/`items` → `N 元素`、`chars` → `N 字`、`elapsedMs` |
| `retrieval` | `isRetrievalTool` | 检索 | `parseRetrievalHits().length` |
| `subagent` | `isSubagentTool`，或名字含 `agent_wait` / `agent_result` | 子任务 | `status` → 排队中/执行中/已完成/失败/已取消、`waitedMs` |
| `calendar` | `isCalendarTool` | 日程 | — |
| `search` | `isSearchTool` 或名字含 `search`（检索类已先行排除） | 探索 | 结果 `count` → `N 处` |
| `read` | `isReadTool` | 探索 | 结果 `totalLines` → `N 行` |
| `other` | 其余 | 动作 | — |

新增工具时只需要：在 `model.ts` 补 kind / 统计；详情需要新形态时在 `activity-step.tsx` 加一个分支（不要再造一张卡）。

## 详情变体（当前）

- 写文件：`parseWriteCodeDiff` → `CodeDiff`；
- 命令：命令 + cwd 行 + 输出（`parseToolOutputText`）；
- 联网：来源清单（标题 / 域名）+ 原始结果；
- 浏览：页面标题 + 地址 + 动作（`action` / `selector` / `value`）+ 可交互元素大纲（最多 12 条，带剩余数）+ 网络请求（method / url / status）+ 正文 / 截图（`mimeType` + `base64`）+ 失败原因；
- 检索：命中段落（来源 / 定位 / 片段 / 分数）；
- 工作区搜索：命中行（路径:行号 + 代码行）；
- 子任务：标题 + 状态药丸（运行中带脉冲点）+ 运行目标（`jobID` / `model` / 层级）+ 指令 + 超时提示 + 摘要 / 错误，带 `sessionID` 时给「打开会话」（`leaveNewThread` + `threads.reload()` + `switchToThread`）；
- 读文件：正文（优先 `content` / `text` / `body`）；
- 日程：时间 + 标题 + 备注；
- 其余：参数与结果原文（`argsText` + 输出），浅底面板、`max-h-72`；

格式约定：

- 结果为序列化 JSON 时先排版再展示（`prettify`），不把一长串转义字符摊在屏幕上；
- 详情面板都带「复制」（`navigator.clipboard`），不用手选文本；
- 解析统一走 `toOutputRecord`：对象与 JSON 字符串两种形状都吃（MCP 文本通道会把对象序列化成字符串）。

审批：`ApprovalBar` 挂在行下，始终可见（不藏在折叠里，不弹窗）。

失败行在状态**转为失败时**自动展开一次（不是只有首帧 `defaultOpen`）：流式中途跑挂的工具，
用户能直接看到错误正文；之后手动关掉就保持关，重渲染不抢回来。

## 执行中的实时输出

ACP 的 `tool_call_update(status: in_progress)` 带内容时映射成 `tool-progress` 事件：
`chat-model` 把它当 **interim result**（库的 `isPreliminary`）发给 UI，所以命令输出、浏览器读到一半的
大纲是「滚出来」的，不必等终态。约束：

- 进度是**易失**状态：`background-turn` 不把它写进本地 ring / Rust 事件环 —— 否则长命令的每一帧
  都会把真正的 `tool-call` / `tool-result` 挤出 4000 条窗口，刷新后补历史就缺卡；
- 同一份内容重复到达会去重，不额外刷快照；终态到达后迟到的进度不覆盖结果；
- 纯状态跳变（没有产出）不进事件流；
- 跑命令且行处于收起时，行下额外显示**最后一行输出**（`agent-activity-live`，单行截断）——
  不用展开就能看到「现在到哪了」，展开后不再重复。

## 与旧链路的关系

`tool-card*.tsx` 这批卡片（连同它们的体、测试）已删除；`parse-tool-result` / `tool-output` 里的纯解析函数仍在复用，后续可再拆成 `lib/tool-parse/*`。
下一步（单独一轮）：

1. ACP 侧补 `kind` / `locations`，Rust 补 shell `exitCode`（`isRunning` 已有）；
2. 轮次头聚合（`探索 8 · 编辑 3 · 命令 4（1 失败）· 2m14s`）与密度持久化；
3. studio 对齐。

## 验证

- 模型：`pnpm --filter @cogito/client exec vitest run src/views/agent/chat/components/activity/model.test.ts`
- 行原语：`pnpm --filter @cogito/design exec vitest run src/assistant/activity-row.test.tsx`
- 回归：`pnpm --filter @cogito/client exec vitest run src/views/agent/chat/components`
