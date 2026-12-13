//! 宿主侧工具在 app 里的执行：浏览器（`cogito_browser_*`）与终端（`cogito_terminal_*`）。
//!
//! 目录在 `cogito_core::tools::{browser,terminal}`（core 不依赖 tauri，只能放描述），
//! 这里负责拿到 `AppHandle` 后真正干活：标签页生命周期走 `browser::lifecycle`、
//! 截图走 `browser::capture`、设备模拟走 `browser::emulate`；页面的读/写/等**不在**
//! 这里 —— 它们转发给 agentd 里的 Playwright（见 `forward_to_page_host`）。
//!
//! 两边都是「用户看得见的那个面板」：`tab` 省略时落到当前活动标签页，终端命令打进右栏
//! 那个 tab —— agent 和用户看到、能接管的是同一份东西。

use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

use crate::browser::state::BrowserState;
use crate::browser::{capture, console, emulate, intercept, lifecycle, network};
use crate::utils::agentd::AgentdState;
use crate::utils::terminal::{TerminalHub, resolve_agent_session_scoped};
use cogito_core::tools::agents as agents_catalog;
use cogito_core::tools::browser as browser_catalog;
use cogito_core::tools::goal as goal_catalog;
use cogito_core::tools::tasks as tasks_catalog;
use cogito_core::tools::terminal as terminal_catalog;

/// 子任务派发事件（渲染进程接活）：与 `shared/ipc/channels.ts` 的
/// `EVENTS.AGENT_SUBAGENT_SPAWN` 同名字符串。
const SUBAGENT_EVENT: &str = "agent://subagent-spawn";
const SUBAGENT_CANCEL_EVENT: &str = "agent://subagent-cancel";

/// 网络列表默认 / 上限：比 read 宽，因为单条很短
const DEFAULT_NETWORK_LIMIT: usize = 200;
const MAX_NETWORK_LIMIT: usize = 500;
/// console 默认 / 上限：一般只需看最近几十条，`error` 过滤后往往只剩几条
const DEFAULT_CONSOLE_LIMIT: usize = 100;
const MAX_CONSOLE_LIMIT: usize = 300;

/// 名字是否归这里管（桥靠它决定「先试 app 工具，再落到数据库工具」）。
///
/// 必须与 `cogito_core::tools::is_host_tool` 是同一集合。
pub fn owns(name: &str) -> bool {
    browser_catalog::owns(name)
        || terminal_catalog::owns(name)
        || agents_catalog::owns(name)
        || goal_catalog::owns(name)
        || tasks_catalog::owns(name)
}

/// 执行；`None` 表示不认识这个名字。
///
/// `session` 是发起方会话 id（桥从 `x-cogito-session` 解出来的）：子 agent 的深度
/// 只能由它推，模型在参数里写什么 `depth` 都不作数。
pub async fn call(
    app: &AppHandle,
    name: &str,
    arguments: &Value,
    session: Option<&str>,
) -> Option<Result<Value, String>> {
    let outcome = match name {
        browser_catalog::OPEN => open(app, arguments).await,
        browser_catalog::CLOSE => close(app, arguments).await,
        browser_catalog::TABS => browser_tabs(app),
        browser_catalog::READ => read(app, arguments).await,
        browser_catalog::ACT => act(app, arguments).await,
        browser_catalog::WAIT => wait(app, arguments).await,
        browser_catalog::SCREENSHOT => screenshot(app, arguments).await,
        browser_catalog::NETWORK => network_list(app, arguments).await,
        browser_catalog::CONSOLE => console_list(app, arguments).await,
        browser_catalog::INTERCEPT => intercept_rules(app, arguments).await,
        browser_catalog::DEVICE => device(app, arguments).await,
        terminal_catalog::RUN => terminal_run(app, arguments, session).await,
        terminal_catalog::READ => terminal_read(app, arguments, session),
        terminal_catalog::WRITE => terminal_write(app, arguments, session).await,
        terminal_catalog::LIST => terminal_list(app),
        agents_catalog::SPAWN => agent_spawn(app, arguments, session).await,
        agents_catalog::WAIT => agent_wait(arguments).await,
        agents_catalog::RESULT => agent_result(arguments),
        agents_catalog::CANCEL => agent_cancel(app, arguments).await,
        goal_catalog::GET => goal_get(app, session).await,
        goal_catalog::UPDATE => goal_update(app, arguments, session).await,
        tasks_catalog::TODO_WRITE => todo_write(app, arguments, session).await,
        tasks_catalog::PLAN_WRITE => plan_write(app, arguments, session).await,
        _ => return None,
    };
    Some(outcome)
}

/// 文本参数；空串按"没传"处理，避免把 `""` 当成合法地址
fn text_arg<'a>(arguments: &'a Value, key: &str) -> Option<&'a str> {
    arguments
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
}

/// 多个别名里取第一个非空文本。
///
/// 模型会按它熟悉的概念写 key：ACP 叫 `sessionId`、`tail -n` 叫 `lines`。
/// 只报「缺少 id」会让它换个猜法重试 —— 别名归一比让它猜便宜得多。
fn pick_arg<'a>(arguments: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| text_arg(arguments, key))
}

/// 发起方会话 → 「它最近一次 `cogito_terminal_run` 的终端 id」。
///
/// 为什么要记：模型调 `cogito_terminal_read` 时手里往往只有一个会话（`x-cogito-session`），
/// 没有 tab id。要求它先去 `cogito_terminal_list` 再读，就多一步、多一次失败机会。
fn last_terminals() -> &'static Mutex<HashMap<String, String>> {
    static MAP: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remember_session_terminal(session: Option<&str>, id: &str) {
    let Some(session) = session.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    match last_terminals().lock() {
        Ok(mut map) => {
            map.insert(session.to_string(), id.to_string());
        }
        Err(error) => log::warn!("终端会话表锁已污染，跳过记录: {error}"),
    }
}

fn find_session_terminal(session: Option<&str>) -> Option<String> {
    let session = session?.trim();
    if session.is_empty() {
        return None;
    }
    match last_terminals().lock() {
        Ok(map) => map.get(session).cloned(),
        Err(error) => {
            log::warn!("终端会话表锁已污染，按没有记录处理: {error}");
            None
        }
    }
}

/// 单次 `cogito_terminal_run` 回给模型的输出上限（字符）。
///
/// 构建/测试日志动耢几十万字符，原样回传等于把整份日志塞进上下文；只保留末尾
/// （报错通常在那里），需要更早的内容让模型用 `cogito_terminal_read` 带 `maxChars` 续读。
const MAX_RUN_OUTPUT_CHARS: usize = 12_000;

/// 输出首行带定位：调用方 `slice(-N)` 或只读 `output` 时，id 也不会被截掉
fn decorate_terminal_output(mut value: Value, with_cwd: bool, max_chars: Option<usize>) -> Value {
    let Some(record) = value.as_object_mut() else {
        return value;
    };
    let id = record
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let raw_output = record
        .get("output")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let total_chars = raw_output.chars().count();
    let (output, truncated) = match max_chars {
        Some(limit) if total_chars > limit => (
            raw_output
                .chars()
                .skip(total_chars - limit)
                .collect::<String>(),
            true,
        ),
        _ => (raw_output, false),
    };
    let header = if with_cwd {
        let cwd = record
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let is_running = record
            .get("isRunning")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        format!("[terminal id={id} cwd={cwd} isRunning={is_running}]")
    } else {
        format!("[terminal id={id}]")
    };
    record.insert(
        "output".to_string(),
        Value::String(format!("{header}\n{output}")),
    );
    if truncated {
        record.insert("truncated".to_string(), Value::Bool(true));
        record.insert("outputChars".to_string(), json!(total_chars));
        record.insert(
            "hint".to_string(),
            json!("输出过长，只保留了末尾部分；需要更早的内容用 cogito_terminal_read 带 maxChars / lines"),
        );
    }
    value
}

/// 终端定位缺失时的提示：带正确参数名与已知候选，让模型下一轮能自纠
fn missing_terminal_hint(app: &AppHandle) -> String {
    let mut ids: Vec<String> = Vec::new();
    if let Ok(Value::Array(rows)) = terminal_list(app) {
        for row in rows {
            if let Some(id) = row.get("id").and_then(Value::as_str) {
                ids.push(id.to_string());
            }
        }
    }
    let base = "缺少终端定位：`id` 是终端会话 id（**不是** `sessionId`），也可传 `cwd`（绝对路径，同目录复用同一个 tab）";
    if ids.is_empty() {
        format!("{base}；当前没有打开的终端，先用 cogito_terminal_run 跑一条命令")
    } else {
        format!("{base}；当前打开的终端：{}", ids.join(" / "))
    }
}

/// `tab` 省略（或写 `active`）时取当前活动标签页
///
/// 恢复出来但还没加载的标签在这里被物化：agent 不需要先等用户点一下 tab。
/// 物化放 `spawn_blocking`：`add_child` 内部 `rx.recv()` 阻塞等主线程，直接跑在
/// async worker 上会占住 tokio 线程（并发工具调用时把 runtime 排满，其它 async 命令
/// 全部排队 —— 和「主线程死锁」同一族，只是不致命）。
async fn resolve_label(app: &AppHandle, arguments: &Value) -> Result<String, String> {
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

async fn open(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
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

async fn read(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    forward_to_page_host(app, browser_catalog::READ, arguments, &label).await
}

/// 关闭标签页。`tab` 省略时关当前活动的那个。
///
/// 同步调用 `lifecycle::close` 是安全的：它内部只有 `webview.close()` 这类
/// `send_user_message`（不阻塞），会阻塞主线程的只有 `add_child`。
async fn close(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    let state = app.state::<BrowserState>();
    lifecycle::close(app, state.inner(), &label)?;
    Ok(json!({ "closed": label }))
}

/// 列出所有标签页。
///
/// 模型的上下文里不保留 label，重启 / 换会话后必须有个只读入口把它找回来；
/// `loaded=false` 的条目是上次会话恢复出来、还没建页面的，其余工具会自动物化。
fn browser_tabs(app: &AppHandle) -> Result<Value, String> {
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

/// 页面读写等待交给 agentd 里的 Playwright 执行。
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

async fn wait(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    forward_to_page_host(app, browser_catalog::WAIT, arguments, &label).await
}

async fn act(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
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

async fn screenshot(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let label = resolve_label(app, arguments).await?;
    // 给模型看：JPEG 体积只有 PNG 的几分之一，判断样式/布局够用。
    // fullPage 默认关：整页长图既贵，又有 Chromium 在底部重复顶部的问题。
    let full_page = arguments
        .get("fullPage")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    capture::screenshot(app, &label, Some("jpeg"), full_page).await
}

async fn network_list(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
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
async fn console_list(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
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

async fn terminal_run(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let command = text_arg(arguments, "command")
        .ok_or_else(|| "缺少 command".to_string())?
        .to_string();
    let cwd = text_arg(arguments, "cwd").map(str::to_string);
    let quiet_ms = arguments.get("quietMs").and_then(Value::as_u64);
    let timeout_ms = arguments.get("timeoutMs").and_then(Value::as_u64);
    // 作用域（线程 id）：给了就落到 `agent:<cwd>#<scope>`，两个线程在同目录跑命令
    // 时不再共用同一个 PTY；不给退化为旧的 `agent:<cwd>`（兼容旧调用方）。
    let scope = text_arg(arguments, "scope").map(str::to_string);

    let state = app.state::<TerminalHub>();
    let run = crate::utils::terminal::terminal_run(
        app.clone(),
        state,
        command,
        cwd,
        None,
        scope,
        quiet_ms,
        timeout_ms,
    )
    .await?;
    remember_session_terminal(session, &run.id);
    let value =
        serde_json::to_value(run).map_err(|error| format!("终端结果不可序列化：{error}"))?;
    Ok(decorate_terminal_output(
        value,
        true,
        Some(MAX_RUN_OUTPUT_CHARS),
    ))
}

fn terminal_read(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let id = match pick_arg(arguments, &["id", "sessionId", "session_id", "session"]) {
        Some(id) => id.to_string(),
        None => match pick_arg(arguments, &["cwd", "workdir", "dir"]) {
            Some(cwd) => resolve_agent_session_scoped(cwd, text_arg(arguments, "scope"))?,
            // 什么都没传：读「本会话最近一次跑命令的那个终端」，这是模型最常见的意图
            None => find_session_terminal(session).ok_or_else(|| missing_terminal_hint(app))?,
        },
    };
    let max_chars = arguments
        .get("maxChars")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        // 模型常按 `tail -n` 传 `lines`：粗折算成字符（每行约 200）
        .or_else(|| {
            arguments
                .get("lines")
                .and_then(Value::as_u64)
                .map(|value| (value as usize).saturating_mul(200))
        });

    let state = app.state::<TerminalHub>();
    let read = crate::utils::terminal::terminal_read(state, id, max_chars)?;
    let value =
        serde_json::to_value(read).map_err(|error| format!("终端输出不可序列化：{error}"))?;
    Ok(decorate_terminal_output(value, false, None))
}

async fn terminal_write(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    // 允许纯空白（例如只发换行）；缺字段才报错
    let data = arguments
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少 data".to_string())?;
    let id = match pick_arg(arguments, &["id", "sessionId", "session_id", "session"]) {
        Some(id) => id.to_string(),
        None => match pick_arg(arguments, &["cwd", "workdir", "dir"]) {
            Some(cwd) => resolve_agent_session_scoped(cwd, text_arg(arguments, "scope"))?,
            None => find_session_terminal(session).ok_or_else(|| missing_terminal_hint(app))?,
        },
    };
    let state = app.state::<TerminalHub>();
    // 只写不等是「交互输入」的语义；但 agent 拿它跑命令时，回执里只有字节数，命令报错
    // 看起来和成功一样。`quietMs` 让它在写完后把这段输出与 isRunning 一起回。
    let quiet_ms = arguments.get("quietMs").and_then(Value::as_u64);
    match quiet_ms {
        Some(quiet_ms) => {
            let timeout_ms = arguments
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(30_000);
            let (output, is_running, elapsed_ms) = crate::utils::terminal::write_and_wait(
                state.inner(),
                &id,
                data.as_bytes(),
                quiet_ms,
                timeout_ms,
            )
            .await?;
            Ok(json!({
                "id": id,
                "bytes": data.len(),
                "output": format!("[terminal id={id}]\n{output}"),
                "isRunning": is_running,
                "elapsedMs": elapsed_ms,
                "hint": if is_running {
                    TERMINAL_STILL_RUNNING_HINT
                } else {
                    TERMINAL_OUTPUT_HINT
                }
            }))
        }
        None => {
            crate::utils::terminal::write_session(state.inner(), &id, data.as_bytes())?;
            Ok(json!({
                "id": id,
                "bytes": data.len(),
                "hint": TERMINAL_WRITE_ONLY_HINT
            }))
        }
    }
}

/// 写了但没等：回执里没有任何「命令成功了吗」的信号，必须说清楚。
const TERMINAL_WRITE_ONLY_HINT: &str = "写入只代表文本进了终端，**不代表命令成功**：要结果用 cogito_terminal_read 续读，\
     或直接给 quietMs 让它写完把输出读回来（跑命令优先用 cogito_terminal_run）";
const TERMINAL_OUTPUT_HINT: &str = "quietMs 内已安静，输出即这段命令的结果";
const TERMINAL_STILL_RUNNING_HINT: &str =
    "仍在输出（未安静）：用 cogito_terminal_read 续读，别当成已完成";

/// 设备模拟：`preset` 或 `width + height (+ dpr/mobile/userAgent)`，`off=true` 复原。
///
/// 返回页面自报的视口（innerWidth / dpr / pointerCoarse），agent 才能确认真的生效
/// 而不是「命令发了但被 WebView2 吞了」。
async fn device(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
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
fn estimate_fit(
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

fn terminal_list(app: &AppHandle) -> Result<Value, String> {
    let state = app.state::<TerminalHub>();
    let sessions = crate::utils::terminal::terminal_list(state)?;
    serde_json::to_value(sessions).map_err(|error| format!("终端会话不可序列化：{error}"))
}

async fn intercept_rules(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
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

/// 子任务（S10）：登记 + 派给渲染进程，立刻返回 jobID。
///
/// 派不出去（没有窗口 / emit 失败）就把任务标成失败并直接报错 —— 让模型马上知道
/// 「这条路上没人接活」，而不是等一个永远不动的 `queued`。
async fn agent_spawn(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let request = agents_catalog::spawn_request(arguments, session)?;
    let job = agents_catalog::shared().spawn(request)?;
    let payload = json!({
        "jobID": job.id,
        "depth": job.depth,
        "title": job.title,
        "prompt": arguments.get("prompt").and_then(Value::as_str).unwrap_or_default(),
        "cwd": job.cwd,
        // 渲染进程按它解析父会话的 provider / model / workspace —— 子任务不提权
        "parentSession": job.parent_session,
        "provider": job.provider,
        "model": job.model
    });
    if let Err(error) = app.emit(SUBAGENT_EVENT, &payload) {
        let _ = agents_catalog::shared().settle(agents_catalog::Report {
            job_id: job.id.clone(),
            ok: false,
            summary: None,
            error: Some(format!("子任务派发失败：{error}")),
            session_id: None,
            cancelled: false,
        });
        return Err(format!("子任务派发失败：{error}"));
    }
    Ok(json!({
        "jobID": job.id,
        "status": job.status,
        "depth": job.depth,
        "title": job.title,
        "hint": "用 cogito_agent_wait 等它收尾；wait 超时只是「还没完」，不是失败"
    }))
}

/// 取消一个还没收尾的子任务。
///
/// 台账先钉成 `cancelled`（之后子任务再报结果也翻不了案），再通知渲染进程把那个子会话
/// 停掉——顺序反过来会出现「会话已停、台账还在 running」的空等。
async fn agent_cancel(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let job_id = text_arg(arguments, "jobID")
        .ok_or_else(|| "cancel: 缺少 jobID".to_string())?
        .to_string();
    let reason = text_arg(arguments, "reason");
    let job = agents_catalog::shared().cancel(&job_id, reason)?;
    if let Some(session_id) = job.session_id.as_deref() {
        // 子会话可能还没起来（queued）或已经不在了：发不出去不算失败，台账已取消
        let _ = app.emit(
            SUBAGENT_CANCEL_EVENT,
            json!({ "jobID": job.id, "sessionID": session_id }),
        );
    }
    Ok(json!({
        "jobID": job.id,
        "status": job.status,
        "error": job.error,
        "hint": "已取消；子会话会在下一次工具回调前中止。若它其实已经收尾，本次不做任何改动"
    }))
}

/// 等子任务收尾。轮询足够：状态机在 core 里是同步的，这里只负责「等」与超时。
async fn agent_wait(arguments: &Value) -> Result<Value, String> {
    let job_id = text_arg(arguments, "jobID")
        .ok_or_else(|| "wait: 缺少 jobID".to_string())?
        .to_string();
    let timeout = agents_catalog::clamp_wait_ms(arguments.get("timeoutMs").and_then(Value::as_u64));
    let board = agents_catalog::shared();
    let started = std::time::Instant::now();
    let deadline = started + std::time::Duration::from_millis(timeout);
    loop {
        let job = match board.view(&job_id) {
            Ok(job) => job,
            Err(_) => {
                return Ok(json!({
                    "jobID": job_id,
                    "status": "unknown",
                    "waitedMs": started.elapsed().as_millis() as u64,
                    "hint": "没有这个 jobID：可能拼错，或任务板在进程重启后清空"
                }));
            }
        };
        let active = matches!(
            job.status,
            agents_catalog::Status::Queued | agents_catalog::Status::Running
        );
        if !active {
            return Ok(json!({
                "jobID": job.id,
                "status": job.status,
                "depth": job.depth,
                "waitedMs": started.elapsed().as_millis() as u64,
                "sessionID": job.session_id,
                "awaitingApproval": job.awaiting_approval,
                "summary": job.summary,
                "summaryTruncated": job.summary_truncated,
                "summaryHint": agents_catalog::summary_hint(job.summary_truncated),
                "error": job.error
            }));
        }
        if std::time::Instant::now() >= deadline {
            return Ok(json!({
                "jobID": job.id,
                "status": job.status,
                "timedOut": true,
                "awaitingApproval": job.awaiting_approval,
                "waitedMs": started.elapsed().as_millis() as u64,
                "hint": if job.awaiting_approval {
                    "子任务正卡在等用户的工具审批（写盘会走父会话档位）：不要重试 spawn，\
                     提醒用户在子任务视图里点掉那张卡，然后再 wait"
                } else {
                    "还没收尾：再 wait 一次，或先做别的"
                }
            }));
        }
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    }
}

/// 取结果（不阻塞）：没收尾就返回当前状态。
fn agent_result(arguments: &Value) -> Result<Value, String> {
    let job_id = text_arg(arguments, "jobID")
        .ok_or_else(|| "result: 缺少 jobID".to_string())?
        .to_string();
    let job = match agents_catalog::shared().view(&job_id) {
        Ok(job) => job,
        Err(_) => {
            return Ok(json!({
                "jobID": job_id,
                "status": "unknown",
                "hint": "没有这个 jobID：可能拼错，或任务板在进程重启后清空"
            }));
        }
    };
    Ok(json!({
        "jobID": job.id,
        "status": job.status,
        "depth": job.depth,
        "title": job.title,
        "sessionID": job.session_id,
        "awaitingApproval": job.awaiting_approval,
        "summary": job.summary,
        "summaryTruncated": job.summary_truncated,
        "summaryHint": agents_catalog::summary_hint(job.summary_truncated),
        "error": job.error
    }))
}

// ── 目标状态工具（调 agentd） ────────────────────────────────────────────────
//
// `cogito_goal_update` / `cogito_goal_get` 的状态真源在 agentd：这里只做
// 「会话头 → threadID → agentd `/threads/:id/goal`」的转发。模型不能伪造 threadID，
// 它只能决定 complete / blocked / paused 与理由。

fn goal_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap_or_else(|error| {
                log::warn!("构建 agentd 目标客户端失败，回退默认客户端: {error}");
                reqwest::Client::new()
            })
    })
}

/// `x-cogito-session` 形如 `goose-acp:<threadID>`；去掉前缀就是 agentd 的线程 id。
fn session_thread_id(session: Option<&str>) -> Result<String, String> {
    let raw = session
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "状态工具缺少会话绑定：只能由 agent 会话调用".to_string())?;
    let thread = super::session_thread_key(raw);
    if thread.is_empty() {
        return Err("状态工具的会话绑定为空".to_string());
    }
    Ok(thread.to_string())
}

fn thread_endpoint(
    app: &AppHandle,
    thread: &str,
    tail: &str,
) -> Result<(reqwest::Url, String), String> {
    let endpoint = app
        .try_state::<AgentdState>()
        .and_then(|state| state.endpoint())
        .ok_or_else(|| format!("agentd 未就绪，无法访问 /threads/:id/{tail}"))?;
    let base = endpoint.base_url.trim_end_matches('/');
    let mut url = reqwest::Url::parse(&format!("{base}/threads"))
        .map_err(|error| format!("agentd 地址不合法：{error}"))?;
    url.path_segments_mut()
        .map_err(|_| "agentd 地址不支持路径分段".to_string())?
        .push(thread)
        .push(tail);
    Ok((url, endpoint.token))
}

fn goal_endpoint(app: &AppHandle, thread: &str) -> Result<(reqwest::Url, String), String> {
    thread_endpoint(app, thread, "goal")
}

fn task_endpoint(app: &AppHandle, thread: &str) -> Result<(reqwest::Url, String), String> {
    thread_endpoint(app, thread, "tasks")
}

async fn read_agentd_json(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取 agentd 响应失败：{error}"))?;
    if !status.is_success() {
        return Err(format!("agentd 返回 {status}：{}", text.trim()));
    }
    serde_json::from_str(&text).map_err(|error| format!("agentd 响应不是合法 JSON：{error}"))
}

async fn goal_get(app: &AppHandle, session: Option<&str>) -> Result<Value, String> {
    let thread = session_thread_id(session)?;
    let (url, token) = goal_endpoint(app, &thread)?;
    let response = goal_client()
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("读取目标失败：{error}"))?;
    read_agentd_json(response).await
}

async fn goal_update(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let status = text_arg(arguments, "status")
        .ok_or_else(|| "缺少 status（complete / blocked / paused）".to_string())?;
    if !matches!(status, "complete" | "blocked" | "paused") {
        return Err("status 只能是 complete / blocked / paused".to_string());
    }
    let thread = session_thread_id(session)?;
    let (url, token) = goal_endpoint(app, &thread)?;
    let mut body = json!({ "action": "transition", "status": status });
    if let Some(summary) = text_arg(arguments, "summary") {
        body["reason"] = json!(summary);
    }
    let response = goal_client()
        .post(url)
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("更新目标失败：{error}"))?;
    let snapshot = read_agentd_json(response).await?;
    Ok(json!({
        "goal": snapshot.get("goal").cloned().unwrap_or(Value::Null),
        "tasks": snapshot.get("tasks").cloned().unwrap_or_else(|| json!([]))
    }))
}

// ── 任务状态工具（todo / plan，调 agentd） ──────────────────────────────────
//
// 真源在 agentd 的 `task_state`：这里做「会话头 → threadID → 读当前状态 → 合并 → 整份写回」。
// 合并而不是让模型每次重发全份，是因为模型很容易漏掉 objective 或另一类清单。

async fn read_task_state(app: &AppHandle, session: Option<&str>) -> Result<Value, String> {
    let thread = session_thread_id(session)?;
    let (url, token) = task_endpoint(app, &thread)?;
    let response = goal_client()
        .get(url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("读取任务状态失败：{error}"))?;
    let envelope = read_agentd_json(response).await?;
    Ok(envelope.get("state").cloned().unwrap_or(Value::Null))
}

async fn write_task_state(
    app: &AppHandle,
    session: Option<&str>,
    state: Value,
) -> Result<Value, String> {
    let thread = session_thread_id(session)?;
    let (url, token) = task_endpoint(app, &thread)?;
    let response = goal_client()
        .post(url)
        .bearer_auth(token)
        .json(&json!({ "action": "write", "state": state }))
        .send()
        .await
        .map_err(|error| format!("写入任务状态失败：{error}"))?;
    let envelope = read_agentd_json(response).await?;
    let saved = envelope.get("state").cloned().unwrap_or(Value::Null);
    Ok(json!({
        "state": saved,
        "todos": saved.get("todos").and_then(Value::as_array).map_or(0, Vec::len),
        "steps": saved.pointer("/plan/steps").and_then(Value::as_array).map_or(0, Vec::len),
        "hint": "已更新；从现在起每轮都会随系统提示注入。"
    }))
}

fn to_read_state_object(current: &Value) -> serde_json::Map<String, Value> {
    current.as_object().cloned().unwrap_or_default()
}

async fn todo_write(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let todos = arguments
        .get("todos")
        .and_then(Value::as_array)
        .ok_or_else(|| "缺少 todos（数组）".to_string())?;
    let mut state = to_read_state_object(&read_task_state(app, session).await?);
    if let Some(objective) = text_arg(arguments, "objective") {
        state.insert("objective".into(), json!(objective));
    }
    if let Some(status) = text_arg(arguments, "status") {
        if !matches!(status, "idle" | "running" | "done" | "blocked") {
            return Err("status 只能是 idle / running / done / blocked".to_string());
        }
        state.insert("status".into(), json!(status));
    }
    let mut items = Vec::with_capacity(todos.len());
    for (index, raw) in todos.iter().enumerate() {
        let content = raw
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if content.is_empty() {
            return Err(format!("第 {} 项待办缺少 content", index + 1));
        }
        let id = raw
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map_or_else(|| format!("t{}", index + 1), str::to_string);
        let status = raw
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending");
        if !matches!(status, "pending" | "in_progress" | "completed") {
            return Err(format!("第 {} 项待办状态不合法：{status}", index + 1));
        }
        items.push(json!({ "id": id, "content": content, "status": status }));
    }
    state.insert("todos".into(), Value::Array(items));
    write_task_state(app, session, Value::Object(state)).await
}

async fn plan_write(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let steps = arguments
        .get("steps")
        .and_then(Value::as_array)
        .ok_or_else(|| "缺少 steps（数组）".to_string())?;
    let mut state = to_read_state_object(&read_task_state(app, session).await?);
    let mut items = Vec::with_capacity(steps.len());
    for (index, raw) in steps.iter().enumerate() {
        let title = raw
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if title.is_empty() {
            return Err(format!("第 {} 步缺少 title", index + 1));
        }
        let id = raw
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map_or_else(|| format!("s{}", index + 1), str::to_string);
        let status = raw
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending");
        if !matches!(status, "pending" | "in_progress" | "completed" | "skipped") {
            return Err(format!("第 {} 步状态不合法：{status}", index + 1));
        }
        items.push(json!({ "id": id, "title": title, "status": status }));
    }
    let title = text_arg(arguments, "title").unwrap_or("");
    state.insert("plan".into(), json!({ "title": title, "steps": items }));
    write_task_state(app, session, Value::Object(state)).await
}

#[cfg(test)]
mod spec {
    use super::*;

    #[test]
    fn pick_arg_accepts_model_aliases() {
        let arguments = json!({ "sessionId": "agent:D:\\\\work", "lines": 120 });
        assert_eq!(
            pick_arg(&arguments, &["id", "sessionId", "session_id", "session"]),
            Some("agent:D:\\\\work")
        );
        // 显式 id 优先于别名
        let both = json!({ "id": "agent:a", "sessionId": "agent:b" });
        assert_eq!(pick_arg(&both, &["id", "sessionId"]), Some("agent:a"));
        // 空串按「没传」处理
        let blank = json!({ "id": "  " });
        assert_eq!(pick_arg(&blank, &["id"]), None);
    }

    #[test]
    fn session_terminal_remembers_last_run() {
        let session = "goose-acp:test-session";
        remember_session_terminal(Some(session), "agent:D:\\\\work");
        assert_eq!(
            find_session_terminal(Some(session)),
            Some("agent:D:\\\\work".to_string())
        );
        // 别的会话互不串台；空会话不写也不读
        assert_eq!(find_session_terminal(Some("goose-acp:other")), None);
        remember_session_terminal(None, "agent:ignored");
        assert_eq!(find_session_terminal(None), None);
    }

    #[test]
    fn decorate_adds_locator_header() {
        let value = json!({
            "id": "agent:D:\\\\work",
            "cwd": "D:\\\\work",
            "output": "done",
            "isRunning": true
        });
        let decorated = decorate_terminal_output(value, true, None);
        let output = decorated
            .get("output")
            .and_then(Value::as_str)
            .unwrap_or("");
        assert!(output.starts_with("[terminal id=agent:D:\\\\work cwd=D:\\\\work isRunning=true]"));
        assert!(output.ends_with("done"));
    }

    #[test]
    fn decorate_keeps_only_the_tail_when_run_output_is_too_long() {
        let value = json!({
            "id": "agent:D:\\\\work",
            "cwd": "D:\\\\work",
            "output": format!("{}TAIL", "x".repeat(20)),
            "isRunning": false
        });
        let decorated = decorate_terminal_output(value, true, Some(4));
        let output = decorated
            .get("output")
            .and_then(Value::as_str)
            .unwrap_or("");
        // 定位头始终在，正文只保留末尾 4 个字符
        assert!(output.starts_with("[terminal id=agent:D:\\\\work"));
        assert!(output.ends_with("TAIL"));
        assert_eq!(
            decorated.get("truncated").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            decorated.get("outputChars").and_then(Value::as_u64),
            Some(24)
        );
        assert!(decorated.get("hint").and_then(Value::as_str).is_some());
    }

    #[test]
    fn goal_session_strips_goose_acp_prefix() {
        assert_eq!(session_thread_id(Some("goose-acp:th-1")).unwrap(), "th-1");
        // 没有前缀也接受：扩展 / 旧调用方可能直接给 threadID
        assert_eq!(session_thread_id(Some("th-2")).unwrap(), "th-2");
        assert!(session_thread_id(None).is_err());
        assert!(session_thread_id(Some("goose-acp:   ")).is_err());
    }

    /// 宿主工具名与 `dispatch` 的宿主分支是同一集合（core 不能反过来依赖 tauri）。
    #[test]
    fn owns_matches_host_tool_dispatch_set() {
        let specs = cogito_core::tools::catalog();
        assert!(specs.len() > 5, "工具目录不该是空的");
        for spec in &specs {
            assert_eq!(
                owns(&spec.name),
                cogito_core::tools::is_host_tool(&spec.name),
                "{} 在 app 与 dispatch 的宿主集合不一致",
                spec.name
            );
        }
        assert!(!owns("cogito_nope"));
        assert!(!cogito_core::tools::is_host_tool("cogito_nope"));
    }
}
