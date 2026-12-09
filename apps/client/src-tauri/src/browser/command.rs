//! 浏览器面板的 IPC 面。
//!
//! 全部参数用逻辑像素（前端拿到的是 CSS px），缩放换算交给 Tauri。
//! 这些命令只给**主 webview** 用 —— 浏览器 tab 加载的是远程 origin，没有配
//! capability 的 `remote.urls`，调不到任何命令。

use tauri::{AppHandle, Manager, State};

use super::emulate::{self, DeviceProfile};
use super::intercept::{self, Rule};
use super::lifecycle;
use super::network::{self, NetEntry};
use super::picker;
use super::state::{BrowserState, BrowserTab};

/// 新建标签页。
///
/// **必须是 async + spawn_blocking**：`Window::add_child` 内部是
/// 「投递到主线程 → `rx.recv()` 阻塞等结果」，而同步 command 本身就占着主线程，
/// 于是自己等自己，命令永不返回（表现为：地址栏回车没反应、没有报错、没有 tab）。
/// `force_new` 默认 true（用户点 + 总是新建）；agent 工具面默认 false 走复用。
#[tauri::command(rename = "browser:open")]
pub async fn browser_open(
    app: AppHandle,
    url: String,
    force_new: Option<bool>,
) -> Result<BrowserTab, String> {
    let force_new = force_new.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<BrowserState>();
        lifecycle::open(&app, &state, &url, force_new)
    })
    .await
    .map_err(|error| format!("打开浏览器视图失败：{error}"))?
}

#[tauri::command(rename = "browser:close")]
pub fn browser_close(
    app: AppHandle,
    state: State<'_, BrowserState>,
    label: String,
) -> Result<(), String> {
    lifecycle::close(&app, state.inner(), &label)
}

#[tauri::command(rename = "browser:activate")]
pub fn browser_activate(
    app: AppHandle,
    state: State<'_, BrowserState>,
    label: String,
) -> Result<(), String> {
    lifecycle::activate(&app, state.inner(), &label)
}

/// 复制标签页（同一个地址、插在原 tab 右边）。
///
/// 与 `browser:open` 一样**必须 async + spawn_blocking**：`add_child` 内部投递主线程再
/// 阻塞等结果，同步命令会自己等自己。
#[tauri::command(rename = "browser:duplicate")]
pub async fn browser_duplicate(app: AppHandle, label: String) -> Result<BrowserTab, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<BrowserState>();
        lifecycle::duplicate(&app, state.inner(), &label)
    })
    .await
    .map_err(|error| format!("复制标签页失败：{error}"))?
}

#[tauri::command(rename = "browser:close-others")]
pub fn browser_close_others(
    app: AppHandle,
    state: State<'_, BrowserState>,
    label: String,
) -> Result<(), String> {
    lifecycle::close_others(&app, state.inner(), &label)
}

/// 拖拽后整表设置标签顺序：按给定的 label 序列落状态 + 广播 + 存盘。
///
/// 叫 `update-tabs-order` 而不是 `reorder-*`：这是一次**整表替换**（前端把拖拽后的
/// 完整顺序发上来），不是「把某一个挪到某一位」的增量操作；同文件里
/// `update-device` / `update-intercept` 也是这个含义。
///
/// 同步命令在这里是安全的：全程只改 `tabs` 的排列，不碰 webview。
/// 会阻塞主线程的只有 `Window::add_child`（见 `browser_open` 的注释）。
#[tauri::command(rename = "browser:update-tabs-order")]
pub fn browser_update_tabs_order(
    app: AppHandle,
    state: State<'_, BrowserState>,
    labels: Vec<String>,
) -> Result<(), String> {
    state.reorder(&labels);
    // 让所有订阅方跟上新顺序（也是前端乐观重排的最终权威）
    lifecycle::broadcast(&app, state.inner());
    // 顺序属于「下次启动要还原」的一部分
    crate::browser::persist::schedule_save(&app);
    Ok(())
}

#[tauri::command(rename = "browser:layout")]
pub fn browser_layout(
    app: AppHandle,
    state: State<'_, BrowserState>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    lifecycle::layout(&app, state.inner(), x, y, width, height)
}

#[tauri::command(rename = "browser:visible")]
pub fn browser_visible(
    app: AppHandle,
    state: State<'_, BrowserState>,
    visible: bool,
) -> Result<(), String> {
    lifecycle::set_visible(&app, state.inner(), visible)
}

/// 导航到新地址。
///
/// **必须是 async + spawn_blocking**：这个命令是从主 webview 的 IPC 回调里同步进来的，
/// 同步执行等于「在 WebView2 自己的回调栈上再调它的导航 API」—— 实测表现是
/// 返回成功、页面不动、日志里只有一行「导航」（没有报错也没有加载）。
/// 丢到阻塞线程池后消息经事件循环代理派发，才是 Tauri 期望的时序。
#[tauri::command(rename = "browser:navigate")]
pub async fn browser_navigate(app: AppHandle, label: String, url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<BrowserState>();
        lifecycle::navigate(&app, state.inner(), &label, &url)
    })
    .await
    .map_err(|error| format!("导航失败：{error}"))?
}

#[tauri::command(rename = "browser:current-url")]
pub fn browser_current_url(app: AppHandle, label: String) -> Result<String, String> {
    lifecycle::current_url(&app, &label)
}

#[tauri::command(rename = "browser:reload")]
pub async fn browser_reload(app: AppHandle, label: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || lifecycle::reload(&app, &label))
        .await
        .map_err(|error| format!("刷新失败：{error}"))?
}

#[tauri::command(rename = "browser:devtools")]
pub fn browser_devtools(app: AppHandle, label: String) -> Result<(), String> {
    lifecycle::open_devtools(&app, &label)
}

#[tauri::command(rename = "browser:history")]
pub async fn browser_history(app: AppHandle, label: String, backward: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || lifecycle::step_history(&app, &label, backward))
        .await
        .map_err(|error| format!("历史导航失败：{error}"))?
}

#[tauri::command(rename = "browser:history-state")]
pub fn browser_history_state(
    app: AppHandle,
    label: String,
) -> Result<super::toolbar_sync::HistoryState, String> {
    super::toolbar_sync::fetch_history_state(&app, &label)
}

/// 当前 tab 会话历史（CDP Page.getNavigationHistory），供 omnibox 本地建议
#[tauri::command(rename = "browser:navigation-history")]
pub async fn browser_navigation_history(
    app: AppHandle,
    label: String,
) -> Result<Vec<super::toolbar_sync::NavigationEntry>, String> {
    super::toolbar_sync::fetch_navigation_entries(&app, &label).await
}

/// 当前浏览器快照（tabs + 活动 label + 布局）。
///
/// 前端页面刷新后内存态丢失，靠它把仍然活着的 webview 重新挂回 UI。
#[tauri::command(rename = "browser:snapshot")]
pub fn browser_snapshot(
    app: AppHandle,
    state: State<'_, BrowserState>,
) -> crate::browser::state::LayoutSnapshot {
    // 前端每次 hydrate 只对一次账（不是每帧）：见 `lifecycle::reconcile` 的注释
    crate::browser::lifecycle::reconcile(&app, &state);
    state.snapshot()
}

/// browse 子 webview 的 CDP 端点信息（Playwright 用）。
///
/// 未设置 `COGITO_BROWSE_CDP_PORT` 时返回 `enabled=false`，调用方据此走旧的
/// 「宿主内 CDP 调用」路径。探测本身是回环 HTTP，但不要让主线程等 I/O。
#[tauri::command(rename = "browser:cdp-endpoint")]
pub async fn browser_cdp_endpoint(app: AppHandle) -> crate::browser::endpoint::EndpointInfo {
    tauri::async_runtime::spawn_blocking(move || crate::browser::endpoint::info(&app))
        .await
        .unwrap_or_default()
}

/// 网络请求列表（最新在前）
#[tauri::command(rename = "browser:network-list")]
pub fn browser_network_list(
    label: String,
    filter: Option<String>,
    limit: Option<usize>,
) -> Vec<NetEntry> {
    network::list(&label, filter.as_deref(), limit.unwrap_or(200).min(500))
}

/// 设置拦截规则；空数组 = 关闭。返回生效条数 + paused/matched 计数。
#[tauri::command(rename = "browser:update-intercept")]
pub async fn browser_intercept_set(
    app: AppHandle,
    label: String,
    rules: Vec<Rule>,
) -> Result<intercept::InterceptStatus, String> {
    intercept::set_rules(&app, &label, rules).await
}

/// 当前拦截计数（规则条数 + paused / matched）。
///
/// 面板靠它判断「拦截到底有没有生效」：`paused` 恒为 0 说明 `Fetch.requestPaused`
/// 根本没到（enable 参数 / 事件订阅问题），`paused > 0` 而 `matched` 为 0 说明规则没命中。
#[tauri::command(rename = "browser:intercept-status")]
pub async fn browser_intercept_status(label: String) -> Result<intercept::InterceptStatus, String> {
    let snapshot = intercept::counters(&label);
    Ok(intercept::InterceptStatus {
        rules: intercept::rules(&label).len(),
        paused: snapshot.paused,
        matched: snapshot.matched,
    })
}

/// 当前生效的拦截规则（agent 也可能改过，UI 靠它对齐）
#[tauri::command(rename = "browser:intercept-list")]
pub fn browser_intercept_list(label: String) -> Vec<Rule> {
    intercept::rules(&label)
}

/// 诊断探针：验证 CDP 通道（`Runtime` / `Network` / `Fetch`）在本机可用
#[tauri::command(rename = "browser:probe")]
pub async fn browser_probe(app: AppHandle, label: String) -> Result<serde_json::Value, String> {
    super::probe::probe(&app, &label).await
}

#[tauri::command(rename = "browser:agent-read")]
pub async fn browser_agent_read(
    app: AppHandle,
    label: String,
    mode: Option<String>,
    limit: Option<usize>,
    max_chars: Option<usize>,
) -> Result<serde_json::Value, String> {
    // 与 agent 工具走**同一条**路径（agentd 里的 Playwright）：两套实现会给出不同结果，
    // 自检说「能读」而工具读不到是最难查的那类问题。
    let arguments = serde_json::json!({
        "mode": mode.unwrap_or_else(|| "outline".to_string()),
        "limit": limit.unwrap_or(60).clamp(1, 200),
        "maxChars": max_chars.unwrap_or(8000).clamp(200, 200_000),
    });
    crate::bridge::app_tools::forward_to_page_host(
        &app,
        cogito_core::tools::browser::READ,
        &arguments,
        &label,
    )
    .await
}

#[tauri::command(rename = "browser:agent-screenshot")]
pub async fn browser_agent_screenshot(
    app: AppHandle,
    label: String,
    format: Option<String>,
    fast: Option<bool>,
) -> Result<serde_json::Value, String> {
    // `fast` 只给浮层让位的占位帧用：单帧、JPEG、不校空白不重试
    if fast.unwrap_or(false) {
        return super::capture::pause_frame(&app, &label).await
    }
    // 默认 PNG（用户截图进输入框）；浮层暂停占位传 jpeg 控制体积
    super::capture::screenshot(&app, &label, format.as_deref(), false).await
}

#[tauri::command(rename = "browser:agent-act")]
pub async fn browser_agent_act(
    app: AppHandle,
    label: String,
    action: String,
    selector: String,
    value: Option<String>,
) -> Result<serde_json::Value, String> {
    let arguments = serde_json::json!({
        "action": action,
        "selector": selector,
        "value": value,
    });
    crate::bridge::app_tools::forward_to_page_host(
        &app,
        cogito_core::tools::browser::ACT,
        &arguments,
        &label,
    )
    .await
}

/// 开始 CDP Overlay 元素拾取（VS Code 同款）
#[tauri::command(rename = "browser:picker-start")]
pub async fn browser_picker_start(app: AppHandle, label: String) -> Result<(), String> {
    picker::start(&app, &label).await
}

/// 取消元素拾取
#[tauri::command(rename = "browser:picker-stop")]
pub async fn browser_picker_stop(app: AppHandle, label: String) -> Result<(), String> {
    picker::stop(&app, &label).await
}

/// 当前 tab 的设备档案（`null` = 桌面态）。UI 切 tab 时用来对齐。
#[tauri::command(rename = "browser:find-device")]
pub fn browser_device_get(state: State<'_, BrowserState>, label: String) -> Option<DeviceProfile> {
    state.tab(&label).and_then(|tab| tab.device)
}

/// 设置 / 退出设备模拟。
///
/// `device = null` 退出（清掉 metrics / touch / media / UA 覆盖并复位缩放）；
/// `fit` 是「设备盒子相对面板」的缩放比，由前端按面板尺寸算好传进来。
///
/// 覆盖先下发、成功了才落状态：CDP 失败时前端仍显示旧设备，重试语义干净。
/// 但 `apply` 内部可能已经改了一部分 —— 所以失败时按状态里的那份重放一次，
/// 让页面回到记录中的设备，而不是半新半旧。
#[tauri::command(rename = "browser:update-device")]
pub async fn browser_device_set(
    app: AppHandle,
    state: State<'_, BrowserState>,
    label: String,
    device: Option<DeviceProfile>,
    fit: Option<f64>,
) -> Result<serde_json::Value, String> {
    let Some(tab) = state.tab(&label) else {
        return Err(format!("没有这个 tab：{label}"));
    };
    let fit = fit.unwrap_or(1.0);
    let previous = tab.device;
    let previous_fit = emulate::fit_of(&label).unwrap_or(1.0);

    match emulate::apply(&app, &label, device.as_ref(), fit).await {
        Ok(()) => {
            state.set_device(&label, device.clone());
            // UI 路径也广播：让其它订阅方（及 tabs[].device）跟上，不只靠本地 setDevice
            lifecycle::broadcast(&app, state.inner());
            // 设备档案属于「恢复时要还原」的一部分，跟标签一起落盘
            crate::browser::persist::schedule_save(&app);
            let readback = emulate::readback(&app, &label).await.unwrap_or_default();
            Ok(serde_json::json!({
                "tab": label,
                "device": device,
                "fit": emulate::clamp_fit(fit),
                "scaleChannel": emulate::channel(&label).as_str(),
                "readback": readback
            }))
        }
        Err(error) => {
            if let Err(replay_error) =
                emulate::apply(&app, &label, previous.as_ref(), previous_fit).await
            {
                log::warn!("browser: 设备模拟失败后回滚也失败（{label}）: {replay_error}");
            }
            Err(error)
        }
    }
}
