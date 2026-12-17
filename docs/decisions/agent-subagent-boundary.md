# ADR：子代理的能力边界（只读并行工，不是第二个自己）

- 状态：已采纳（2026-12-10）
- 影响范围：
  - `apps/client/src-tauri/crates/core/src/tools/agents.rs`（工具面 + 摘要上限 + 能力说明）
  - `apps/client/src-tauri/crates/core/src/tools/workspace.rs`（路径规范化、越界报错、`cwd` 收敛）
  - `apps/client/src-tauri/crates/core/src/tools/code.rs`（同一套路径规范化）
  - `apps/client/src-tauri/src/bridge/app_tools.rs`（`summaryTruncated` 透出）
  - `apps/client/src-tauri/src/bridge/{command.rs,service/tools.rs}`（取消、等审批标记、终端写入回读）
  - `apps/client/src/features/agent/subagent/index.ts`（provider 继承、空壳会话回收、审批策略、`origin/parentID`）
  - `apps/client/src/features/agent/context/model/{prompts,prompt-context}.ts`（能力边界与白名单进提示）
  - `apps/client/src/features/agent/session-list.ts`（会话列表口径：子会话不进列表）
  - `apps/client/src-tauri/crates/database/src/entity/agent_session.rs` + `migrations/agent_session_schema.rs`（`origin` / `parentID` 补列）
- 关联：[agent-edit-reliability.md](./agent-edit-reliability.md)、[agent-task-state.md](./agent-task-state.md)

## 1. 背景：两次真机对照实验

用「有客观标准答案」的只读任务跑 `cogito_agent_spawn`，每题都由人独立取一份标准答案核对：

| 场景 | 子任务返回 | 独立核对 | 结论 |
| --- | --- | --- | --- |
| 非白名单 cwd + 需要终端（`node -v` / 数 `*.md` / 算术） | `null` / `null` / 482 | v24.18.0 / 0 / 482 | 只有纯推理对；两项如实置 `null` 并说明原因（没编造） |
| 已登记工作区内只读任务（`docs/**/*.md` 计数 + 前 3 个路径 + `AGENTS.md` 首行） | 24 / 完全一致 / 一致 | 24 / 相同 | 干净通过 |

失败原因有两条，都不是「模型不会用工具」：

1. `cogito_terminal_run` 被判成写类工具，子会话**没有人能点审批** → 一律拒绝；
2. 会话 cwd 可能是用户家目录（会话没绑工作区时的兜底），而 `cogito_workspace_*` 只认
   已登记的根 → 第一调用就在白名单外失败，报错还带着 `\\?\` 前缀，看起来像传错了路径。

## 2. 决策

### 2.1 边界：写权限跟着**父会话的审批档**走

子会话没有人替它点卡，所以它的写权限不能由自己申请，只能由父会话的档位决定：

| 父会话档位 | 只读工具 | 写文件 / 执行命令 |
| --- | --- | --- |
| 自动审批 / 目标推进 | 放行 | 放行（用户已授权无人值守） |
| 询问审批 | 放行 | **提升到父会话 UI**，用户点一次就继续（5 分钟不答按拒绝） |
| 只读 | 放行 | 直接拒绝，不打扰用户 |

第三条路（询问档）是本次补上的关键一步：以前一律拒绝，结果是「让子任务跑一遍测试」这种
最正常的并行活直接不可用；反过来一律放行又等于替用户做了决定。把请求抬到父会话的
`SubagentApprovalSurface`（`features/agent/subagent-approvals.ts` + 对话区浮层）既保住了
「不静默提权」，也让子任务真的能干完整活。

配套细节：

- 回执只有**一个出口**：排队模块只负责等用户，`subagent.ts` 统一调 `respondToApproval`；
- 用户可能点进子会话自己的卡（那张卡也真的存在）：浮层每秒查一次票据状态，已有结论就自动收卡；
- 子会话收尾（成功 / 失败 / 取消）→ `clearSubagentApprovals(threadID)`，不留死票据；
- 回合被 abort → 立即按拒绝收尾，不让生成器挂在 await 上。

### 2.1b 深度必须在**开跑前**登记

为准备嵌套测试时发现的真 bug：`depth_by_session` 原本只在 `settle`（跑完回填）时写入，
而子会话**在自己跑的过程中**就可能 spawn 孙任务 —— 那一刻表里还没有它，孙任务被算成第 1 层，
于是「最多 2 层」形同虚设（可以一路开下去）。修法：渲染进程建完会话、开跑前调
`agent:subagentStarted` → `Board::attach_session` 登记深度；`settle` 仍会再写一次（幂等）。

### 2.2 路径：进入工具层的第一时间去掉 verbatim 前缀

`fs::canonicalize` 在 Windows 上返回 `\\?\C:\x`。内部做前缀比较没问题（两边同源），
但写进回执/报错后：

- 用户看到的是自己没传过的路径，第一反应是「工具跑错目录」；
- 模型会把 `\\?\` 带进后续拼接、正则与字符串比较，命中判断全错。

因此 `workspace.rs` 增加 `plain()` / `canonical()`，**所有**回执与报错里的路径都经它；
`code.rs` 的根解析同样走这条（否则 `starts_with` 会因为一边带前缀、一边不带而误判越界
—— 这一条是本次改动中真实踩到的回归，被 `code::outline_lists_file_symbols` 抓到）。

### 2.3 越界：报错必须列出可用的根

只说「不在已登记的工作区目录内」，模型不知道该改成什么，只能换路径试错。
新的文案带上 `可用的根：A | B`，一句话就能让模型自己纠正。

`search` 的 spec 一直写着 `cwd`，实现里却从未读过它（模型传「只在这个目录下搜」，
实际扫了整棵工作区）—— 现在 `glob` 与 `search` 共用 `scope_roots()`：在根内就只搜它，
不在根内就报错并列根。**不做静默替换**：把「搜了别的目录」说成「0 个匹配」比报错更糟。

### 2.4 白名单进系统提示

`buildPromptContext()` 采集 `workspaceFolders`，环境段输出一行工作区白名单。
会话 cwd 落在白名单外是常态，提前把根写清楚，能省掉「失败 → 读报错 → 重试」那一轮；
对子会话尤其重要 —— 它看不到本对话，也看不到用户的窗口状态。

### 2.5 结果：截断要可观察

摘要上限 2KB（保护父会话上下文）。但只把文本剪短而不作声，父 agent 会拿半截摘要
当完整结论。`settle` 现在记 `summaryTruncated`，`wait` / `result` **共用**
`agents::summary_hint(bool)` 回执同一句「完整产物让它写进文件再回传路径」——
先前只有 `wait` 带提示，用 `result` 取结果的路径会把半截当全部。

### 2.6 子会话不进会话列表（2026-12-11）

子会话有自己的 transcript 与 ACP 绑定，但它是一次派生的内部工作区，**不是用户开的会话**。
四家同类产品的口径完全一致，照抄即可：

| 产品 | 子代理存哪 | 进会话列表 / resume？ |
| --- | --- | --- |
| VS Code Copilot | 父 session 内的另一种 chat（`chatResource`） | 否 —— 文档原话：Sessions 视图「doesn't list subagent chats in that hierarchy」 |
| Codex | 独立 rollout 文件 | 否 —— 可列来源硬编码 `Cli/VSCode/Custom`，`SubAgent` 不在内 |
| Claude Code | `<sessionId>/subagents/agent-*.jsonl` | 否 —— picker 只枚举顶层 `*.jsonl`，`listSessions` 不返回子文件 |
| Cursor | 独立子 composer + 自己的 `store.db` | 否 —— `composerHeaders.isSubagent` 为真即从顶层列表消失 |

落地方式：

- `agent_session` 增 `origin`（`main` / `subagent`，老行回填 `main`）与 `parentID`；
  补列走 `agent_session_schema::column_patches()`，不升迁移版本；
- 会话列表口径收敛到 `features/agent/session-list.ts`（`isListedSession`）：左栏、会话搜索、
  命令面板、任务的「固定对话」选择器、启动时的「回到在跑的会话」共用它；
- 子会话仍然**可查看**：父对话的子任务卡片 →「打开子会话」（只读视图）+ 顶部
  「返回父会话」—— 导航根永远是父对话；
- 不在 `findThreads()` 里过滤：`switchToThread` 依赖线程在 `threadIds` 里，藏在视图层
  既能做到「列表里没有」，又不用给子会话另写一套只读渲染。

### 2.7 取消与「在等审批」必须可判定（2026-12-14）

两个只在真机对照里才暴露出来的缺口：

**取消。** 任务板一直有 `Status::Cancelled`，但只允许子任务**自报**，父会话没有出口，
于是「派出去的长任务发现写错了也不能收」——只能等它跑完。现在补
`cogito_agent_cancel(jobID, reason?)`：台账先钉成 `cancelled`（之后子任务再报「成功」
也翻不了案，`parent_cancel_wins_over_late_report` 钉住），再发
`agent://subagent-cancel` → 渲染进程 `abortBackgroundTurn` 停掉子会话 + 收掉挂着的
审批卡 + 回填一次 `cancelled`。顺序不能反：先停会话会出现「会话已停、台账还在 running」。

**在等审批。** `wait` 只等 30–120 秒，而审批等待是 5 分钟，两者长短不一致本身没问题，
问题在于**状态看不出区别**：`running` 既可能是真在跑，也可能是卡在一张没人点的卡上。
于是渲染进程在挂卡/收卡时调 `agent:subagentApproval` 打标记，`wait` / `result` 回执带
`awaitingApproval`，超时提示直接换成「提醒用户在子任务视图里点掉那张卡，不要重试 spawn」。

`terminal_write` 也顺手补上同类「可判定性」：回执原本只有 `{id, bytes}`，命令报错与成功
长得一样（`del /q` 在 pwsh 里报错、回执却说写了 14 字节）。现在不带 `quietMs` 时回执附
「写入不代表成功」的 hint；带 `quietMs` 时等这段输出安静下来，把 `output` / `isRunning`
一起回（等待循环与 `terminal_run` 共用 `wait_for_termination` 的同一份实现）。

仍未做：审批卡要不要**上浮到父会话**、要不要标「哪个子任务要写哪个文件」。这是产品选择
（继承 / 上浮 / 禁止），且落在客户端视图区，等口径定了再做。

## 3. 已知欠账（未在本次实现）

1. ~~父会话代审批~~ **已实现（2026-12-10 第二轮）**：见 2.1。剩下的扩项是「允许并记住」
   （一次授权覆盖后续同类调用），需要把 grant 记在父会话上，属于策略层的一部分。
   **审批卡落哪个视图、要不要带「某子任务要写某文件」的来源**也仍未定（见 2.7 末段）。
2. **delegate 的 resume**：当前失败即终态，任务板在进程重启后清空（`wait` 的 hint 已如实
   说明）；没有「接着上次跑」的语义，测不了也不该假装有。
3. **结构化结果**：要求子任务「只输出 JSON」只是引导。程序化消费必须做「从文本抽 JSON」
   的容错，或者干脆让它把产物写进文件、只回传路径。
4. **上下文隔离**：子任务看不到父对话，路径 / 命令 / 验收标准必须在 `prompt` 里写全；
   「同文件并行改」一定冲突，分区只能由父会话负责。
5. **历史子会话**：补 `origin` 之前创建的子会话没有来源标记（老行回填 `main`），
   仍会出现在列表里。它们与用户会话在库里无法区分（标题 = 子任务名、没有父指针），
   只能手工删除 —— 这也是「补列回填 `main`」而不是猜一个来源的原因。

## 4. 验证

- `cargo test -p cogito-core --lib` 全绿，含新增
  `canonical_paths_lose_the_verbatim_prefix`、`outside_cwd_lists_available_roots`、
  `attach_session_caps_nesting_before_settle`、`attach_session_rejects_unknown_job_and_empty_session`、
  `parent_cancel_wins_over_late_report`、`cancel_is_idempotent_and_reports_unknown_jobs`、
  `summary_hint_is_shared_by_wait_and_result`、`awaiting_approval_is_settable_and_cleared_on_settle`、
  `awaiting_approval_is_cleared_by_cancel`、
  `summaryTruncated` 断言与 `spawn_request_rejects_relative_cwd`；
- `cargo check -p cogito --lib` 通过；
- client `pnpm type-check` 通过；`vitest run src/features/agent` 全绿，含
  `subagent-approvals.test.ts`（入队 / 允许 / 拒绝 / 超时 / 取消 / 去重 / 按线程回收 / 订阅）
  与 `decideSubagentApproval` 的四档用例；
- 真机复测口径：
  1. 已登记工作区内的只读任务一次通过；
  2. 白名单外 cwd 得到带根列表的报错，而不是 `\?\` 路径；
  3. 询问档下让子任务跑一条命令 → 父会话底部出现审批卡，点「允许一次」后它继续跑；
  4. 嵌套：子任务里再 spawn 孙任务能起来（depth=2），曾孙任务报「最多 2 层」。
