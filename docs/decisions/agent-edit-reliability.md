# ADR：编辑可靠性——匹配阶梯、读后写校验与原子多文件修改

- 状态：已采纳（2026-12-10）
- 影响范围：`apps/client/src-tauri/crates/core/src/tools/workspace.rs`、
  `packages/agent-protocol/src/policy/agent-tools.lock.json`、
  `apps/client/src/features/agent/{model/prompts.ts,tool-paths.ts,tool-labels.ts}`、
  `apps/client/src/views/agent/chat/components/parse-tool-result.ts`
- 关联：[security-boundary.md](./security-boundary.md)（写盘口的唯一性）、
  [../reference/ai-coding-agent-architecture.md](../reference/ai-coding-agent-architecture.md)

## 1. 背景

Agent 的任务失败大多发生在「改文件」这一步，而不是推理。审查发现四个具体原因：

1. `cogito_workspace_patch` 的 `oldText` 必须**字节精确**匹配。模型给的文本常常只差
   CRLF/LF 或行尾空格，于是同一处改动被原样重试十几次；
2. 没有「读后写」校验。模型读完之后文件被用户或格式化器改过，工具会静默覆盖；
3. 回执只有「改了几处」，没有命中行号、没有 diff，模型无法自查；前端只能从入参重建 diff，
   整文件写入还会显示成「全部新增」；
4. 跨文件重构只能一次一个文件调用，中途失败留下半成品；Agent 也没有任何「列目录 / glob」
   能力，找一个 `**/*.ts` 只能猜路径再试读。

对照 Claude Code（Edit/MultiEdit + 读后写约束）、Codex（apply_patch 多文件）、
Cursor（checkpoint + apply model），这四项都是基础能力。

## 2. 决策

**在现有 `cogito_workspace_write` / `cogito_workspace_patch` 上补齐，不新增 `cogito_edit`。**

理由：新增同类写工具会造成双轨——提示词、审批、锁表、前端渲染都要认两套形态，
模型也会在两个名字之间摇摆。写盘口保持「只有两个」是既有安全边界的一部分。

### 2.1 三级匹配阶梯

`oldText` 依次尝试：

| 级别 | 规则 | 回执 `match` |
| --- | --- | --- |
| 精确 | 子串完全一致 | `exact` |
| 换行归一 | 两边折成 LF 后匹配，偏移映射回原文；替换文本按文件换行风格回写 | `crlf` |
| 空白归一 | 按整行窗口比较：先忽略行尾空白，再忽略行首缩进 | `whitespace` |

- 命中多处且未 `replaceAll` 时报**具体行号**，不再只报次数；
- 三级都不中时才走原有 `describe_miss`（差换行 / 差空白 / 内容真的变了）。

### 2.2 读后写校验

- `cogito_workspace_read` 返回全文 `hash`（FNV-1a 64，不是安全哈希）；
- `write` / `patch` 接受 `expectedHash`，不一致直接拒绝，并返回当前 hash 与行数；
- 新建文件时带 `expectedHash` 视为错误（避免把「文件不存在」当成通过）。

### 2.3 结构化回执

`patch` 回执新增：

- `matches[]`：`{ index, match, line, removedLines, addedLines }`；
- `diff`：每个替换区域的 `@@ 第 N 行` + `-`/`+` 片段，单区域 40 行、总计 6 KB 上限；
- `hash`：写入后的内容指纹，供下一轮继续链式修改。

单文件调用的顶层形状保持兼容（`applied / edits / bytes / previous / snapshotPath` 不变）。

### 2.4 原子多文件修改

`patch` 新增 `files: [{ path, edits, expectedHash?, confirm? }]`，与 `path + edits` 二选一：

1. 先对**所有**文件做路径解析、写守卫、hash 校验与替换校验；任一失败则一个文件都不落盘；
2. 全部通过后逐文件「同目录临时文件 + rename」，保证单文件不会写半个；
3. 落地阶段任一失败，把已写文件按原内容回滚（best effort，失败只记 warn）。

### 2.5 目录与检索

- 新增 `cogito_workspace_glob`：gitignore 感知的 glob（`**/*.ts`、`{a,b}`），
  跳过 `node_modules/target/.git` 等；支持 `cwd` 限定与 `exclude`；
- `cogito_workspace_search` 新增 `regex`、`mode=content|files`、`exclude`，
  并改用同一套 gitignore 感知遍历。

两者都用 `ignore` crate（与 `cogito-command` 同一版本），`regex` 走 workspace 依赖。

### 2.6 行号锚点与预演

- `edits[]` 新增 `startLine` / `endLine`（1 开始、含端点；省略 `endLine` 只改一行），
  与 `oldText` 二选一；两者都给时先按行范围切片，再用 `loose_equal`（忽略换行与每行首尾空白）
  校验，不一致直接拒绝（防止用过期的行号改错地方）；
- `preview: true`：预检、替换、diff、matches 全做但**不落盘**；
  用于模型「先看结果再提交」与前端预览，多文件模式同样支持。

### 2.7 搜索上下文

`cogito_workspace_search` 新增 `context: 0..5`，每条命中带回 `before` / `after` 行
（同样是 gitignore 感知的遍历）。`mode=files` 时不带上下文。

## 3. 后果

- 模型面契约只有 `write` / `patch` 两个写工具，安全边界的论证不用重写；
- 单文件回执向后兼容；多文件回执是新形状，前端已按 `files[]` 收集审阅路径与净增删；
- 新增一个只读工具名，必须同步 `agent-tools.lock.json`（否则工具面自检会报 `unexpected`）；
- 依赖面新增 `ignore` / `regex`，两者都已在 `Cargo.lock` 中（由其它 crate 引入）。

## 4. 不做的部分

- `create / delete / move` 专用工具：当前用 shell 会绕过写守卫，需与策略层一起设计；
- 写后诊断回灌：需要先有结构化 shell / diagnostics 通道（下一步）。

## 5. 验证

- `cargo test -p cogito-core --lib`（workspace 模块 33 例，新增覆盖：CRLF、行尾空白、
  歧义行号、过期 hash、matches/diff、glob 过滤、regex/files 搜索、多文件原子性、
  行号锚点、越界行号、行范围与 oldText 不一致、preview 不落盘、搜索上下文）；
- `vitest run src/features/agent/tool-paths.test.ts src/views/agent/chat/components/parse-tool-result.test.ts`。
