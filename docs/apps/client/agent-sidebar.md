# Agent 左栏会话列表：交互口径（2026-12-13）

左栏 = 工作模式 + 新建会话 / 搜索 + 工作区树（每个工作区下面挂它自己的会话）+ 底部头像。
这一版只重做了**会话行的操作**，会话来源与排序没动（排序见 `session-order.ts`，
归属折算见 `use-sidebar-branches.ts`）。

```
sidebar.tsx                    装配：新建 / 搜索 / 重命名弹窗 / 工作区表单
├─ use-sidebar-branches.ts     数据：线程列表 + 库里的行 → 按工作区分组
├─ sidebar-workspace-tree.tsx  工作区折叠 + 会话分组（持有「正在确认删除」的那一条）
└─ sidebar-session-row.tsx     一行会话的全部交互（纯 props，可单独渲染）
```

## 为什么重做

原来的删除链路是：悬停 → `⋯` → 「移除会话」 → **居中 AlertDialog** → 「移除」。
四个动作、指针两次横穿窗口，而且对话框盖住了左栏 —— 用户看不见自己到底删的是哪一条。
悬停预览也不对：用 `Popover` + `openOnHover` 手拼，没有 hover 意图判定，
指针一滑过就闪；内容是一串裸 `span`（标题 / 日期 / 工作区 / 路径）铺在 260px 白板上，
日期和路径没标签也没对齐。

## 现在的四条口径

| 动作 | 怎么触发 | 为什么 |
| --- | --- | --- |
| 打开会话 | 点行（标题按钮） | 不变 |
| 看会话信息 | 悬停 380ms 出预览卡 | `PreviewCard`：有 hover 意图判定、`closeDelay`、安全区（移向浮层不算离开）；触屏长按也能开 |
| 改会话 | 行尾 `⋯`，或**右键整行** | 右键是桌面软件的肌肉记忆（VS Code 的树、文件也是右键）；两个入口共用同一份菜单项 |
| 删除会话 | 行尾垃圾桶 / 菜单「移除会话…」→ 该行**原地**变成「移除「标题」？ 取消 / 移除」 | 确认就在指针旁，不用横穿窗口；按钮 `autoFocus` 落在「移除」上，回车即确认；Esc 不抢焦点（取消要点一下） |
| 换个工作区 | 悬停工作区头才露出 `⋯` / `+` | 两个图标常驻会一直抢工作区名的地方；键盘用 `focus-within` 也能到 |

一些实现细节：

- **会话行不再带每行相同的图标**（`file-text`）：十行一个样 = 零信息，只吃宽度。标题因此
  能用满整行（248 宽的侧栏里从约 8 个字回到约 15 个字）。
- **状态标记（未读点 / 运行中转圈）绝对定位到左侧缩进里**（`sessionBody` 18px 缩进，
  标记占 `-14px…-2px`）：每行标题因此左对齐；以前标记在标题前，带标记的行会整体右移。
  运行中优先于未读（正在跑的那一行只显示转圈）。
- **行尾操作（`⋯` / 删除）绝对定位浮在行尾**，不占标题宽度；只在悬停 / 键盘聚焦时出现，
  当前会话的行也一样（原来当前行常驻一个 `⋯`，正好压住标题末尾）。
  想点它时指针本来就在这一行，不需要它一直占位。左边缘一小段渐变，文字是淡出而不是被硬切。
- **预览卡锚在整行上**（`PreviewCardContent anchor={rowRef}`），不是锚在标题按钮上。
  锚按钮时浮层会盖住行尾的 `⋯` 和垃圾桶 —— 想点的时候发现被浮层挡着，得先等它消失。
- 预览卡两段：标题（两行封顶）/ 工作区圆点 + 名称 + 最近活动，接工作区目录（最多两条，
  多了写「还有 N 个目录」）。**不再写「点击打开 · 右键更多操作」**：浮层本身就是说明，
  这类操作提示属于文案噪音。
- `formatActivity` 与行内共用：刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期。
- 会话运行中的转圈用 `lucide:loader-circle`：`loader-2` 在 lucide 里已经不存在，
  图标子集里也没有 —— 之前那个「正在生成」其实是**空白**。
- 删除成功后 `toast.success('已移除「标题」')`；删除本身不可撤销（会话与消息一起删），
  所以确认这一步保留，只是把它搬进行内。

## 相关文件 / 测试

- `apps/client/src/views/agent/chat/components/sidebar-session-row.tsx`（交互全在这里）
- `apps/client/src/views/agent/chat/components/sidebar.module.scss`（`.sessionRemove` / `.sessionConfirm` / `.hoverCard`）
- `apps/client/src/views/agent/chat/components/sidebar-session-row.test.tsx`：点开 / 只请求确认 /
  确认态取消与确认 / 右键菜单三项 / 未读与运行标记
- `packages/design/src/components/preview-card.tsx`：Base UI `PreviewCard` 的薄封装
  （registry 未收录，按 `popover.tsx` 的写法自写）
- `packages/design/src/components/context-menu.tsx`：Base UI `ContextMenu` 的薄封装，
  条目样式与 `dropdown-menu.tsx` 一致（registry 里没有 base 语言的 `context-menu`）
