# 右栏浏览器：浮层让位（「历史列表只在没开标签页时可见」的正解）

> 结论先行：右栏页面是**窗口级原生子 webview**，永远画在 HTML 之上。所以**任何**
> 压在页面上的 HTML（下拉、建议列表、菜单、悬浮框、通知、对话框）都必须让页面让位：
> 先截一帧 → 截图铺满占位区 → 再 `visible(false)` 藏掉原生层。
> 「让位」不是逐处记得打标记的事，而是**判定问题**：谁画在上面，谁就该触发让位。

## 1. 现场症状

地址栏聚焦 / 输入时，建议列表里有「历史记录」「本页历史」「导航磁贴」三组行。实际：

| 场景                               | 现象                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------- |
| 没有打开任何标签页（没有 webview） | 列表正常显示，历史记录能用                                             |
| 打开任意标签页（有 webview）       | 列表**整块看不见**，只有页面；看起来像「历史记录只有没开标签页时才有」 |

根因不是取数，也不是 z-index：那个 `<ul>` 是**手写浮层**，没有声明 `data-webview="false"`，
于是 `useBrowserRect` 的遮挡判定认为「页面上没有东西」，原生层保持可见，把列表盖住了。
（design 包的 `DropdownMenu / Popover / Dialog / Select / Combobox` 自带这个标记，
手写浮层必须自己加 —— 漏一处就是「功能看起来没做」。）

## 2. VS Code 的标准做法（实读源码）

目录：`src/vs/workbench/contrib/browserView/electron-browser/`。VS Code 也把页面放在
Electron 的原生层（`WebContentsView`）里，所以它面对同一个「HTML 盖不住原生层」的问题，
解法分三块：

### 2.1 `overlayManager.ts` —— 谁画在上面，由 hit-test 决定

- 维护一份**浮层清单**（`OVERLAY_DEFINITIONS`）：`monaco-menu-container` /
  `action-list-submenu-panel`（菜单）、`quick-input-widget`（quick pick，地址栏建议列表就是它）、
  `monaco-hover` / `editor-widget` / `suggest-details-container`（悬浮）、
  `monaco-dialog-modal-block`（对话框）、`notifications-center` / `notification-toast-container`（通知）、
  `context-view`（通用浮层）；
- `MutationObserver`（`childList` + 每个浮层元素的 `style` / `class`）盯增删与挪位，
  结构一变就重算；
- `getOverlappingOverlays(element)`：先算浮层与元素的**矩形相交中心点**，再用
  `elementFromPoint` 做 **z 序复核** —— 只有「那一点上真正画在最上面的就是它」才上报。
  命中链里要跳过 `context-view-block`（全屏拦截层）与 webview 自身图层；
- 事件 `onDidChangeOverlayState` 只发状态变化。

要点：判定是**几何 + z 序**，不是「谁记得上报自己」。

### 2.2 `webContentsViewHost.ts` —— 让位的状态机

单一入口 `_refresh(restartScreenshot?, hideImmediately?)`，可见性只有一条公式：

```ts
_shouldShowPage() = _editorVisible && !_obscured && !_hiddenAsAnchor && !!model.url && !model.error
```

| 时机                          | 动作                                                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态没变、`restartScreenshot` | 只重拍（导航 / 加载态变化走这条）                                                                                                                                                                    |
| 由隐到显                      | `model.setVisible(true)`，容器仍聚焦则还焦点                                                                                                                                                         |
| 由显到隐                      | 先 `_captureScreenshot()`（**不 await**），再在 `requestAnimationFrame` 里复查 `_shouldShowPage()` 仍为假才 `setVisible(false)`；容器本身已隐藏（`immediate`）时跳过这一帧，因为没有东西需要「桥接」 |
| 遮挡集合变化                  | `_refreshOverlayObscured()` 只在 `Set<BrowserOverlayType>` 内容变化时 `_refresh()`                                                                                                                   |

截图侧：

- `_captureScreenshot()`：`!url || error || !visible` 直接返回（**只在页面可见时拍**）；
  `captureScreenshot({ quality: 80, includeDevTools: true })`；
- `_setBackgroundImage()` → `style.backgroundImage = url('data:image/jpeg;base64,…')`，
  **不是 `<img>`**；占位元素常驻，`display` 只跟「有 url 且无错误」走 —— 所以
  「占位先上屏、原生层后撤」只需要一帧；
- 拍完校验 `this._model === model && sequence === this._screenshotSequence`，否则丢弃
  （对应本仓的 `generationRef`）；随后 `setTimeout(…, 1000)` 接着再拍 ——
  **可见期间 1s 轮询**，缓存帧最多旧 1s；
- `_screenshotSequence++` 发生在换 model、`_detachModel`、`restartScreenshot`；
- 重拍触发点：`onDidNavigate` / `onDidChangeLoadingState`（都走 `_refresh(true)`）、
  `onDidChangeVisibility`（直接 `_captureScreenshot()`）；
- `registerOverlayAnchor(container, …)`：容器被 transform 拖动 / 隐藏时页面不跟着动 →
  `_hiddenAsAnchor`，按不可见处理；
- 特例 `_screenshotToolOnly`：只被截屏工具的 selection overlay 盖住 → **藏页面但不压暗**
  （用户在选区域，别给他加一层灰）；
- `BrowserDimOverlaySettingId` 可关掉非通知类浮层的压暗；通知类**永远**压暗。

### 2.3 `media/browser.css` —— 让位时的视觉

- `.browser-placeholder-screenshot`：`inset: 0` + **`background-size: contain`** +
  `background-repeat: no-repeat` —— 截图只等比缩，不裁不拉（没写 `background-position`，
  即默认左上对齐；比例吻合时看不出差别，比例不吻合而需要居中就得自己补）；
- `.browser-container--dragging` 期间换成 `background-size: cover` + `filter: blur(10px)` +
  `opacity: 0.9`：容器在动、页面不在动，宁可糊也不能露白边；
- `.browser-overlay-paused`：`color-mix(editor-background 15%, transparent)`，
  `opacity: 0 → 1` + `transition: opacity 200ms ease-in`，`pointer-events: none`
  —— **压暗只有 15%**；
- 只有**通知**类浮层才 `show-message`（60% 压暗 + 「Paused due to Notification」卡片）。

### 2.4 `widgets/browserUrlBarWidget.ts` —— 地址栏本身

地址栏编辑面是 **quick pick**（`createQuickPick`，`anchor = 地址容器`、
`anchorPosition = 'overlay'`），即建议列表本身就是被 track 的 `quick-input-widget`，
所以列表一开，页面自然让位：

- 打开时机：Tab 聚焦 / 鼠标首次点击（`click` 里 `_openPicker`）/ 直接输入（`input` 事件）
  —— **不是**聚焦即开；
- 列表首行永远是 `getPrimaryActions(text)` 给的默认动作（Search / Go to），
  provider 建议**永远不自动高亮**（`picker.sortByLabel = false` + 显式 `activeItems`）；
- Enter 直接提交**用户输入**（`_navigateText`），只有显式选中建议才用建议项；
- `_suppressBlurRevert` 抑制提交后那次 blur 的回落；Esc 走 `_renderUrl()` 回 canonical URL。

### 2.5 本仓与 VS Code 的差异（已知项）

| 项         | VS Code                                         | 本仓                                                                                                                                  | 判断                                                                                         |
| ---------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 占位元素   | 常驻 `background-image`，让位只等一帧           | 暂停时才挂 `<img>`，`enterPause` 先等 `PAUSE_SHOT_MS`(120ms) 截图 + decode 再 `visible(false)`                                        | 首次让位最多慢 120ms，换来「绝不铺错帧」。想更快只能把拍照提前到可见期                       |
| 缓存帧保鲜 | 可见期 1s 轮询 + 导航 / 加载 / 可见性变化都重拍 | 帧 key = `label\|URL\|WxH`（导航 / 尺寸 / 标签一变就失效）+ **250ms 保鲜期**：过期的帧不铺，先现拍；`leavePause` 尾部补拍同一节流间隔 | 本仓靠「按需现拍」而不是轮询，静置很久也不会铺旧画面；前提是现拍够快，所以另开了 `fast` 通道 |
| 遮挡判定   | 类名白名单 + 相交中心 hit-test + 阴影 DOM       | 显式标记优先 + 3×3 采样 hit-test                                                                                                      | 本仓更通用（手写浮层也能发现），但每帧采样 9 次                                              |
| 压暗渐变   | 200ms ease-in                                   | 200ms ease-in（让位层常驻 + `opacity` 切换）                                                                                          | 已对齐；节点随 `isPaused` 挂卸的话没法过渡，所以常驻                                         |
| 通知类浮层 | 60% + 文案卡片                                  | 无                                                                                                                                    | 浏览器内没有通知浮层，不需要                                                                 |
| 拖动中占位 | `cover` + `blur(10px)`                          | 无                                                                                                                                    | 拖动时页面是活的，用不到；只有「拖动 + 已让位」同时发生才有意义                              |

## 3. 本仓对齐

### 3.1 判定：`apps/client/src/features/browser/overlay-cover.ts`（新增）

`findCoveringOverlay(surface)` 两条路：

| 顺序 | 规则                                                                                                                                  | 说明                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1    | 显式标记 `data-webview="false"` 且与占位区相交                                                                                        | 快路径；`@cogito/design/lib/webview-cover` 是唯一契约              |
| 2    | **hit-test 兜底**：占位区 3×3 采样点 → `document.elementsFromPoint`，命中链里出现「不是占位区、不在占位区里、也不是占位区祖先」的元素 | 对应 VS Code 的 `getOverlappingOverlays`；手写浮层漏标记也能被发现 |

走到占位区的**祖先**就停（说明这点上占位区已经是画面最上层）；`visibility: hidden` /
`display: none` / `pointer-events: none` 视为穿透。

开发态命中「没打标记」的浮层时 `console.warn('[browser/rect] 浮层没打 data-webview="false"…')`
（同一元素只提示一次），把「以后再加浮层」的坑显性化。

### 3.2 让位状态机：`apps/client/src/features/browser/rect.ts`

- 判定换成 `findCoveringOverlay`；
- `MutationObserver` 的 `attributeFilter` 增补 `style` / `class`：浮层挪位置只改这两个属性
  （VS Code 的观察器同款），`tick` 用 rAF 合并；
- rect 上报加 `0.5px` 去重，避免 hover 级重排把 IPC 打满；
- 缓存帧**保鲜**：页面重新露出来后（`leavePause` 尾部）补拍一帧，间隔 ≥`FRAME_TTL_MS`；
  以前只在第一次暂停时拍，导航后再开菜单会看到**上一页的旧画面**；
- 缓存帧**实时性**（用户报过「截图不够实时」）：陈的帧不许直接铺 ——
  1. 帧 key = `label|URL|宽x高`（尺寸取整）：拖 splitter / 换设备档位 / 切标签页 / 导航
     任何一个变了，旧帧直接作废；`frameScope`（URL）由调用方传入，写在
     `useIsomorphicLayoutEffect` 里，对应 VS Code 的 `onDidNavigate → _refresh(true)`；
  2. 再过一道**保鲜期** `FRAME_TTL_MS = 250ms`：只有这个窗口内的帧才「零延迟直接铺」
     （覆盖菜单连续开关），超过就现拍一帧再铺 —— 刚滚完页面就开菜单也不会铺上滚动前的画面。
     VS Code 用 1s 是因为它只有轮询；我们既然按需拍，就没必要那么松；
  3. 现拍超时 / 失败才退回旧帧当兜底（宁可略旧也不露 `bg-muted` 底）。
     晚到的截图不会白拍：`captureFrame` 落地时就写了缓存，下次直接命中；
     开发态走这条兑底会打一条 `console.warn` —— 看到它就是「又铺了上次截图」；
- 占位图用 `object-contain`（不拉不裁），与 VS Code 的 `background-size: contain` 同一语义；
- 占位帧走**快速截图通道**（`browser:agent-screenshot` 的 `fast`）—— 以前复用完整截图链路，
  它是给「给模型看 / 给用户存图」用的，代价对让位来说太高：
  `CapturePreview` 先出 PNG → 解码查是不是空白帧（`preview_has_content`）→ 不合格还要重试 5 次 →
  再解 PNG 转 JPEG → base64。一路下来常态超过 `PAUSE_SHOT_MS`，于是每次让位都超时、
  每次都只能用「上一次的截图」。快速通道：控件直接交 JPEG，单帧、不校空白、不重试
  （页面此刻本来就可见，拿到的就是当前画面），真失败才退回完整链路。
- 让位层**常驻**、靠 `opacity` 切换（`transition-opacity duration-200 ease-in`）：
  节点跟 `isPaused` 一起挂卸的话，淡入没有起始态可用。它 `pointer-events-none`
  且在占位区内部，hit-test 会跳过（`surface.contains(element)`），不影响遮挡判定；
- 进入 / 离开的次序保持不变（占位先 paint → 再 hide；先 show → 再拆占位）。

### 3.4 性能：这条链路贵在哪里

遮挡判定跟着 `MutationObserver` 跑，流式输出 / 动画一多就是每帧一次，所以按「便宜 → 贵」分层：

| 层                                                | 成本                       | 频率                                         |
| ------------------------------------------------- | -------------------------- | -------------------------------------------- |
| 上一次 hit-test 命中的浮层仍相连且相交 → 直接沿用 | ~0                         | 每 tick                                      |
| 显式标记 `querySelectorAll`                       | 全文档属性选择，~0.1–0.5ms | 每 tick                                      |
| 9 点 `elementsFromPoint` 兜底                     | 2–9ms（大 DOM）            | **`OVERLAY_PROBE_MS = 100` 节流**，≤10 次/秒 |

代价：未打标记的手写浮层最晚 100ms 让位（打标记的仍零延迟）。开发态若一次兜底超过 4ms
会打告警，方便确认是不是 DOM 规模问题。

截图侧关键路径与安全约束：

- 暂停帧**不做过阈值缩图**（`finish_with(..., shrink: false)`）—— 解码 + 缩放 + 重编码是高 DPI 下
  百毫秒级的纯 CPU，而占位图只要铺得进面板；
- `settlePauseFrame` 把「等两帧 rAF」和「解码」**并行**，别让 10–30ms 的解码串进菜单延迟；
- **只在页面确定可见时拍**：对 hidden 控件调 `CapturePreview` 可能永远不回调，而它挂在主线程上，
  表现就是「整个应用不刷、拖不动」；
- **全局单飞**（`captureInFlight`）：任何时刻只允许一张截图在飞，并发调用共享同一次，
  避免 `with_webview` / `CapturePreview` 堆在主线程；单飞也就没有「晚到的旧图盖新图」，
  不再需要额外序号；
- **拿不到帧就不藏页面**（fail-open）+ `PAUSE_RETRY_MS = 1000` 退避：宁可浮层被页面盖住，
  也别留下一块永远不动的灰底。

### 3.5 生命周期同步：两段式 + 记忆化（`lifecycle.rs`）

`sync()` 在拖 splitter 时是每帧都会跑的（前端每帧上报 rect）。两条硬约束：

1. **锁内只算，不碰 webview**。`set_bounds` / `show` / `hide` 会阻塞等主线程执行，
   拿着 `applied` 这把锁去等主线程是死锁配方（主线程也可能走进 `sync`）。
   现在是「锁内算出要动哪些 tab + 写记忆 → 出锁再下发」；
2. **值没变就不动**。每个 tab 记住上一次真正下发的 `(x, y, width, height, visible)`，
   相等就跳过。以前每个 tab 每帧都重下 `set_bounds` + `show`（自动化模式下后台 tab 还要
   重新 park 一次），主线程队列一满，整个窗口就拖不动、不重绘。

配套约定：

- **绕过 `sync` 直接改显隐的地方必须 `forget_applied(label)`**（`reveal_for_capture` /
  `hide_after_capture` / 新建视图 / 关闭标签），否则记忆会和真实状态脱节，
  表现为「页面该出来的时候不出来」；
- 下发**失败就作废记忆**，下次 `sync` 重试；
- 孤儿回收**只在前端 hydrate（`browser:snapshot`）时跑**，而且**退回 pending 而不是删除**：
  标着「已加载」但 `get_webview` 取不到的标签，重新等物化。之前「取不到就删」会在某一帧
  把活着的标签删掉，前端随后所有命令都报「没有这个 tab」，整块面板就废了；
- 未物化（`loaded: false`）的标签本来就没 webview，同步时**静默跳过**，不打日志
  （每帧一条 warn 会拖慢整条链）。

### 3.3 视觉：`aside-browser.tsx`

- 让位压暗 `bg-background/55` → `bg-background/15`，对齐 VS Code 的 15%；
- 建议列表 `<ul>` 补 `{...webviewCoverProps()}`（显式标记，快路径）；
- 顺带把「地址栏建议列表」这条回归写进注释，避免以后又被当成纯样式删掉。

## 4. 约定（新写浮层时）

1. 用 design 包的 `DropdownMenu / Popover / Dialog / Select / Combobox` —— 自带标记；
2. 手写浮层（自定义 `<ul>` / 绝对定位面板 / 悬浮卡片）**必须**加
   `{...webviewCoverProps()}`（`@cogito/design/lib/webview-cover`）；
3. 纯装饰、不需要交互的图层用 `pointer-events-none`，会被判成穿透（不会白让位）；
4. **指针捕获层 / 拖拽遮罩必须标 `data-webview="true"`**（`webviewChromeProps()`）：
   它盖住整屏但不是浮层，标了之后遮挡判定直接跳过。漏标就会踩「拖 splitter → 页面被判
   被盖住 → 试着让位 → 截图失败 → 1s 重试」这条链，表现是拖不动、页面闪烁；
5. 只有「视觉上真的压着页面」才需要让位；单纯加 `z-index` 在原生层面前无效。

## 5. 验证

| 项                                                         | 结果                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------- |
| `npx vitest run src/features/browser src/views/agent/chat` | `16 files / 145 tests passed`（新增 `overlay-cover.test.ts` 12 例） |
| `npx tsc --build --force`                                  | 无输出（通过）                                                      |
| `npx eslint <4 个改动文件>`                                | 无输出（通过）                                                      |

新增用例锁的行为：标记相交 → 遮挡；标记但不相交 / 穿透 → 不算；**未标记的手写浮层
hit-test 能认出**；命中链是占位区自身或其子节点 / 祖先 → 不算；尺寸为 0 不做采样；
`hasCoverMarker` 认祖先标记；采样点 3×3 与窄尺寸退化。

人工验收（要新二进制）：

1. 打开一个标签页 → 点地址栏 → **历史记录列表要能看见**（且页面变成 15% 压暗的静止帧）；
2. 选一行 → 页面恢复，列表消失；
3. 导航到新页面后再点地址栏 → 静止帧应该是**当前页**，不是上一页；
4. 打开设备下拉菜单 → 页面同样让位，菜单可点；
5. 关掉列表 / 失焦 → 页面重新动起来（不再停留在静止帧）。

## 6. 已对齐（原待办，已落地）

1. ✅ **导航即失效缓存帧**：帧 key 加一维 URL（`useBrowserRect(active, label, url)`），
   对应 VS Code 的 `onDidNavigate → _refresh(true)`。
2. ✅ **压暗淡入**：让位层常驻 + `transition-opacity duration-200 ease-in`，
   对齐 VS Code 的 `transition: opacity 200ms ease-in`。
