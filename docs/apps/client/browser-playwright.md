# browse：Playwright 驱动的浏览器面板

面板本体（tabs / 地址栏 / 设备模拟 / 网络面板）没变，变的是**自动化执行者**：
从「Rust 宿主进程内直接调 WebView2 的 `CallDevToolsProtocolMethod`」改成
「让 Playwright 通过真实 CDP 端点驱动」。原因和约束都记在这里，改代码前先读。

## 为什么必须换

旧实现的问题集中在三处，且都不是「补几个 CDP 方法」能解决的：

| 症状 | 根因 |
| --- | --- |
| 操作不了页面里的 iframe | 所有 `Runtime.evaluate` 都是主 frame，没有 `contextId` / 没接 OOPIF 子目标 |
| 网络面板要手动刷新、拦截规则只能覆盖请求阶段 | 宿主侧只订阅了固定几个事件名，能力受限于「手写哪个方法」 |
| 等待/点击/读取逻辑越来越像一个小浏览器引擎 | 滚动、可见性、稳定性检查都要自己写，且要跟真实浏览器的行为对齐 |

VS Code 的做法是 `BrowserView`（宿主内 CDP + 自己的自动化层），它能跑是因为微软自己维护
WebView2；我们要对齐的是 Playwright 的行为语义（actionability、frame 穿透、网络拦截），
自己重写一遍不划算。

## 三条硬约束（不要试图绕过）

### 1. 宿主侧做不了「透明 CDP 代理」

WebView2 的事件订阅是 `ICoreWebView2::GetDevToolsProtocolEventReceiver(eventName)` ——
**按事件名逐个登记**，没有通配事件流、也没有「把收到的所有协议消息转出去」的接口。
因此不可能在 Rust 里架一个「前端收 Playwright 的 WebSocket，转成 `CallDevToolsProtocolMethod`」
的代理：Playwright 需要的 `Target.attachedToTarget`、`Page.frameNavigated` 等等根本拿不到。

结论：必须让 Chromium 自己监听调试端口，即 `--remote-debugging-port`。

### 2. 换了浏览器参数就必须换 profile 目录

WebView2 对同一个 user data folder 只允许**一套** environment 选项；Tauri 也按
`data_directory` 缓存 environment。所以：

- 启用（默认）：browse 的每个 tab 传**完全相同**的一份配置（`endpoint::data_directory`
  + `endpoint::arguments`），tab 之间仍然共享 cookie / localStorage
  （按 origin 共享，sessionStorage 每 tab 独立），但与主窗口 webview 不再同 profile。
- 显式关闭（`COGITO_BROWSE_CDP_PORT=off`）：不传这两个参数，所有 webview 共用默认 profile。

**反例**：给不同 tab 传不同参数（比如只给某个 tab 开设备模拟的 flag）→ 第二个 tab
创建失败。

### 3. 自动化期间页面必须「可见」

`SetIsVisible(false)` 之后页面进入 hidden：rAF 停摆、由 rAF 驱动的过渡不再推进，
Playwright 的 actionability 检查（连续两帧尺寸/位置稳定）会一路等到超时。

所以启用端点后，让位改用 `lifecycle::park_offscreen`（挪到窗口外 `-40000,-40000`，
保持 `SetIsVisible(true)`），并额外关掉 Windows 的原生遮挡检测：

```
--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion
--disable-backgrounding-occluded-windows --disable-background-timer-throttling --disable-renderer-backgrounding
```

注意 `--disable-features` 里的前三项是 **wry 的默认值**，一旦自定义 args 就不再自动注入，
必须显式补回（否则 mini 右键菜单 / SmartScreen 拦截会回来）。

## 开关与用法

端点**默认开启**（页面自动化是内嵌浏览器的常规能力，不该要用户先配环境变量）：

| 场景 | 端口 |
| --- | --- |
| 正式包 | 19999（`endpoint::DEFAULT_PORT`） |
| dev / `COGITO_ISOLATED` | 19998（`ISOLATED_PORT`，避免和已装的正式包抢端口） |

不用手工配：宿主启动 agentd 时会把同一个值写进 `COGITO_BROWSE_CDP_PORT` 环境变量，
两边不会错位。需要关掉时（排查、或不想多一个浏览器进程）：

```powershell
$env:COGITO_BROWSE_CDP_PORT = 'off'; pnpm dev:client:isolated
```

`off` / `0` / `false` / `disabled` 都算关闭；关闭后回到「共用主 profile + `hide()` 让位」
的行为，页面读写/操作会报「端点未启用」而不可用。自定义端口写数字即可，但必须 `>= 1024`
（`--remote-debugging-port=0` 在 WebView2 上会抛 `ERR_HTTP2_PROTOCOL_ERROR`）。

## 分工：谁执行什么

| 能力 | 执行方 | 为什么 |
| --- | --- | --- |
| 建/关标签页、地址栏、历史 | 宿主（Rust `lifecycle`） | 只有宿主能 `add_child` |
| `read` / `act` / `wait` | `browser-worker`（Playwright SEA 侧车） | 只有 Playwright 能穿透 iframe + actionability；agentd 只转发 |
| 截图 | 宿主（`capture::screenshot`） | `CapturePreview` 更快，页面不可见时也能拍 |
| 网络面板 / 拦截 / 设备模拟 | 宿主（`network` / `intercept` / `emulate`） | 直接服务 UI，且靠 CDP 域就够 |

调用链：`goose → cogito-mcp → /internal/tools/call → app_tools::forward_to_page_host
→ agentd POST /browser/call → browser-worker（JSON 行 RPC）→ Playwright`。回包仍是 `{ok, value|error}`，
所以 `cogito-mcp` 侧完全看不到这层转发。

## label ↔ page 的对齐

`/json/list` 只给 `{id, url, title}`。同一个站点开两个 tab 时 URL 一模一样，按 URL 匹配
会操作到**用户没在看的那一页**。所以建 tab 时宿主会往页面里注入标记
（`browser/targets.rs`，两条路都给：
`Page.addScriptToEvaluateOnNewDocument` + 立即 `Runtime.evaluate`）：

```js
window.__cogitoLabel = 'browser-<uuid>'
```

browser-worker 的 `session.ts` 扫页时读这个值，精确命中；读不到才会退回「第一个 page」。
注入失败不影响面板，只影响自动化选页（错误信息里会列出当前可见的 label）。

## 标签持久化与惰性恢复

关掉应用后标签不该丢，但「上次留了 20 个标签」也不能在启动时开出 20 个 WebView2
进程。做法对齐 VS Code 的「恢复 EditorInput ≠ 创建 WebContents」：

- **落盘**：Rust 写 `<appLocalData>/browser/tabs.json`（`browser/persist.rs`）。只存
  `label / url / title / device`，最多 20 个；`about:blank` 不存（对齐 VS Code 里
  「空标签是 preview，不持久化」）。写盘 500ms 合并 + `.tmp` 后 rename。
- **恢复**：启动时 `persist::restore` 读回状态，标签是 `loaded = false`
  （只有元数据）。`browser:snapshot` 照常把它们带给前端。
- **物化**（真正建 webview）只在四个时机：
  1. 面板**第一次**上报 rect（`browser:layout` 且 `has_been_laid_out` 从 false 变 true）
     且存在活动标签；
  2. 用户切到该标签（`browser:activate`）；
  3. agent 按 label 寻址（`bridge::app_tools` 的 `resolve_label` → `ensure_loaded`）；
  4. 对该标签下发导航。
  面板没打开就不会有 rect，也就不会建任何 webview。
- 已加载的标签被外部销毁（崩溃/被关）仍会被 `prune_missing_webviews` 清掉；
  `loaded=false` 的不算孤儿。

`cogito_browser_tabs` 是给模型的只读入口（label / url / title / loaded / device），
换会话或重启后模型靠它把 label 找回来。

## Phase 0 门禁：先证明端点可用

```powershell
pnpm --filter @cogito/agentd browse:probe -- --port 19999 --stress
```

脚本（`apps/agentd/scripts/browse-cdp-probe.ts`）不引入任何依赖，用 Node 内置 WebSocket
说 CDP，逐 tab 检查：

- `/json/version` 有 ws 地址 → tab 出现在 `/json/list` → `Browser.getVersion`；
- 帧树 + **逐帧执行上下文（含跨域 OOPIF）** + 逐帧求值；
- **`window.__cogitoLabel` 已注入**；
- **rAF 仍在跑**（两帧内能回调 = 页面没被判 hidden，`park_offscreen` 这条路成立）；
- **截图非空白**（base64 体积下限）；
- `--stress`：反复 attach/detach 20 次后连接仍可用（对齐 #5588）。

失败时按顺序排查：

1. `enabled=false`：端点被 `off` 关掉了，或端口非法。
2. 「连接失败」：端口被别的进程占了，换一个。
3. 有 ws 地址但 `pages` 为空：应用里还没打开任何 tab（`/json/list` 只列已创建的 page）。
4. label 一项 FAIL：tab 是注入逻辑上线之前开的，重开一个即可。

## 打包：playwright-core 进 SEA，两份数据在**构建期**内联

`playwright-core` 只进 `apps/browser-worker`（SEA 侧车：`dist/worker.cjs` → `dist/worker.blob`），
agentd 自身 bundle 不再包含 Playwright。worker 是单文件 SEA，里面没有 `node_modules`，
而 `playwright-core` 有两处在**运行期**从包目录读自身数据：

```js
const packageRoot = path.join(__dirname, '..')
require(path.join(packageRoot, 'package.json'))     // 只要 version
require(path.join(packageRoot, 'browsers.json'))    // 下载浏览器的注册表
```

打包后 `__dirname` 是 exe 目录，`packageRoot` 落到安装目录之外。**实测的关键坑**：这两处是
**动态绝对路径**的 `require`，rolldown 打 CJS 时把它编成自家的 `__require`，运行到
「注入脚本 / Registry」链路时直接抛 `No such built-in module: <那个绝对路径>`（这**不是**
Node 原生错误 —— 原生报的是 `Cannot find module`）。早期用 `Module._load` 钩子改写的方案
在这里**拦不到**，因为请求根本没走 Node 的 `require`。

所以在**构建期**解决：`apps/browser-worker/vite.config.ts` 里一个 `transform` 插件，只对
`playwright-core` 的模块，把上面两处 `require(<p>.join(packageRoot, "*.json"))` 换成内联
对象字面量（`<p>` 用 `[\w$.]+` 覆盖 `path` / `node_path` / `import_path8.default` 等重命名），
运行期不再碰磁盘。换 Vite 后插件原样保留（SSR transform 阶段同样生效，实测产物里两处
require 已被内联）。

约束：

- 内联数据单一源在 `apps/browser-worker/src/playwright-data.ts`；升级 playwright 后改这里，
  `playwright-shim.test.ts` 会因版本号不一致而红；
- 只内联**包根**那两处；`browser.referenceDir` / `linkTarget` 这类「每个浏览器 / 别家包」的
  `package.json` / `browsers.json` **不碰**（install/launch 才走，我们永不触发，换成
  playwright 包数据是错误的）；
- `browsers.json` 只需「结构成立」，我们永不下载浏览器（接的是现成的 WebView2）；
- `playwright-shim.ts` 保留 `Module._load` 兜底（万一某版 rolldown 又还原成 Node `require`）。

worker 由 agentd 经 stdin/stdout JSON 行协议按需拉起（SEA 同目录 `browser-worker` 侧车；
dev 可用 `COGITO_BROWSER_WORKER` 指定路径或先构建 `apps/browser-worker/dist/worker.cjs`）。

另有一条硬结论：**不要对 `connectOverCDP` 返回的 Browser 调 `close()`** —— 语义是
「关闭浏览器并确保进程终止」，会把 WebView2 一起带走。断开连接只能靠丢弃引用。

## 工具使用上的已知坑（模型侧）

这些不是实现缺陷，但踩上会表现为「工具好像坏了」：

- **frame 序号会变**：`page.frames()` 的顺序在标签页关闭 / 重新物化后会变，
  上一次 outline 里的 `frame:3` 下一次可能是 `frame:2`。每次操作前重新取一份 outline，
  不要缓存序号。传了不存在的序号会在回执里报 `ok:false`（read / act / wait 一致），
  显式指定 frame 但脚本执行失败也会报错，不再静默返回空串。
- **拦截 pattern 是 URL 子串**，不是 glob / 正则。`**/Nursing/HuLibd/list**` 会命中 0 次，
  请求照常 200，看起来像「拦截没生效」。现在含 `*` 的 pattern 会直接报错；
  `matched` 恒为 0 时回执里也会带 `hint`。
- **`networkIdle` 只适合会安静下来的页面**：老后台常有 CDP 长连接（`CLodopfuncs.js`）
  或在线状态轮询，`networkidle` 要求连续 500ms 无在飞请求，永远不会满足。
  `act` 的 `waitAfter:"idle"` 只等 2.5s 并回 `idleReached:false` + `idleHint`；
  要等具体结果，用 `wait` 的 `selector` / `visible` 或直接等接口响应。
- **截图回执里带 `path`**：MCP 侧同时发 image content 与一句文本，文本里含落盘路径。
  下游客户端不渲染图片时，模型可以用文件读取直接看这张图。
- **dpr ≠ 1 不代表模拟没退**：`devicePixelRatio` 跟随系统显示缩放（Windows 300% → 3）。
  判断模拟是否退出看 `innerWidth` / `userAgent` / `pointerCoarse`，`off` 回执也会带说明。

## 已知风险（WebView2 侧）

这些都记在 WebView2Feedback，改造要绕开它们，不要当成我们的 bug：

- **#5588** 关闭一个窗口的 webview 可能让另一个的调试目标分离（含 Playwright 复现，仍 OPEN）
  → 关闭 tab 后不要复用旧的 page handle，重新 `contexts()[0].pages()` 对齐。
- **#4438** `--remote-debugging-port=0` 报 `ERR_HTTP2_PROTOCOL_ERROR` → 端口不允许 0。
- **#3449** 多实例抢同一端口抛 `COMException` → 单进程单端口，dev 与正式包用不同端口/profile。
- Playwright 官方对 `connectOverCDP` 的说明是「非 Playwright 启动的浏览器保真度较低」：
  `page.route` 之外的部分（比如某些网络事件时序）与自带 Chromium 有差异，
  这也是网络/拦截能力要继续在真实页面上回归的原因。

## 与旧路径的差异（已完成）

- `cogito_browser_*` 8 个 MCP 工具的名字不变，`read` / `act` / `wait` 多了可选 `frame`；
  其余参数语义不变。
- **已删** `browser/agent.rs`（主 frame-only 的那套 `Runtime.evaluate` + 手写点击派发），
  它是「操作不了 iframe」的根因。诊断探针保留成 `browser/probe.rs`。
- `browser/cdp.rs` 保留：页面标记注入、设备模拟、截图、网络、拦截仍在用它。
- 截图仍用 WebView2 的 `CapturePreview`（更快、不依赖页面可见）。
- 宿主 IPC（`browser:agent-read` / `browser:agent-act`，前端「自检」用）也走同一条转发，
  不再有第二套实现 —— 否则会出现「自检说能读、工具读不到」这种最难查的偏差。
