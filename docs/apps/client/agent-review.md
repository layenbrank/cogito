# Agent 右栏审阅

右栏「审阅」不再只是一个「未提交变更」列表：它要回答四件事 ——
**代码拉没拉**、**本地和远端各差什么**、**哪些改动已暂存**、**点开能看到具体差异**。
同一个面板里还能切文件夹、切分支（含远端）、暂存 / 提交 / 抓取 / 拉取 / 推送。

## 单一真源：当前文件夹

一个工作区可以挂多个目录（frontend / backend / docs…）。以前文件树自己记一个
`selectedRoot`，审阅直接拿「列表第一个文件夹」，composer 又是第三份口径 ——
切了文件夹，三个面板看的不是同一棵目录。

现在统一到 `features/agent/workspace/active-root.ts`：

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| 内存态 + 持久化 | `selectedByWorkspace: Map<workspaceID, path>` | 落 `agent.activeRootByWorkspace`，重启后停在上次的文件夹 |
| 写入 | `selectActiveRootPath(workspaceID, path)` | 变化时通知所有订阅方 |
| 订阅 | `useActiveRootVersion()` | `useSyncExternalStore` 版本号，面板据此重算 |
| 解析 | `useActiveWorkspace().rootPath` | 选中的优先；已从工作区移除则回落第一个 |
| 主文件夹 | `useActiveWorkspace().primaryRootPath` | 列表第一个，不随切换改变 |
| 切换 UI | `WorkspaceFolderChips` | 文件夹 > 1 才出现，文件树与审阅共用 |

约束：新增面板读「工作区根」一律用 `useActiveWorkspace().rootPath`，
不要再自己存一份选中目录；需要「真正的主目录」时才用 `primaryRootPath`。

## 共享 Git 快照与动作层

`features/agent/workspace/git.ts` 是 agent 侧唯一的 Git 出口：

- `useWorkspaceGitSnapshot(rootPath)` 一次拿全：仓库探测 / 分支 / 变更 / 上游分歧 / 分支清单；
  同一 `root + revision` 的并发请求共享一个 promise，多个面板同时挂载不会重复打 IPC；
  每次读取前先 `workspaceGit:invalidate`，避免工作区改动因指纹未变而命中旧缓存。
- 动作函数：`refreshNow` / `fetchNow` / `pullNow` / `pushNow` / `checkoutNow` /
  `stageNow` / `unstageNow` / `discardNow` / `commitNow`。
  成功即 `bumpWorkspaceRevision()` + toast，失败 toast 并返回 `{ ok, message }`。

跨面板失效走 `features/agent/workspace/revision.ts` 的版本号广播：

```
审阅点「拉取」→ pullNow → bump revision
        ├─ 审阅：快照重读（分支 / ahead / behind / 文件清单）
        ├─ 文件：WorkspaceFilePicker 重拉
        ├─ 提交历史：重拉
        └─ 代码窗：use-code-workspace-effects 订阅 revision → invalidate + refresh
```

代码窗的 store（`stores/code-git.ts`）在 checkout / fetch / pull / commit / stage /
unstage / discard 成功后同样 bump，所以「代码窗切分支 → 审阅自动更新」是反过来的同一条通道。

## 审阅面板结构

```
┌ 状态栏 ─────────────────────────────────────────────┐
│ [文件夹 chips]（> 1 个文件夹时）                      │
│ [分支 ▾ ↑2 ↓1]            [抓取][拉取][推送][刷新]  │
│ ☁ origin/main  ↑2 ↓1                                │
└─────────────────────────────────────────────────────┘
待拉取   上游有、本地没有（拉取会改这些文件）
待推送   本地有、上游没有（推送会发这些文件）
暂存的更改  HEAD ↔ 暂存区
更改（未暂存） 暂存区 ↔ 工作区
未跟踪   新文件
本会话改动 工具写过但 git 还没感知的路径（通常是忽略文件）
┌ 提交框 ─────────────────────────────────────────────┐
│ 提交说明（多行）                                    │
│ [提交 ▾ 提交所有更改]                               │
└─────────────────────────────────────────────────────┘
```

按钮语义（都写进 `title`，不再出现「一个刷新图标猜不出干什么」）：

| 按钮 | 做什么 | 禁用条件 |
| --- | --- | --- |
| 抓取 | `git fetch`：只更新远端跟踪分支，不动工作区 | 非仓库 / 进行中 |
| 拉取 | `git pull`：把上游提交并入当前分支 | 没有上游 |
| 推送 | `git push`；无上游时自动 `--set-upstream origin <branch>` | 非仓库 / 无分支 |
| 刷新 | 先 `invalidate` 再重读本地状态 | 进行中 |

## Diff 口径

后端 `git::diff` 的 `DiffScope` 决定「没有 oid 时拿什么对比」：

| 场景 | 前端传参 | 后端等价命令 | 左右两侧 |
| --- | --- | --- | --- |
| 工作区 | 不带 `side` / oid | `git diff HEAD` | HEAD ↔ 工作区 |
| 暂存的更改 | `side: 'staged'` | `git diff --cached` | HEAD ↔ index |
| 更改（未暂存） | `side: 'unstaged'` | `git diff` | index ↔ 工作区 |
| 本地 vs 上游 | `oldOid: headOid, newOid: upstreamOid` | `git diff HEAD origin/main` | 待拉取 |
| 上游 vs 本地 | `oldOid: upstreamOid, newOid: headOid` | `git diff origin/main HEAD` | 待推送 |
| 提交对比 | `oldOid` / `newOid`（空串 = 空树） | `git diff <old> <new>` | 任意两侧 |

右栏内联差异统一走 `AsideDiff`，标题按口径显示（`HEAD ↔ 暂存区` / `暂存区 ↔ 工作区` /
`origin/main ↔ HEAD` 等）；大重写仍走 hunks 分页。

## 储藏：列表在面板里，不在「⋯」菜单里（2026-12-10）

VS Code 的 Source Control 把储藏当成一个独立视图（Stashes）：列表直接可见，标题栏「+」直接
`git stash`，只有「包含未跟踪 / 自定义说明」才多问一步。照这个口径重做：

- `features/git-operations/stashes-section.tsx`：表头（折叠 + 计数 + 「+」+「⋯」）。「+」= `git stash`
  （不含未跟踪，与 VS Code 的 `Git: Stash` 一致），「⋯」里是「储藏（包含未跟踪）」与
  「储藏（自定义说明…）」；每条储藏自己的「⋯」直接给「应用（保留）/ 弹出（应用并删除）/ 删除」。
  以前是二级菜单里塞前 10 条，条目一多就看不全。
- **点一条储藏就地展开它的文件清单**（状态字母 + 文件名 + 增删行数），点文件开 diff —— 与 VS Code
  的 `View Stash` / 点开储藏节点一致。`workspaceGit:stashFiles` 解析 selector（只认 `stash@{n}`）
  成提交，再复用 `show_commit`；**每个文件自带 `baseOid` / `headOid`**，因为它必须是逐文件给的：
  - 普通改动：`base` = 储藏提交的第一父，`head` = 储藏提交；
  - `git stash -u` 收进去的未跟踪文件不在储藏提交的树里，而在第三父 `stash@{n}^3`（base 就是储藏提交），
    用一对全局 oid 去读只会两侧都空，页面就会假报「内容相同」。
  前端把这两个十六进制 oid 当 `oldOid/newOid` 交给现有 diff 通道（审阅面板开右栏内联 diff，
  代码窗开 diff 标签）。
- 差异标签的 `relative` 由打开方直接带过去（`toOpenDiffTab({ relative })`），不再从
  `workspaceRoot` 反推：多根时 `workspaceRoot` 未必是仓库根，反推会退化成文件名，
  读树两侧都空 —— 同样是「明明有改动却显示内容相同」。真的两侧都读空而 `numstat` 说有改动时，
  `plan_diff` 会用 `git show <oid>:<path>` 再读一次，仍读不到就报「读不到 … 在这一对版本里的内容」，
  不再把失败说成「没有差异」。
- 位置：审阅面板放在改动下面（`aside-review-list.tsx`），代码窗放在「更改」栏底部
  （`views/code/workspace/scm/surface.tsx`）—— 两边同一份组件，只是数据源不同。
- 默认 `git stash` 只收已跟踪改动；`git stash --staged` 还没有后端参数，需要时再补
  （Rust 侧 `workspaceGit:stashPush` 目前只认 `message` / `isIncludeUntracked`）。

## 变基不再弹对话框（2026-12-10）

以前「变基到…」要填一个表单（目标分支 + autostash 开关）。VS Code 里对应的
`Git: Rebase Branch...` 是 quick pick，而最常见的「跟上游对齐」根本不用选目标。现在：

- 「⋯」里是直接的 **变基到上游**（`git rebase --autostash`，目标 `@{u}`），没有上游时禁用并在
  `title` 里说明原因；冲突后照旧由顶部「继续 / 中止」条接管（菜单里也有同样两项）。
- 自定义目标的入口先去掉（`rebase-dialog.tsx` 已删除）；要恢复的话应当做成 quick pick，
  不要退回「表单 + 确定」。

## 复用源码管理组件

审阅不复制一套 UI，直接复用代码窗的 props 驱动组件：

- `views/code/workspace/scm/changes.tsx` —— 分组、行内暂存/撤销、右键菜单；
  `onOpenDiff(relative, kind)` 把分组信息带出来，审阅据此选对 diff 口径。
- `views/code/workspace/scm/commit-bar.tsx` —— 提交 / 提交所有更改。
- `views/code/workspace/scm/discard-dialog.tsx` —— 撤销与删除确认。
- `views/code/workspace/scm/branch-switcher-view.tsx` —— 纯展示分支下拉，
  代码窗用 store 数据、审阅用共享快照数据；菜单分「本地分支 / 远端分支」两组，
  点远端分支在本地无同名分支时走 `checkout -b … --track`。

## 后端命令

| 命令 | 作用 |
| --- | --- |
| `workspaceGit:upstream` | 上游名、两侧 oid、ahead/behind 计数与两侧文件清单（200 条上限 + 截断标记） |
| `workspaceGit:push` | 普通推送 / `--set-upstream` 首次推送 |
| `workspaceGit:branches` | `{ current, branches, remotes }`，远端过滤 `<remote>/HEAD` |
| `workspaceGit:checkout` | 可选 `fromRemote`：本地无同名分支时建跟踪分支 |
| `workspaceGit:diff` / `diffMeta` / `diffHunks` | 新增 `side: worktree \| staged \| unstaged` |

## 已知取舍

- `probe` 以 `.git` 标记判定仓库：仓库子目录、submodule 路径会显示「不是 Git 仓库」。
- 多远端同名分支（如 `origin/main` 与 `upstream/main`）视为独立条目，切换时按传入全名处理。
- 提交钩子 / GPG 失败原样透出错误信息，不在此层改写。
- 撤销 / 删除仍走确认框，但 agent 面板与代码窗共用同一个对话框语义（未跟踪 = 删除文件）。

## 多根工作区：面板之间怎么同步

一个工作区挂多个目录时，三件事必须一致，否则用户会看到「审阅是 A、历史是 B」：

1. **当前文件夹只有一个**（`active-root.ts`）。文件树不再自存 `selectedRoot`：
   `AsideFilesRoots`、审阅与历史的 chips、composer footer 都走 `selectRoot`。
2. **面板按 `threadID + rootPath` 重挂**（`AgentAside` 的 `panelKey`）：换文件夹等于换数据源，
   展开的提交、正在看的 diff、文件树的浏览位置都只对一个目录成立，重挂比逐个手动清 state 更可靠。
3. **刷新是同一个动作**：审阅与历史都调 `refreshNow(rootPath)`（invalidate + bump revision）。
   历史还跟随 `useWorkspaceRevision` 自动重拉，并在「展开的提交已不在列表里」（reset / 切分支）时自动收起。

历史面板顶部因此固定给出「当前文件夹名 + 分支名」，分支取自与审阅同一份
`useWorkspaceGitSnapshot` 快照 —— 两个面板不可能显示不同的分支。

## 引用路径：相对路径只对一根成立

`workspaceFiles:search` 支持多根（`roots: string[]`），但命中项的 `relative` 是**相对它所在的那根**；
而会话 cwd 只等于工作区主文件夹，所以交给 agent 的路径必须折算
（`features/agent/workspace/paths.ts` 的 `toAgentPath`）：

| 场景 | 引用路径 |
| --- | --- |
| 主文件夹内的文件 | 相对路径 `src/app.tsx` |
| 其他文件夹内的文件 | 绝对路径 `/repo/backend/src/main.rs` |
| 文件夹自身（整体引用一个项目） | 绝对路径 |
| 不在任何文件夹内 | 跳过，并 toast 提示 |

`@` 触发器据此搜**整个工作区**：结果行尾标出所属文件夹，`@api` / `@api/src` 命中工作区文件夹时
收窄到那个文件夹，文件夹本身也是候选项。`+` 面板的工作区选择器顶部有文件夹 chips，
但它是**局部切换**（只影响这个选择器），不改变全局「当前文件夹」。
