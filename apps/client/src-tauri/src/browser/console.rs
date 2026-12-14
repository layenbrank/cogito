//! 浏览器控制台记录：订阅 `Runtime.consoleAPICalled` / `Runtime.exceptionThrown`。
//!
//! 页面 JS 报错（路由 404 的真实原因、未捕获异常）以前完全看不见 —— 只能盯着
//! network 的状态码猜。这里把 console 输出与未捕获异常按 tab 收成环形缓冲，
//! 由 `cogito_browser_console` 读。
//!
//! 与 `network.rs` 同构：先订阅、后 `Runtime.enable`。顺序不能反 ——
//! enable 一执行事件就开始推送，订阅晚一步就丢掉最早那批（往往正是报错的那批）。

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use serde_json::{Value, json};
use tauri::AppHandle;

use super::cdp;
use super::cdp_events::{self, EventSink};

/// 每个 tab 最多留多少条：够回看一次完整交互，又不至于吃内存
const MAX_ENTRIES: usize = 300;

/// 单条文本上限（多个参数拼起来可能很长，对象还会带 description）
const MAX_TEXT_CHARS: usize = 2_000;

/// 一条 console 记录
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleEntry {
    /// `log` / `warning` / `error` / `info` / `debug` / `exception`
    pub level: String,
    pub text: String,
    /// 异常或调用点所在的脚本地址；`console.log` 常常为空
    pub url: Option<String>,
    /// 行号（CDP 是 0-based，这里已 +1 方便对照源码）
    pub line: Option<i64>,
    /// 页面单调时钟（秒），只用于排序参考
    pub timestamp: f64,
}

#[derive(Default)]
struct ConsoleLog {
    entries: HashMap<String, Vec<ConsoleEntry>>,
    subscribed: HashSet<String>,
}

fn log() -> &'static Mutex<ConsoleLog> {
    static LOG: OnceLock<Mutex<ConsoleLog>> = OnceLock::new();
    LOG.get_or_init(Mutex::default)
}

fn with_log<T>(action: impl FnOnce(&mut ConsoleLog) -> T) -> T {
    let mut guard = log()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    action(&mut guard)
}

fn truncate(text: &str) -> String {
    if text.chars().count() <= MAX_TEXT_CHARS {
        return text.to_string();
    }
    let cut: String = text.chars().take(MAX_TEXT_CHARS).collect();
    format!("{cut}…[truncated]")
}

/// 给这个 tab 打开控制台记录：**先订阅、后 `Runtime.enable`**。
pub fn install(app: &AppHandle, label: &str) {
    let already = with_log(|log| log.subscribed.contains(label));
    if already {
        return;
    }

    let handle = app.clone();
    let owner = label.to_string();
    tauri::async_runtime::spawn(async move {
        let mut subscribed = true;
        for event in ["Runtime.consoleAPICalled", "Runtime.exceptionThrown"] {
            let tab = owner.clone();
            let name = event;
            let sink: EventSink = std::sync::Arc::new(move |payload: &str| {
                record(&tab, name, payload);
            });
            if let Err(error) = cdp_events::subscribe(&handle, &owner, event, sink) {
                log::warn!("browser: 订阅 {event} 失败（{owner}）: {error}");
                subscribed = false;
            }
        }
        if !subscribed {
            return;
        }
        if let Err(error) = cdp::call(&handle, &owner, "Runtime.enable", json!({})).await {
            log::warn!("browser: Runtime.enable 失败（{owner}）: {error}");
            return;
        }
        with_log(|log| log.subscribed.insert(owner));
    });
}

/// `console.log` 的多个参数拼成一段可读文本
fn render_args(args: Option<&Value>) -> String {
    let Some(items) = args.and_then(Value::as_array) else {
        return String::new();
    };
    let mut parts: Vec<String> = Vec::with_capacity(items.len());
    for item in items {
        let text = if let Some(value) = item.get("value") {
            match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            }
        } else if let Some(description) = item.get("description").and_then(Value::as_str) {
            // 对象 / Error 只有 description（`Object`、`TypeError: x is not a function`）
            description.to_string()
        } else if let Some(kind) = item.get("type").and_then(Value::as_str) {
            format!("[{kind}]")
        } else {
            String::new()
        };
        if !text.is_empty() {
            parts.push(text);
        }
    }
    truncate(&parts.join(" "))
}

/// 事件分发
fn record(tab: &str, event: &str, payload: &str) {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    let timestamp = value
        .get("timestamp")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);

    let entry = match event {
        "Runtime.consoleAPICalled" => {
            let level = value
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("log")
                .to_string();
            // 第一条 callFrame 就是 console.xxx 的调用点
            let frame = value
                .get("stackTrace")
                .and_then(|trace| trace.get("callFrames"))
                .and_then(Value::as_array)
                .and_then(|frames| frames.first());
            ConsoleEntry {
                level,
                text: render_args(value.get("args")),
                url: frame
                    .and_then(|frame| frame.get("url"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                line: frame
                    .and_then(|frame| frame.get("lineNumber"))
                    .and_then(Value::as_i64)
                    .map(|line| line + 1),
                timestamp,
            }
        }
        "Runtime.exceptionThrown" => {
            let details = value.get("exceptionDetails");
            let text = details
                .and_then(|details| details.get("exception"))
                .and_then(|exception| exception.get("description"))
                .and_then(Value::as_str)
                .or_else(|| {
                    details
                        .and_then(|details| details.get("text"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("未捕获异常");
            ConsoleEntry {
                level: "exception".to_string(),
                text: truncate(text),
                url: details
                    .and_then(|details| details.get("url"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                line: details
                    .and_then(|details| details.get("lineNumber"))
                    .and_then(Value::as_i64)
                    .map(|line| line + 1),
                timestamp,
            }
        }
        _ => return,
    };

    with_log(|log| {
        let bucket = log.entries.entry(tab.to_string()).or_default();
        if bucket.len() >= MAX_ENTRIES {
            bucket.remove(0);
        }
        bucket.push(entry);
    });
}

/// 查询：最新的在前。`level` 可只看某一档（`error` 常用来快速定位报错）。
#[must_use]
pub fn list(tab: &str, level: Option<&str>, limit: usize) -> Vec<ConsoleEntry> {
    with_log(|log| {
        let Some(bucket) = log.entries.get(tab) else {
            return Vec::new();
        };
        bucket
            .iter()
            .rev()
            .filter(|entry| match level {
                Some(needle) if !needle.is_empty() => entry.level == needle,
                _ => true,
            })
            .take(limit)
            .cloned()
            .collect()
    })
}

/// 有多少条 `error` / `exception`：`cogito_browser_console` 的摘要行用它，
/// 也方便 agent 一次调用就知道「这页有没有报错」，不必翻全表。
#[must_use]
pub fn error_count(tab: &str) -> usize {
    with_log(|log| {
        log.entries.get(tab).map_or(0, |bucket| {
            bucket
                .iter()
                .filter(|entry| entry.level == "error" || entry.level == "exception")
                .count()
        })
    })
}

/// 清空某个 tab 的记录（webview 关闭时调用，避免 label 复用后串数据）
pub fn forget(tab: &str) {
    with_log(|log| {
        log.entries.remove(tab);
        log.subscribed.remove(tab);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_multiple_console_args_and_descriptions() {
        let payload = json!({
            "type": "error",
            "timestamp": 12.0,
            "args": [
                { "type": "string", "value": "请求失败" },
                { "type": "object", "description": "TypeError: x is not a function" },
                { "type": "number", "value": 404 }
            ],
            "stackTrace": {
                "callFrames": [{ "url": "https://a.test/app.js", "lineNumber": 41 }]
            }
        })
        .to_string();
        let tab = "unit-test-console-args";
        forget(tab);
        record(tab, "Runtime.consoleAPICalled", &payload);

        let entries = list(tab, None, 10);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].level, "error");
        assert_eq!(
            entries[0].text,
            "请求失败 TypeError: x is not a function 404"
        );
        assert_eq!(entries[0].url.as_deref(), Some("https://a.test/app.js"));
        // CDP 的行号是 0-based，对外 +1
        assert_eq!(entries[0].line, Some(42));
        forget(tab);
    }

    #[test]
    fn records_uncaught_exception_with_line() {
        let payload = json!({
            "timestamp": 5.0,
            "exceptionDetails": {
                "text": "Uncaught",
                "url": "https://a.test/main.js",
                "lineNumber": 9,
                "exception": { "description": "ReferenceError: foo is not defined" }
            }
        })
        .to_string();
        let tab = "unit-test-console-exception";
        forget(tab);
        record(tab, "Runtime.exceptionThrown", &payload);

        let entries = list(tab, None, 10);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].level, "exception");
        assert_eq!(entries[0].text, "ReferenceError: foo is not defined");
        assert_eq!(entries[0].line, Some(10));
        assert_eq!(error_count(tab), 1);
        forget(tab);
    }

    #[test]
    fn filters_by_level_and_returns_newest_first() {
        let tab = "unit-test-console-level";
        forget(tab);
        for (index, level) in ["log", "warning", "error"].iter().enumerate() {
            let payload = json!({
                "type": level,
                "timestamp": index as f64,
                "args": [{ "type": "string", "value": format!("m{index}") }]
            })
            .to_string();
            record(tab, "Runtime.consoleAPICalled", &payload);
        }

        let errors = list(tab, Some("error"), 10);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].text, "m2");

        let all = list(tab, None, 10);
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].text, "m2", "最新的在前");
        forget(tab);
    }
}
