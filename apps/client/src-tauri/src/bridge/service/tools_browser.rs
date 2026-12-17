//! 浏览器工具：标签页生命周期、页面转发与设备模拟。

use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

use crate::browser::state::BrowserState;
use crate::browser::{capture, console, emulate, intercept, lifecycle, network};
use crate::utils::agentd::AgentdState;
use cogito_core::tools::browser as browser_catalog;
use super::tools::text_arg;

/// 网络列表默认 / 上限：比 read 宽，因为单条很短
const DEFAULT_NETWORK_LIMIT: usize = 200;
const MAX_NETWORK_LIMIT: usize = 500;
/// console 默认 / 上限：一般只需看最近几十条，`error` 过滤后往往只剩几条
const DEFAULT_CONSOLE_LIMIT: usize = 100;
const MAX_CONSOLE_LIMIT: usize = 300;


/// `tab` 省略（或写 `active`）时取当前活动标签页
///
/// 恢复出来但还没加载的标签在这里被物化：agent 不需要先等用户点一下 tab。
/// 物化放 `spawn_blocking`：`add_child` 内部 `rx.recv()` 阻塞等主线程，直接跑在
/// async worker 上会占住 tokio 线程（并发工具调用时把 runtime 排满，其它 async 命令
/// 全部排队 —— 和「主线程死锁」同一族，只是不致命）。
pub(super) async fn resolve_label(app: &AppHandle, arguments: &Value) -> Result<String, String> {
    let label = if let Some(label) = text_arg(arguments, "tab") {
        if label != "active" {
            label.to_string()
        } else {
            let state = app.state::<BrowserState>();
            state.snapshot().active.ok_or_else(|| {
                "当前没有打开的浏览器标签页，先用 cogito_browser_open 打开一个".to_string()
            })?
        }
    } else {
        let state = app.state::<BrowserState>();
        state.snapshot().active.ok_or_else(|| {
            "当前没有打开的浏览器标签页，先用 cogito_browser_open 打开一个".to_string()
        })?
    };
    let handle = app.clone();
    let ensure_label = label.clone();
    tauri::async_runtime::spawn_blocking(move || lifecycle::ensure_loaded(&handle, &ensure_label))
        .await
        .map_err(|error| format!("物化浏览器标签失败：{error}"))??;
    Ok(label)
}

pub(super) async fn open(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let url = text_arg(arguments, "url")
        .ok_or_else(|| "缺少 url".to_string())?
        .to_string();
    let force_new = arguments
        .get("forceNew")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let before = app
        .state::<BrowserState>()
        .snapshot()
        .tabs
        .iter()
        .map(|tab| tab.label.clone())
        .collect::<std::collections::HashSet<_>>();

    let handle = app.clone();
    // `add_child` 内部阻塞等主线程，必须离开当前 async worker；
    // 同 host+port 复用由 lifecycle::open(force_new=false) 统一处理
    let tab = tauri::async_runtime::spawn_blocking(move || {
        let state = handle.state::<BrowserState>();
        lifecycle::open(&handle, state.inner(), &url, force_new)
    })
    .await
    .map_err(|error| format!("打开浏览器视图失败：{error}"))??;

    let reused = before.contains(&tab.label);
    let mut value = json!({
        "label": tab.label,
        "url": tab.url,
        "title": tab.title,
        "reused": reused
    });
    // 复用标签会立刻导航，新文档的标题要等 on_page_load 之后才有：
    // 空串是「还没读到」，不是「这个页面没有标题」。
    if tab.title.is_empty()
        && let Some(object) = value.as_object_mut()
    {
        object.insert("titlePending".into(), json!(true));
    }
    Ok(value)
}

pub(super) async fn read(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    forward_to_page_host(app, browser_catalog::READ, arguments, &label).await
}

/// 关闭标签页。`tab` 省略时关当前活动的那个。
///
/// 同步调用 `lifecycle::close` 是安全的：它内部只有 `webview.close()` 这类
/// `send_user_message`（不阻塞），会阻塞主线程的只有 `add_child`。
pub(super) async fn close(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    let state = app.state::<BrowserState>();
    lifecycle::close(app, state.inner(), &label)?;
    Ok(json!({ "closed": label }))
}

/// 列出所有标签页。
///
/// 模型的上下文里不保留 label，重启 / 换会话后必须有个只读入口把它找回来；
/// `loaded=false` 的条目是上次会话恢复出来、还没建页面的，其余工具会自动物化。
pub(super) fn browser_tabs(app: &AppHandle) -> Result<Value, String> {
    let snapshot = app.state::<BrowserState>().snapshot();
    let tabs: Vec<Value> = snapshot
        .tabs
        .iter()
        .map(|tab| {
            json!({
                "label": tab.label,
                "url": tab.url,
                "title": tab.title,
                "loaded": tab.loaded,
                "device": tab.device,
            })
        })
        .collect();
    Ok(json!({
        "active": snapshot.active,
        "count": tabs.len(),
        "tabs": tabs
    }))
}

/// 页面读写等待交给 agentd 转发的 browser-worker（Playwright）执行。
///
/// 为什么不在宿主侧做：宿主侧只能 `Runtime.evaluate` 到主 frame（这正是
/// 「操作不了 iframe」的根因），而且没有 actionability。只有 Playwright 两者都有。
///
/// 协议与内部桥一致：请求 `{name, arguments}`，回包 `{ok, value|error}`，
/// 所以上游（`cogito-mcp`）完全看不到这层转发。
pub(crate) async fn forward_to_page_host(
    app: &AppHandle,
    name: &str,
    arguments: &Value,
    label: &str,
) -> Result<Value, String> {
    let endpoint = app
        .try_state::<AgentdState>()
        .and_then(|state| state.endpoint())
        .ok_or_else(|| "agentd 还没就绪，页面读写暂不可用（等它就绪再试）".to_string())?;

    // `tab` 在宿主侧已解析成具体 label，转发时固定写回去，agentd 不需要再猜活动页
    let mut forwarded = arguments.clone();
    if let Some(object) = forwarded.as_object_mut() {
        object.insert("tab".into(), json!(label));
    }

    let response = super::proxy_client()
        .post(format!(
            "{}/browser/call",
            endpoint.base_url.trim_end_matches('/')
        ))
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {}", endpoint.token),
        )
        .json(&json!({ "name": name, "arguments": forwarded }))
        // act 里单步最多 8s、wait 最长 60s，留出转发与序列化余量
        .timeout(std::time::Duration::from_secs(90))
        .send()
        .await
        .map_err(|error| format!("请求 agentd 页面服务失败：{error}"))?;

    let status = response.status();
    let body = match response.text().await {
        Ok(text) => text,
        Err(error) => {
            log::warn!("读取 agentd 页面服务响应失败：{error}");
            String::new()
        }
    };
    let parsed: Value = serde_json::from_str(&body)
        .map_err(|error| format!("agentd 页面服务返回了非 JSON（HTTP {status}）：{error}"))?;
    match parsed.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(parsed.get("value").cloned().unwrap_or(Value::Null)),
        Some(false) => Err(parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("浏览器操作失败")
            .to_string()),
        None => Err(format!(
            "agentd 页面服务返回了意外结构（HTTP {status}）：{body}"
        )),
    }
}

pub(super) async fn wait(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    forward_to_page_host(app, browser_catalog::WAIT, arguments, &label).await
}

pub(super) async fn act(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    let action = text_arg(arguments, "action").ok_or_else(|| "缺少 action".to_string())?;
    let selector = text_arg(arguments, "selector").unwrap_or("");
    // scroll 与 reload 不看选择器：它们作用于整页
    if action != "scroll" && action != "reload" && selector.is_empty() {
        return Err(format!(
            "{action} 需要 selector（先 cogito_browser_read 拿一份）"
        ));
    }
    forward_to_page_host(app, browser_catalog::ACT, arguments, &label).await
}

pub(super) async fn screenshot(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    // 给模型看：JPEG 体积只有 PNG 的几分之一，判断样式/布局够用。
    // fullPage 默认关：整页长图既贵，又有 Chromium 在底部重复顶部的问题。
    let full_page = arguments
        .get("fullPage")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    capture::screenshot(app, &label, Some("jpeg"), full_page).await
}

pub(super) async fn network_list(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;

    // 带 requestId = 要**单条详情**（请求体 + 响应体），不是列表
    if let Some(id) = text_arg(arguments, "requestId") {
        return network::detail(app, &label, id).await;
    }

    let filter = text_arg(arguments, "filter");
    let limit = arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_NETWORK_LIMIT)
        .clamp(1, MAX_NETWORK_LIMIT);
    // `pending` 是派生字段：状态码、大小、失败原因都没回填，说明请求还在路上。
    // 不标出来的话，「status: null」会被读成「请求失败了」；被拦截掐断的请求另有
    // `error`（如 net::ERR_BLOCKED_BY_CLIENT），不算 pending。
    let requests: Vec<Value> = network::list(&label, filter, limit)
        .into_iter()
        .map(|entry| {
            let pending = entry.is_pending();
            let mut value = serde_json::to_value(&entry).unwrap_or(Value::Null);
            if let Some(object) = value.as_object_mut() {
                object.insert("pending".into(), json!(pending));
            }
            value
        })
        .collect();
    Ok(json!({ "tab": label, "count": requests.len(), "requests": requests }))
}

/// 控制台输出与未捕获异常。
///
/// `errorCount` 单独给一个数：agent 常常只想知道「这页到底报没报错」，
/// 不必先把几百条 log 读一遍。
pub(super) async fn console_list(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    let level = text_arg(arguments, "level");
    let limit = arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(DEFAULT_CONSOLE_LIMIT)
        .clamp(1, MAX_CONSOLE_LIMIT);
    let entries = console::list(&label, level, limit);
    Ok(json!({
        "tab": label,
        "count": entries.len(),
        "errorCount": console::error_count(&label),
        "entries": entries
    }))
}

/// 设备模拟：`preset` 或 `width + height (+ dpr/mobile/userAgent)`，`off=true` 复原。
///
/// 返回页面自报的视口（innerWidth / dpr / pointerCoarse），agent 才能确认真的生效
/// 而不是「命令发了但被 WebView2 吞了」。
pub(super) async fn device(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    let state = app.state::<BrowserState>();
    if state.tab(&label).is_none() {
        return Err(format!("没有这个 tab：{label}"));
    }

    if arguments
        .get("off")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        emulate::apply(app, &label, None, 1.0).await?;
        state.set_device(&label, None);
        lifecycle::broadcast(app, state.inner());
        let readback = emulate::readback(app, &label).await.unwrap_or_default();
        let mut value = json!({ "tab": label, "device": Value::Null, "readback": readback });
        // dpr 是「系统显示缩放 × 页面缩放」，清掉模拟后仍可能不是 1（Windows 300% → 3）。
        // 不说明的话很容易被读成「模拟没退干净」，进而重试 off。
        if readback
            .get("dpr")
            .and_then(Value::as_f64)
            .is_some_and(|dpr| (dpr - 1.0).abs() > 0.01)
            && let Some(object) = value.as_object_mut()
        {
            object.insert(
                "hint".into(),
                json!("readback.dpr 跟随系统显示缩放（如 300% → 3），不等于模拟残留；判断是否退出看 innerWidth / userAgent / pointerCoarse"),
            );
        }
        return Ok(value);
    }

    let device = match text_arg(arguments, "preset") {
        Some(preset) => emulate::preset(preset).ok_or_else(|| {
            format!(
                "没有这个预设：{preset}（可用：{}）",
                emulate::preset_ids().join(" / ")
            )
        })?,
        None => {
            let width = arguments
                .get("width")
                .and_then(Value::as_u64)
                .ok_or_else(|| "需要 preset，或者同时给 width + height".to_string())?
                as u32;
            let height = arguments
                .get("height")
                .and_then(Value::as_u64)
                .ok_or_else(|| "自定义设备需要 height".to_string())?
                as u32;
            emulate::DeviceProfile {
                width,
                height,
                dpr: arguments.get("dpr").and_then(Value::as_f64),
                mobile: arguments
                    .get("mobile")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                user_agent: text_arg(arguments, "userAgent").map(str::to_string),
            }
        }
    };
    device.validate()?;

    let fit = estimate_fit(&label, &state.snapshot().layout, &device);
    emulate::apply(app, &label, Some(&device), fit).await?;
    state.set_device(&label, Some(device.clone()));
    // 前端要按自己的面板尺寸重算 fit，先让它知道设备变了
    lifecycle::broadcast(app, state.inner());

    let readback = emulate::readback(app, &label).await.unwrap_or_default();
    Ok(json!({
        "tab": label,
        "device": device,
        "fit": fit,
        "scaleChannel": emulate::channel(&label).as_str(),
        "readback": readback
    }))
}

/// 估算 fit：面板宽高 / 设备宽高，取小者，上限 1。
///
/// 优先用上次 `apply` 记下的可用盒子（真面板区）；没有时再从 layout
/// 按上一次 fit 折回（模拟态 layout 是设备盒子，直接除会二次缩小）。
pub(super) fn estimate_fit(
    label: &str,
    layout: &crate::browser::state::Layout,
    device: &emulate::DeviceProfile,
) -> f64 {
    let (width, height) = if let Some(panel) = emulate::panel_of(label) {
        panel
    } else {
        let mut width = layout.width.max(1.0);
        let mut height = layout.height.max(1.0);
        if let Some(previous) = emulate::fit_of(label) {
            width /= previous;
            height /= previous;
        }
        (width, height)
    };
    emulate::clamp_fit(
        (width.max(1.0) / f64::from(device.width))
            .min(height.max(1.0) / f64::from(device.height))
            .min(1.0),
    )
}

pub(super) async fn intercept_rules(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    let rules: Vec<intercept::Rule> = arguments
        .get("rules")
        .cloned()
        .ok_or_else(|| "缺少 rules（传空数组表示关闭拦截）".to_string())
        .and_then(|value| {
            serde_json::from_value(value).map_err(|error| format!("rules 格式不对：{error}"))
        })?;
    let status = intercept::set_rules(app, &label, rules).await?;
    // paused / matched 是「真的拦到了没有」的证据：`patterns: []` 那个 bug 时代它们恒为 0
    let mut value = json!({
        "tab": label,
        "active": status.rules > 0,
        "count": status.rules,
        "paused": status.paused,
        "matched": status.matched
    });
    // 规则生效但 0 命中时，最常见的两个原因是 pattern 写成了 glob、或还没发相关请求。
    // 把这句直接放在回执里，比等模型自己去翻文档快一轮。
    if status.rules > 0
        && status.matched == 0
        && let Some(object) = value.as_object_mut()
    {
        object.insert(
            "hint".into(),
            json!("pattern 按 URL 子串匹配（* 不是通配符）；matched 随命中累计，恒为 0 说明 pattern 写错或还没发出匹配的请求"),
        );
    }
    Ok(value)
}

