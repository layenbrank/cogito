//! 子 webview 的生命周期：创建、切换、布局、显隐。
//!
//! 层级是这一层的核心约束：原生子 webview 永远盖在主 webview（HTML）之上，
//! 没有任何办法让 HTML 画到它上面。所以策略只有「让位」—— 需要显示浮层时
//! `hide()`，浮层关掉再 `show()`。VS Code 的 `BrowserView` 也是这么做的。

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::webview::WebviewBuilder;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Rect, Size, WebviewUrl,
};

use serde_json::json;

use super::state::{BrowserState, BrowserTab, LayoutSnapshot, NavEvent};

/// 主窗口 label（见 `tauri.conf.json`）
const MAIN_WINDOW: &str = "main";

/// 读 `document.title` 写入状态并广播 tabs-changed（失败静默，UI 回退 host）
async fn refresh_tab_title(app: &AppHandle, label: &str) {
    let evaluated = super::cdp::call(
        app,
        label,
        "Runtime.evaluate",
        json!({ "expression": "document.title || ''", "returnByValue": true }),
    )
    .await;
    let title = match evaluated {
        Ok(value) => value
            .pointer("/result/value")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        Err(error) => {
            log::debug!("browser: 读 title 失败（{label}）: {error}");
            return;
        }
    };
    let Some(state) = app.try_state::<BrowserState>() else {
        return;
    };
    state.set_title(label, title);
    emit_tabs_changed(app, &state);
    // 标题是恢复后最有用的一列（没有它只能显示 host），所以这里也落一次盘
    super::persist::schedule_save(app);
}

/// 每个 tab 的「页面加载代次」：`on_page_load` 每触发一次 +1。
///
/// 用来判断一次下发出去的导航**到底有没有被接住** —— 见 `navigate` 里的看门狗。
fn load_generations() -> &'static Mutex<HashMap<String, u64>> {
    static MAP: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn bump_load_generation(label: &str) {
    let mut map = load_generations()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = map.entry(label.to_string()).or_insert(0);
    *entry += 1;
}

fn read_load_generation(label: &str) -> u64 {
    load_generations()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(label)
        .copied()
        .unwrap_or(0)
}

fn forget_load_generation(label: &str) {
    load_generations()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(label);
}

/// 两个地址是不是同一页（只抹尾部斜杠；`#fragment` 保留 —— 只改 hash 必须算导航）
fn same_page(left: &str, right: &str) -> bool {
    let normalize = |value: &str| value.trim().trim_end_matches('/').to_string();
    !left.trim().is_empty() && normalize(left) == normalize(right)
}

/// 上一次「是否真有 webview 处于可见态」，只用来在切换时打一条日志
static LAST_VISIBLE: AtomicBool = AtomicBool::new(false);

/// 串行化 `add_child`：WebView2 并发创建子 webview 会概率失败（表现为 tab 有了但视图没建起来）
fn open_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn emit_tabs_changed(app: &AppHandle, state: &BrowserState) {
    let snapshot = state.snapshot();
    if let Err(error) = app.emit_to(MAIN_WINDOW, "browser://tabs-changed", &snapshot) {
        log::warn!("browser: 广播 tabs-changed 失败: {error}");
    }
}

/// 让前端重新对齐 tab 状态。
///
/// agent 改了「由 Rust 主导」的字段（当前是设备模拟）后必须广播一次：
/// 前端靠 `tab.device` 才能把工具栏和滚动缩放对齐，否则 UI 会停在旧设备上。
pub fn broadcast(app: &AppHandle, state: &BrowserState) {
    emit_tabs_changed(app, state);
}

/// 前端 hydrate（`browser:snapshot`）时对一次账：标着「已加载」但 Tauri 里其实
/// 没有 webview 的标签，**退回 pending**（不删除），下一次布局 / 切过去会重新物化。
///
/// 以前这里是「删掉标签」，而且挂在 `sync()` 里 —— 拖 splitter 时每帧都会
/// `get_webview` 一遍，只要某个瞬间取不到（视图刚建好 / 正在重建），活着的标签
/// 就被当场删掉，前端随后所有命令都报「没有这个 tab」，整块面板就废了。
pub fn reconcile(app: &AppHandle, state: &BrowserState) {
    let lost = state.demote_missing(|label| app.get_webview(label).is_some());
    if lost.is_empty() {
        return;
    }
    for label in &lost {
        log::warn!("browser: 标签的 webview 已不在，退回待物化：{label}");
        forget_applied(label);
        // 旁路订阅跟着旧视图一起没了：清掉，重新物化时再挂
        super::picker::forget(label);
        super::network::forget(label);
        super::console::forget(label);
        super::history_sync::forget(label);
        super::toolbar_sync::forget(label);
        super::intercept::forget(label);
        super::emulate::forget(label);
    }
    emit_tabs_changed(app, state);
}

fn to_rect(snapshot: &LayoutSnapshot) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(snapshot.layout.x, snapshot.layout.y)),
        size: Size::Logical(LogicalSize::new(
            snapshot.layout.width.max(1.0),
            snapshot.layout.height.max(1.0),
        )),
    }
}

/// 自动化模式的「让位」矩形：移出窗口可视区，但保持 `SetIsVisible(true)`。
///
/// hidden 页面在 WebView2 里会被判定为不可见：rAF 停摆、由 rAF 驱动的过渡不再推进，
/// 外部客户端的 actionability 检查（连续两帧尺寸稳定）会一路等到超时。挪到窗口外的
/// 负坐标既不盖住 UI，又保住了「页面仍在渲染」这个前提。
const PARK_OFFSET: f64 = -40_000.0;

fn to_park_rect(snapshot: &LayoutSnapshot) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(PARK_OFFSET, PARK_OFFSET)),
        size: Size::Logical(LogicalSize::new(
            snapshot.layout.width.max(1.0),
            snapshot.layout.height.max(1.0),
        )),
    }
}

/// 按快照把每个 tab 的 bounds / 可见性刷一遍。
///
/// 只有「活动 tab + 前端希望可见 + 已经拿到过真实 rect」才 show 到内容区；其余在
/// 默认模式下 hide，在自动化模式下挪出窗口（park）但保持可见。
///
/// 两段式：锁内只算「这一轮要动哪些 tab」，出锁才碰 webview。
/// `set_bounds` / `show` / `hide` 都是投递到主线程（发后即返、不阻塞），
/// 但出锁再碰它们让 `applied` 的临界区最短，也避免主线程反过来走进 `sync` 时
/// 与这里争锁。
fn sync(app: &AppHandle, state: &BrowserState) {
    let snapshot = state.snapshot();
    // 自动化模式不能 hide：hidden 页面的 rAF 停摆，外部客户端会一直等到超时
    let automate = super::endpoint::enabled();
    let mut any_visible = false;
    let mut plan: Vec<(String, FrameState)> = Vec::new();

    {
        let mut applied = applied().lock().unwrap_or_else(|error| error.into_inner());
        for tab in &snapshot.tabs {
            // 恢复出来但还没物化的标签本来就没有 webview —— 不是异常
            if app.get_webview(&tab.label).is_none() {
                continue;
            }
            let visible = snapshot.active.as_deref() == Some(tab.label.as_str())
                && snapshot.layout.wants_visible
                && snapshot.layout.has_been_laid_out;
            any_visible |= visible;
            let target = FrameState::for_tab(&snapshot, visible, automate);
            // 几何 / 可见性没变就不动：拖 splitter 时每帧都会 sync，
            // 无条件重下 `set_bounds` + `show` 足以把主线程排满
            if applied.get(&tab.label).copied() == Some(target) {
                continue;
            }
            applied.insert(tab.label.clone(), target);
            plan.push((tab.label.clone(), target));
        }
        // 关掉的标签不留记忆（label 是 UUID，不清会一直涨）
        applied.retain(|label, _| snapshot.tabs.iter().any(|tab| &tab.label == label));
    }

    for (label, target) in plan {
        let Some(webview) = app.get_webview(&label) else {
            forget_applied(&label);
            continue;
        };
        let outcome = if target.parked {
            webview
                .set_bounds(to_park_rect(&snapshot))
                .and_then(|()| webview.show())
        } else if target.visible {
            webview
                .set_bounds(to_rect(&snapshot))
                .and_then(|()| webview.show())
        } else {
            webview.hide()
        };
        if let Err(error) = outcome {
            // 这一轮没成功就别记住，下次 sync 还要再试；否则视图会永久卡在错的状态
            forget_applied(&label);
            log::warn!("browser: 同步视图失败（{label}）: {error}");
        }
    }

    // 只在状态翻转时打一条：拖动 splitter 会高频 sync，全打会洗掉前面的日志
    if LAST_VISIBLE.swap(any_visible, Ordering::Relaxed) != any_visible {
        log::info!(
            "browser: 可见性 → {any_visible}（rect {},{} {}x{} / active={:?} / laid_out={}）",
            snapshot.layout.x,
            snapshot.layout.y,
            snapshot.layout.width,
            snapshot.layout.height,
            snapshot.active,
            snapshot.layout.has_been_laid_out
        );
    }
}

/// 上一次真正下发到 webview 的几何 + 可见性。
#[derive(Debug, Clone, Copy, PartialEq)]
struct FrameState {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    /// 视图要显示（内容区矩形）
    visible: bool,
    /// 不显示但不 hide，而是挪到窗口外（自动化模式）
    parked: bool,
}

impl FrameState {
    fn for_tab(snapshot: &LayoutSnapshot, visible: bool, automate: bool) -> Self {
        let (x, y) = if visible {
            (snapshot.layout.x, snapshot.layout.y)
        } else if automate {
            (PARK_OFFSET, PARK_OFFSET)
        } else {
            (0.0, 0.0)
        };
        let shown = visible || automate;
        Self {
            x,
            y,
            width: if shown {
                snapshot.layout.width.max(1.0)
            } else {
                0.0
            },
            height: if shown {
                snapshot.layout.height.max(1.0)
            } else {
                0.0
            },
            visible: shown,
            parked: !visible && automate,
        }
    }
}

fn applied() -> &'static Mutex<HashMap<String, FrameState>> {
    static APPLIED: OnceLock<Mutex<HashMap<String, FrameState>>> = OnceLock::new();
    APPLIED.get_or_init(Mutex::default)
}

fn forget_applied(label: &str) {
    if let Ok(mut guard) = applied().lock() {
        guard.remove(label);
    }
}


/// 新建 tab 并导航过去。`force_new=false` 时同 host+port 复用已有 tab。
pub fn open(
    app: &AppHandle,
    state: &BrowserState,
    url: &str,
    force_new: bool,
) -> Result<BrowserTab, String> {
    log::info!("browser: 请求打开 {url}（force_new={force_new}）");
    open_inner(app, state, url, force_new)
        .inspect_err(|error| log::warn!("browser: 打开失败: {error}"))
}

fn same_host_port(left: &str, right: &str) -> bool {
    let parse = |value: &str| {
        value.parse::<tauri::Url>().ok().map(|parsed| {
            (
                parsed.host_str().unwrap_or("").to_string(),
                parsed.port_or_known_default(),
            )
        })
    };
    match (parse(left), parse(right)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

fn open_inner(
    app: &AppHandle,
    state: &BrowserState,
    url: &str,
    force_new: bool,
) -> Result<BrowserTab, String> {
    let parsed = url
        .parse::<tauri::Url>()
        .map_err(|error| format!("URL 不合法：{error}"))?;

    // 串行创建：并发 add_child 在 WebView2 上不稳定。
    //
    // 锁只包住真正建 webview 的那一步（`create_webview` 内部获取）：这里如果在外面
    // 提前持有，下面 `activate`/`navigate` 触发 `materialize` 时会二次加锁死锁。
    let snapshot = state.snapshot();
    if !force_new {
        if let Some(existing) = snapshot
            .tabs
            .iter()
            .find(|tab| same_host_port(&tab.url, &parsed.to_string()))
        {
            let label = existing.label.clone();
            log::info!("browser: 复用同 host tab {label} → {url}");
            navigate(app, state, &label, url)?;
            activate(app, state, &label)?;
            return state
                .tab(&label)
                .ok_or_else(|| format!("复用 tab 后丢失：{label}"));
        }
    }
    let width = snapshot.layout.width.max(1.0);
    let height = snapshot.layout.height.max(1.0);
    let position = (snapshot.layout.x, snapshot.layout.y);

    // 尺寸完全由前端上报的 rect 决定，不跟随父窗口自动缩放
    //
    // Playwright 模式下所有 tab 传**同一份** `data_directory` /
    // `additional_browser_args`：参数相同才会落在同一个 WebView2 environment 上，
    // tab 之间依旧共享 cookie / localStorage。未启用该模式时为 `None`，走 Tauri
    // 默认 environment（与主窗口 webview 同一个 profile）。
    let cdp_endpoint = super::endpoint::resolve(app);
    let mut last_error = String::from("创建浏览器视图失败");
    // UUID 几乎不撞名；仍允许一次换新 label 重试，覆盖极端残留
    for attempt in 0..2 {
        let label = state.next_label();
        let created = create_webview(
            app,
            &label,
            &parsed,
            LogicalPosition::new(position.0, position.1),
            LogicalSize::new(width, height),
            cdp_endpoint.as_ref(),
        );
        if let Err(error) = created {
            last_error = error;
            log::warn!(
                "browser: 创建 webview 失败（attempt {}, label={label}）",
                attempt + 1
            );
            continue;
        }

        let tab = BrowserTab {
            label: label.clone(),
            url: parsed.to_string(),
            title: String::new(),
            device: None,
            loaded: true,
        };
        log::info!(
            "browser: 新建 {label} → {url}（rect {}x{} @ {},{} / laid_out={}）",
            snapshot.layout.width,
            snapshot.layout.height,
            snapshot.layout.x,
            snapshot.layout.y,
            snapshot.layout.has_been_laid_out
        );
        state.insert(tab.clone());
        state.activate(&label);
        sync(app, state);
        install_sidecars(app, &label);
        emit_tabs_changed(app, state);
        super::persist::schedule_save(app);
        return Ok(tab);
    }

    Err(last_error)
}

/// 建一个子 webview 并把「加载 / 标题 / 设备重放」的钩子挂上。
///
/// 只负责**原生视图**这一层：不碰 `BrowserState`，方便被 `open_inner`（新开）与
/// `materialize`（恢复后按需加载）共用。失败时自己负责清理半个视图。
fn create_webview(
    app: &AppHandle,
    label: &str,
    url: &tauri::Url,
    position: LogicalPosition<f64>,
    size: LogicalSize<f64>,
    endpoint: Option<&super::endpoint::EndpointConfig>,
) -> Result<(), String> {
    let window = app
        .get_window(MAIN_WINDOW)
        .ok_or_else(|| format!("找不到主窗口 {MAIN_WINDOW}"))?;
    // 串行创建：并发 add_child 在 WebView2 上不稳定
    let _guard = open_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let handle = app.clone();
    let load_label = label.to_string();
    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(url.clone()))
        // WebView2 的默认右键菜单不含「检查」，而主窗口那边 `native_find` 把
        // `AreBrowserAcceleratorKeysEnabled` 关了（连 F12 一起），所以子 webview
        // 必须显式开 devtools，否则这个 tab 上没有任何入口能打开控制台。
        .devtools(true)
        .on_page_load(move |_webview, payload| {
            let url = payload.url().to_string();
            // 记一次「真的开始加载」，供导航看门狗判断下发是否被接住
            bump_load_generation(&load_label);
            // 页面自己跳转（点链接 / 重定向）时这里才会触发，地址栏靠它跟上真实地址
            if let Some(browser) = handle.try_state::<BrowserState>() {
                browser.set_url(&load_label, url.clone());
            }
            if let Err(error) = handle.emit_to(
                MAIN_WINDOW,
                "browser://nav",
                NavEvent {
                    label: load_label.clone(),
                    url: url.clone(),
                    title: String::new(),
                    same_document: false,
                },
            ) {
                log::warn!("browser: 导航事件发送失败: {error}");
            }
            super::persist::schedule_save(&handle);

            // 硬导航会重置 CDP 的 per-target override。设备档案存在 Rust 里，
            // 所以每次 load 完都重放一次（桌面态是个空操作，代价只有一次查表）。
            let replay_handle = handle.clone();
            let replay_label = load_label.clone();
            tauri::async_runtime::spawn(async move {
                super::emulate::replay(&replay_handle, &replay_label).await;
            });

            // 读 document.title 写入状态，供 composer / aside / prompt 展示
            let title_handle = handle.clone();
            let title_label = load_label.clone();
            tauri::async_runtime::spawn(async move {
                refresh_tab_title(&title_handle, &title_label).await;
            });
        });

    if let Some(endpoint) = endpoint {
        builder = builder
            .data_directory(endpoint.data_directory.clone())
            .additional_browser_args(&endpoint.arguments);
    }

    let webview = window
        .add_child(builder, position, size)
        .map_err(|error| format!("attach 失败：{error}"))?;

    // 先藏起来，等 activate + layout 一起放出来（避免在错位置闪一下）
    if let Err(error) = webview.hide() {
        log::warn!("browser: 新 tab 初始 hide 失败（{label}）: {error}");
    }
    forget_applied(label);

    // 双检：个别情况下 add_child 返回成功但 get_webview 立刻拿不到
    if app.get_webview(label).is_none() {
        log::warn!("browser: 创建浏览器视图后立刻丢失（{label}）");
        let _ = webview.close();
        return Err(format!("创建浏览器视图后立刻丢失（{label}）"));
    }
    Ok(())
}

/// 装齐一个 tab 的「旁路」：网络记录、同文档地址同步、前进后退灰态、元素拾取、label 标记。
fn install_sidecars(app: &AppHandle, label: &str) {
    super::network::install(app, label);
    // console 输出与未捕获异常：页面报错以前完全看不见，只能盯状态码猜
    super::console::install(app, label);
    // SPA pushState / hash 不会触发 on_page_load，靠 CDP 同文档事件补地址栏
    super::history_sync::install(app, label);
    // 前进/后退灰态 + 实时 document.title（WebView2 原生事件）
    super::toolbar_sync::install(app, label);
    // 元素拾取的准备工作（事件订阅 + DOM/Overlay 域）在这里做，别等用户点按钮：
    // 那三件事串起来能吃掉 1~2 秒，见 `picker::warm`
    super::picker::warm(app, label);
    // 给页面打上 label 标记：外部 Playwright 会话靠它把 label 和 page 对上
    super::targets::install(app, label);
}

/// 把「恢复出来但还没建 webview」的 tab 变成真视图。
///
/// 三条触发路径：面板首次拿到 rect 时的活动 tab、用户切到的 tab、agent 按 label 寻址。
/// 已加载的 tab 直接返回（幂等）。
pub fn materialize(app: &AppHandle, state: &BrowserState, label: &str) -> Result<(), String> {
    if !state.is_pending(label) {
        return Ok(());
    }
    let tab = state
        .tab(label)
        .ok_or_else(|| format!("没有这个 tab：{label}"))?;
    let url = tab
        .url
        .parse::<tauri::Url>()
        .map_err(|error| format!("URL 不合法：{error}"))?;
    let snapshot = state.snapshot();
    let endpoint = super::endpoint::resolve(app);
    log::info!("browser: 物化恢复的标签 {label} → {}", tab.url);
    // 并发路径（layout 的物化 / agent 的 ensure_loaded）可能刚把它建好：
    // 已经在 Tauri 里就当作成功，别把「没有这个 tab」漏给整条工具链
    match create_webview(
        app,
        label,
        &url,
        LogicalPosition::new(snapshot.layout.x, snapshot.layout.y),
        LogicalSize::new(
            snapshot.layout.width.max(1.0),
            snapshot.layout.height.max(1.0),
        ),
        endpoint.as_ref(),
    ) {
        Ok(()) => {
            // 竞态兜底：物化期间（`add_child` 阻塞等主线程那几毫秒）tab 可能被
            // `close` 关掉 —— close 先删状态，那时 webview 还没建、它关不到，
            // 这里建出来的就是孤儿。发现 tab 没了就立刻关掉刚建的视图。
            if state.tab(label).is_none() {
                if let Some(webview) = app.get_webview(label) {
                    let _ = webview.close();
                }
                forget_applied(label);
                return Err(format!("标签已关闭：{label}"));
            }
        }
        Err(error) => {
            if app.get_webview(label).is_some() {
                log::warn!("browser: 物化时 label 已存在，按并发已建好处理（{label}）: {error}");
            } else {
                return Err(error);
            }
        }
    }
    state.mark_loaded(label);
    install_sidecars(app, label);
    sync(app, state);
    emit_tabs_changed(app, state);
    super::persist::schedule_save(app);
    Ok(())
}

/// agent 寻址前确保 webview 存在（恢复的标签也能被直接读写）。
pub fn ensure_loaded(app: &AppHandle, label: &str) -> Result<(), String> {
    let state = app.state::<BrowserState>();
    if state.is_pending(label) {
        materialize(app, &state, label)?;
    }
    Ok(())
}

/// 复制标签页：同一个地址开一个新 tab，并插在原 tab 右边（VS Code Duplicate Tab 同款）。
///
/// 设备档案一并复制：用户在一个模拟态的页面上点「复制」，期望拿到的还是同一个设备视图。
pub fn duplicate(app: &AppHandle, state: &BrowserState, label: &str) -> Result<BrowserTab, String> {
    let source = state
        .tab(label)
        .ok_or_else(|| format!("没有这个 tab：{label}"))?;
    let created = open(app, state, &source.url, true)?;
    state.move_after(label, &created.label);
    if source.device.is_some() {
        state.set_device(&created.label, source.device.clone());
        let handle = app.clone();
        let replay_label = created.label.clone();
        tauri::async_runtime::spawn(async move {
            super::emulate::replay(&handle, &replay_label).await;
        });
    }
    emit_tabs_changed(app, state);
    super::persist::schedule_save(app);
    state
        .tab(&created.label)
        .ok_or_else(|| format!("复制后丢失：{}", created.label))
}

/// 关闭除 `keep` 之外的全部标签页（右键菜单「关闭其他」）。
///
/// 逐个走 `close`：每个 tab 的旁路订阅、picker 账本、webview 都要清干净，
/// 不能只从状态表里批量删。
pub fn close_others(app: &AppHandle, state: &BrowserState, keep: &str) -> Result<(), String> {
    if state.tab(keep).is_none() {
        return Err(format!("没有这个 tab：{keep}"));
    }
    let labels: Vec<String> = state
        .snapshot()
        .tabs
        .into_iter()
        .map(|tab| tab.label)
        .filter(|label| label != keep)
        .collect();
    for label in labels {
        if let Err(error) = close(app, state, &label) {
            log::warn!("browser: 关闭其他标签失败（{label}）: {error}");
        }
    }
    // close 会把 active 顺延，这里把它拉回被保留的那个
    if state.activate(keep) {
        sync(app, state);
    }
    Ok(())
}

/// 关闭 tab（webview 会被销毁）。
pub fn close(app: &AppHandle, state: &BrowserState, label: &str) -> Result<(), String> {
    let Some(tab) = state.remove(label) else {
        return Err(format!("没有这个 tab：{label}"));
    };
    super::picker::dispose_label(app, &tab.label);
    // webview 没了，事件接收器与已开的域也一起没意义：账本要跟着清，否则 UUID
    // label 一条条攒下去
    super::picker::forget(&tab.label);
    if let Some(webview) = app.get_webview(&tab.label) {
        if let Err(error) = webview.close() {
            log::warn!("browser: 关闭 webview 失败（{}）: {error}", tab.label);
        }
    }
    // UUID label 虽不复用，仍清网络/拦截/设备/同文档/工具栏订阅，避免内存涨
    super::network::forget(&tab.label);
    super::console::forget(&tab.label);
    super::history_sync::forget(&tab.label);
    super::toolbar_sync::forget(&tab.label);
    super::intercept::forget(&tab.label);
    forget_load_generation(&tab.label);
    forget_applied(&tab.label);
    super::emulate::forget(&tab.label);
    sync(app, state);
    emit_tabs_changed(app, state);
    super::persist::schedule_save(app);
    Ok(())
}

/// 切活动 tab：其余全部隐藏，目标 tab 按当前布局显示。
pub fn activate(app: &AppHandle, state: &BrowserState, label: &str) -> Result<(), String> {
    if state.tab(label).is_none() {
        return Err(format!("没有这个 tab：{label}"));
    }
    // 恢复出来的标签第一次被切到时才建 webview（懒加载）。
    // 不能在主线程上建：`add_child` 内部 `rx.recv()` 等主线程执行完才返回，
    // 而 `browser:activate` 是同步 command（跑在主线程），自己等自己 = 死锁。
    if state.is_pending(label) {
        spawn_materialize(app, label);
    }
    state.activate(label);
    sync(app, state);
    super::persist::schedule_save(app);
    Ok(())
}

/// 面板有可用尺寸就把活动标签建出来（幂等）。
///
/// 以前只在**第一次**上报 rect 时物化。只要那一次时机不对 —— 活动标签还没确定、
/// 那一刻尺寸还是 0、或者物化时抛了一次错 —— 恢复出来的标签就再也不会被创建，
/// 面板看上去就是一块「点不动的空白」，完全看不出 webview 到底有没有建。
/// 现在改成：只要「已布局 + 尺寸可用 + 有活动标签且还是 pending」就试一次。
fn ensure_active_loaded(app: &AppHandle, state: &BrowserState) {
    let snapshot = state.snapshot();
    if !snapshot.layout.has_been_laid_out
        || snapshot.layout.width < 1.0
        || snapshot.layout.height < 1.0
    {
        return;
    }
    let Some(label) = snapshot.active else {
        return;
    };
    // 不能在主线程上物化（见 `activate`）：layout / visible 都是同步 command，
    // `materialize` 里的 `add_child` 会 `rx.recv()` 等主线程 → 自己等自己死锁。
    if state.is_pending(&label) {
        spawn_materialize(app, &label);
    }
}

/// 正在物化的 label 集合：layout 每帧都会进来，没这个去重会对同一个 label
/// 起一堆并发 `add_child`，第二个必然撞「label 已存在」。
fn materializing() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 在阻塞线程池上物化一个标签，完成后自动从在飞集合里摘掉（失败可重试）。
fn spawn_materialize(app: &AppHandle, label: &str) {
    if !materializing()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(label.to_string())
    {
        return;
    }
    let app = app.clone();
    let label = label.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<BrowserState>();
        if let Err(error) = materialize(&app, &state, &label) {
            log::warn!("browser: 物化标签失败（{label}）: {error}");
        }
        materializing()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&label);
    });
}

/// 上报内容区 rect（逻辑像素，相对窗口客户区）。
pub fn layout(
    app: &AppHandle,
    state: &BrowserState,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    state.set_layout(x, y, width, height);
    ensure_active_loaded(app, state);
    sync(app, state);
    Ok(())
}

/// 前端要弹浮层 / 切走页签时让位；`true` 表示可以显示浏览器。
pub fn set_visible(app: &AppHandle, state: &BrowserState, visible: bool) -> Result<(), String> {
    log::info!("browser: wants_visible={visible}");
    state.set_visible(visible);
    if visible {
        // 「要显示」也是物化时机：面板重新挂回来时活动标签可能还是恢复态
        ensure_active_loaded(app, state);
    }
    sync(app, state);
    Ok(())
}

/// 导航到新地址（同一个 tab）。
///
/// 两条浏览器语义：
/// 1. **同地址 = 刷新**（Chrome 行为）：`Navigate` 到当前文档并不保证重载，而用户敲回车
///    的意图就是「重新加载这个页面」；
/// 2. **下发生效校验**：`Webview::navigate` 只是往主线程事件循环投一条消息，WebView2 在
///    少数情况下会「返回成功但页面不动」。这里配一个 1.5s 看门狗：这期间**一次
///    `on_page_load` 都没发生**才算失败，用 `location.replace` 强推一次；有加载就不介入，
///    慢站点不会被二次导航打断。
pub fn navigate(
    app: &AppHandle,
    state: &BrowserState,
    label: &str,
    url: &str,
) -> Result<(), String> {
    let parsed = url
        .parse::<tauri::Url>()
        .map_err(|error| format!("URL 不合法：{error}"))?;
    // 恢复出来的标签可能还没有 webview：先物化，否则下面 get_webview 会报「没有这个 tab」
    if state.is_pending(label) {
        materialize(app, state, label)?;
    }
    let webview = app
        .get_webview(label)
        .ok_or_else(|| format!("没有这个 tab：{label}"))?;
    let target = parsed.to_string();
    let before = webview
        .url()
        .map(|current| current.to_string())
        .unwrap_or_default();
    let generation = read_load_generation(label);
    // 导航会卸页面，拾取态必须清掉
    super::picker::dispose_label(app, label);

    if same_page(&before, &target) {
        log::info!("browser: 同地址刷新 {label} → {target}");
        webview
            .reload()
            .map_err(|error| format!("刷新失败：{error}"))?;
    } else {
        log::info!("browser: 导航 {label} → {target}（原 {before}）");
        webview
            .navigate(parsed.clone())
            .map_err(|error| format!("导航失败：{error}"))?;
    }
    state.set_url(label, target.clone());
    spawn_navigation_watchdog(app, label, generation, target);
    super::persist::schedule_save(app);
    Ok(())
}

/// 看门狗：下发后一段时间内没有任何页面加载 → 判定「导航被吞了」，用脚本强推一次。
fn spawn_navigation_watchdog(app: &AppHandle, label: &str, generation: u64, target: String) {
    let handle = app.clone();
    let label = label.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_millis(1500));
        if read_load_generation(&label) != generation {
            return;
        }
        let Some(webview) = handle.get_webview(&label) else {
            return;
        };
        let current = webview.url().map(|url| url.to_string()).unwrap_or_default();
        if same_page(&current, &target) {
            return;
        }
        let literal = match serde_json::to_string(&target) {
            Ok(value) => value,
            Err(_) => return,
        };
        log::warn!("browser: 导航未生效（当前 {current}），用 location.replace 兜底 → {target}");
        if let Err(error) = webview.eval(format!("location.replace({literal})")) {
            log::warn!("browser: 兜底导航失败: {error}");
        }
    });
}

/// 截图前临时把 webview 显示出来。
///
/// 前端可能正停在聊天视图，或者正在浮层让位 —— 这种情况下 WebView2 的
/// `captureScreenshot` 会返回**空对象**而不是报错。返回 `true` 表示真的做了显示，
/// 调用方用完必须调 `hide_after_capture` 收回。
///
/// 刻意不经过 `BrowserState`：`wants_visible` / `active` 表达的是前端意图，不能因为我们
/// 要截一张图就把它改掉。非活跃 tab 同样允许临时 show（agent 按 label 截图）。
pub fn reveal_for_capture(app: &AppHandle, label: &str) -> bool {
    let Some(webview) = app.get_webview(label) else {
        return false;
    };
    // 自动化模式下所有 tab 都可见（只是被挪到窗口外），`CapturePreview` 不需要先 show。
    // 这里也绝不能把 tab 挪进面板区：那等于把后台页面盖到用户正在看的那一页上。
    if super::endpoint::enabled() {
        return false;
    }
    let state = app.state::<BrowserState>();
    let snapshot = state.snapshot();
    if !snapshot.tabs.iter().any(|tab| tab.label == label) {
        return false;
    }
    if !snapshot.layout.has_been_laid_out {
        return false;
    }
    // 活动 tab 且前端本就可见：无需再 reveal
    if snapshot.active.as_deref() == Some(label) && snapshot.layout.wants_visible {
        return false;
    }

    if let Err(error) = webview.set_bounds(to_rect(&snapshot)) {
        log::warn!("browser: 截图前 set_bounds 失败（{label}）: {error}");
        return false;
    }
    if let Err(error) = webview.show() {
        log::warn!("browser: 截图前 show 失败（{label}）: {error}");
        return false;
    }
    // 绕过 sync 直接改显隐：记忆作废，下次 sync 才会重新下发
    forget_applied(label);
    true
}

/// 配合 `reveal_for_capture`：拍完立刻收回，不留给用户一个突然出现的页面。
///
/// 自动化模式下收回 = 挪出窗口（不是 hide）：保住可见语义，后续的点击 / 截图
/// 不需要再来一次 reveal。
pub fn hide_after_capture(app: &AppHandle, label: &str) {
    let Some(webview) = app.get_webview(label) else {
        return;
    };
    if super::endpoint::enabled() {
        let snapshot = app.state::<BrowserState>().snapshot();
        if let Err(error) = webview.set_bounds(to_park_rect(&snapshot)) {
            log::warn!("browser: 截图后挪开失败（{label}）: {error}");
        }
        forget_applied(label);
        return;
    }
    if let Err(error) = webview.hide() {
        log::warn!("browser: 截图后收回失败（{label}）: {error}");
    }
    forget_applied(label);
}

/// 前端 / agent 需要知道"当前在哪个页面"。
pub fn current_url(app: &AppHandle, label: &str) -> Result<String, String> {
    let webview = app
        .get_webview(label)
        .ok_or_else(|| format!("没有这个 tab：{label}"))?;
    webview
        .url()
        .map(|url| url.to_string())
        .map_err(|error| format!("读取当前地址失败：{error}"))
}

/// 打开这个 tab 的 DevTools（独立窗口，所以不受原生 subview 层级影响）。
pub fn open_devtools(app: &AppHandle, label: &str) -> Result<(), String> {
    let webview = app
        .get_webview(label)
        .ok_or_else(|| format!("没有这个 tab：{label}"))?;
    webview.open_devtools();
    Ok(())
}

/// 刷新当前页面。
pub fn reload(app: &AppHandle, label: &str) -> Result<(), String> {
    let webview = app
        .get_webview(label)
        .ok_or_else(|| format!("没有这个 tab：{label}"))?;
    webview
        .reload()
        .map_err(|error| format!("刷新失败：{error}"))
}

/// 前进 / 后退。
///
/// Tauri 没暴露历史导航 API，只能在**页面自己**跑 `history.back/forward()`。
/// 脚本是常量，不接受任何外部输入 —— 和后面给 agent 用的 `eval` 逃生口不是一回事。
pub fn step_history(app: &AppHandle, label: &str, backward: bool) -> Result<(), String> {
    let webview = app
        .get_webview(label)
        .ok_or_else(|| format!("没有这个 tab：{label}"))?;
    let script = if backward {
        "history.back()"
    } else {
        "history.forward()"
    };
    webview
        .eval(script)
        .map_err(|error| format!("历史导航失败：{error}"))
}
