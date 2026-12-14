//! browse 子 webview 的 CDP 端点：独立 data directory + 固定 remote-debugging 端口。
//!
//! 为什么需要这一层：Playwright 只能接**真实**的 CDP 端点。WebView2 的事件订阅是
//! `ICoreWebView2::GetDevToolsProtocolEventReceiver(eventName)` —— 按事件名逐个订阅、
//! 没有通配事件流，所以「宿主侧写一个透明 CDP 代理」这条路不成立（见
//! `docs/apps/client/browser-playwright.md`）。
//!
//! 三条硬约束（改之前先读）：
//! 1. Tauri/wry：不同 `additional_browser_args` **必须**配不同 `data_directory`。
//!    WebView2 对同一个 user data folder 只允许一套 environment 选项，复用会创建失败。
//!    browse 因此有自己的 profile 目录；各 tab 之间仍然共享 cookie / localStorage。
//! 2. 一旦自定义 args，wry 不再注入默认的
//!    `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`，必须自己补回。
//! 3. 自动化期间页面要保持「可见」语义：`SetIsVisible(false)` 会让页面进入 hidden、
//!    rAF 停摆，Playwright 的可交互性检查（两次 rAF 稳定）会一直等到超时。所以让位
//!    走 `lifecycle::park_offscreen`（移出窗口但保持可见），并关掉 Windows 原生遮挡检测。
//!
//! 端点默认**开启**（端口按实例选：正式包 19999、dev 19998），因为页面自动化是内嵌
//! 浏览器的常规能力，不该要求用户先配环境变量。`COGITO_BROWSE_CDP_PORT=off` 可显式关闭，
//! 关闭后回到「同一个 profile + `hide()` 让位」的旧行为。

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

/// 确定性开关：`off` / `0` / `false` / `disabled` 关闭端点
pub const PORT_ENV: &str = "COGITO_BROWSE_CDP_PORT";

/// 正式包默认端口（dev 用 19998，避免与已装好的正式包抢同一端口——
/// WebView2 在端口被占时不一定会报错，只会默默不可达）
pub const DEFAULT_PORT: u16 = 19999;
/// dev（`COGITO_ISOLATED`）实例的默认端口
pub const ISOLATED_PORT: u16 = 19998;

/// browse 专用 WebView2 profile 目录名（落在 app local data 下）。
pub const PROFILE_DIR: &str = "browse-profile";

/// 端口必须避开 0（Chromium 在 `--remote-debugging-port=0` 下会报
/// ERR_HTTP2_PROTOCOL_ERROR，见 WebView2Feedback#4438）与特权端口。
const MIN_PORT: u16 = 1024;

/// 要禁用的 Chromium features。
///
/// 前三项是 wry 的默认值（`--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`），
/// 自定义 args 后不再自动注入，必须自己补回。第四项是 Windows 原生窗口遮挡检测：
/// 页面被挪到窗口外时它会把状态标成 occluded，定时器与渲染被节流。
const DISABLED_FEATURES: &str =
    "msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion";

/// `/json/version` 的探针超时。主线程不能等太久，实测本地端点 10ms 级就返回。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// 端点配置：由 env + app data 目录算出来，`None` = 未启用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointConfig {
    pub port: u16,
    pub data_directory: PathBuf,
    /// 传给 `WebviewBuilder::additional_browser_args` 的整串
    pub arguments: String,
}

/// `GET /json/list` 里的一页（对应一个 browse tab）
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PageTarget {
    pub id: String,
    pub url: String,
    pub title: String,
}

/// 下发给 agentd 的端点信息；探测失败不抛错，带上 `error` 让调用方展示。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EndpointInfo {
    pub enabled: bool,
    pub port: Option<u16>,
    pub http_url: Option<String>,
    pub ws_url: Option<String>,
    pub browser_version: Option<String>,
    pub pages: Vec<PageTarget>,
    pub error: Option<String>,
}

/// 默认端口：与 `utils::instance::clip_port()` 同思路，dev 与正式包各占一个。
#[must_use]
pub fn default_port() -> u16 {
    if crate::utils::instance::isolated() {
        ISOLATED_PORT
    } else {
        DEFAULT_PORT
    }
}

/// 解析 `COGITO_BROWSE_CDP_PORT`。
///
/// - 未设置 / 空串 → 默认端口（端点**默认开启**：自动化是内嵌浏览器的常规能力）
/// - `off` / `0` / `false` / `disabled` → `None`（关闭；此时 tab 回到 hide 让位、共用主 profile）
/// - 非法或特权端口 → `Err`（调用方只记一条 warn，降级成不启用）
pub fn parse_port(raw: Option<&str>) -> Result<Option<u16>, String> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(Some(default_port()));
    };
    if matches!(
        raw.to_ascii_lowercase().as_str(),
        "off" | "0" | "false" | "disabled" | "none"
    ) {
        return Ok(None);
    }
    let port = raw
        .parse::<u16>()
        .map_err(|_| format!("{PORT_ENV} 不是合法端口：{raw}"))?;
    if port < MIN_PORT {
        return Err(format!(
            "{PORT_ENV} 必须 >= {MIN_PORT}（0 会让 Chromium 报 ERR_HTTP2_PROTOCOL_ERROR）：{port}"
        ));
    }
    Ok(Some(port))
}

/// 当前生效端口；`None` = 显式关闭。非法值降级为关闭并记一条 warn。
pub fn port() -> Option<u16> {
    match parse_port(std::env::var(PORT_ENV).ok().as_deref()) {
        Ok(port) => port,
        Err(error) => {
            log::warn!("browser: {error}（CDP 端点关闭）");
            None
        }
    }
}

/// 是否启用 CDP 端点。同步、纯读环境变量，供 `lifecycle` 决定显隐策略。
pub fn enabled() -> bool {
    port().is_some()
}

/// browse 专用 profile 目录。
pub fn data_directory(root: &Path) -> PathBuf {
    root.join(PROFILE_DIR)
}

/// 传给 WebView2 的参数串。
///
/// 注意 `--disable-features` 只出现一次：Chromium 对同名 switch 会追加成逗号列表，
/// 但依赖这个行为不如直接拼成一串可读。
pub fn arguments(port: u16) -> String {
    [
        format!("--disable-features={DISABLED_FEATURES}"),
        "--remote-debugging-address=127.0.0.1".to_string(),
        format!("--remote-debugging-port={port}"),
        // 隐藏/遮挡时不要节流定时器与渲染，否则 Playwright 的 waitFor* 会被拖慢
        "--disable-backgrounding-occluded-windows".to_string(),
        "--disable-background-timer-throttling".to_string(),
        "--disable-renderer-backgrounding".to_string(),
    ]
    .join(" ")
}

/// HTTP 端点（Playwright `connectOverCDP` 接受 http URL）。
pub fn http_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

/// 从 app 拿目录并组装配置；显式关闭时返回 `None`。
pub fn resolve(app: &AppHandle) -> Option<EndpointConfig> {
    let Some(port) = port() else {
        return None;
    };
    let root = match app.path().app_local_data_dir() {
        Ok(root) => root,
        Err(error) => {
            log::warn!("browser: 读不到 app local data 目录（{error}），CDP 端点未启用");
            return None;
        }
    };
    let directory = data_directory(&root);
    if let Err(error) = std::fs::create_dir_all(&directory) {
        log::warn!(
            "browser: 创建 browse profile 目录失败（{}）：{error}",
            directory.display()
        );
        return None;
    }
    Some(EndpointConfig {
        port,
        data_directory: directory,
        arguments: arguments(port),
    })
}

/// 探测端点并返回可直接下发给 agentd 的信息；失败只填 `error`。
pub fn info(app: &AppHandle) -> EndpointInfo {
    let Some(config) = resolve(app) else {
        return EndpointInfo::default();
    };
    let mut info = EndpointInfo {
        enabled: true,
        port: Some(config.port),
        http_url: Some(http_url(config.port)),
        ..EndpointInfo::default()
    };
    match probe(config.port) {
        Ok((ws_url, browser_version, pages)) => {
            info.ws_url = Some(ws_url);
            info.browser_version = Some(browser_version);
            info.pages = pages;
        }
        Err(error) => info.error = Some(error),
    }
    info
}

/// 探测一次：`/json/version` + `/json/list`。
///
/// 返回 `(webSocketDebuggerUrl, Browser, pages)`。
pub fn probe(port: u16) -> Result<(String, String, Vec<PageTarget>), String> {
    let version = http_get(port, "/json/version", PROBE_TIMEOUT)?;
    let value: Value = serde_json::from_str(&version)
        .map_err(|error| format!("解析 /json/version 失败：{error}"))?;
    let ws_url = value
        .get("webSocketDebuggerUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            "/json/version 没有 webSocketDebuggerUrl（端口被别的进程占了？）".to_string()
        })?
        .to_string();
    let browser = value
        .get("Browser")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();

    let list = http_get(port, "/json/list", PROBE_TIMEOUT)?;
    let pages = parse_page_targets(&list)?;
    Ok((ws_url, browser, pages))
}

/// 解析 `/json/list`，只留 `type == "page"`（iframe / worker 不是 tab）。
pub fn parse_page_targets(raw: &str) -> Result<Vec<PageTarget>, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|error| format!("解析 /json/list 失败：{error}"))?;
    let items = value
        .as_array()
        .ok_or_else(|| "/json/list 不是数组".to_string())?;
    Ok(items
        .iter()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("page"))
        .map(|item| PageTarget {
            id: item
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            url: item
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            title: item
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        })
        .collect())
}

/// 最小 HTTP/1.1 GET。Chromium 的调试端点只在回环上，没必要引入 HTTP 客户端依赖。
fn http_get(port: u16, path: &str, timeout: Duration) -> Result<String, String> {
    let address = ("127.0.0.1", port)
        .to_socket_addrs()
        .map_err(|error| format!("解析回环地址失败：{error}"))?
        .next()
        .ok_or_else(|| "拿不到回环地址".to_string())?;
    let mut stream = TcpStream::connect_timeout(&address, timeout)
        .map_err(|error| format!("连接 127.0.0.1:{port} 失败：{error}"))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|error| format!("设置读超时失败：{error}"))?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("发送请求失败：{error}"))?;
    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|error| format!("读取响应失败：{error}"))?;

    let (head, body) = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| "响应没有头部结束标记".to_string())?;
    let status = head.lines().next().unwrap_or_default();
    if !status.contains(" 200") {
        return Err(format!("/{path} 返回 {status}"));
    }
    if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        return decode_chunked(body);
    }
    Ok(body.trim().to_string())
}

/// 解码 chunked（Chromium 对 `/json/list` 可能用分块编码）。
fn decode_chunked(body: &str) -> Result<String, String> {
    let mut out = String::new();
    let mut rest = body;
    loop {
        let Some((size_line, next)) = rest.split_once("\r\n") else {
            return Err("chunked 响应不完整".to_string());
        };
        let size = usize::from_str_radix(size_line.trim(), 16)
            .map_err(|error| format!("chunk 长度不是十六进制：{error}"))?;
        if size == 0 {
            return Ok(out);
        }
        if next.len() < size {
            return Err("chunk 数据被截断".to_string());
        }
        out.push_str(&next[..size]);
        rest = next[size..].strip_prefix("\r\n").unwrap_or(&next[size..]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_port_defaults_to_instance_port_and_honours_off() {
        // 未设置 = 默认开启（自动化是常规能力，不再是 opt-in）
        assert_eq!(parse_port(None).unwrap(), Some(default_port()));
        assert_eq!(parse_port(Some("  ")).unwrap(), Some(default_port()));
        // 显式关掉
        for off in ["off", "0", "false", "disabled", "none", " OFF "] {
            assert_eq!(parse_port(Some(off)).unwrap(), None, "{off}");
        }
        assert_eq!(parse_port(Some("19999")).unwrap(), Some(19999));
    }

    #[test]
    fn parse_port_rejects_privileged_and_garbage() {
        assert!(parse_port(Some("80")).is_err());
        assert!(parse_port(Some("abc")).is_err());
    }

    #[test]
    fn arguments_keep_wry_defaults_and_bind_loopback() {
        let args = arguments(19999);
        // wry 的默认项必须补回，否则 mini menu / smart screen 会回来
        assert!(args.contains("msWebOOUI"));
        assert!(args.contains("msPdfOOUI"));
        assert!(args.contains("msSmartScreenProtection"));
        // 遮挡检测关闭：否则隐藏页面被判定遮挡，rAF 停摆
        assert!(args.contains("CalculateNativeWinOcclusion"));
        assert!(args.contains("--remote-debugging-address=127.0.0.1"));
        assert!(args.contains("--remote-debugging-port=19999"));
        // 同名 switch 只允许出现一次，避免依赖 Chromium 的追加合并
        assert_eq!(args.matches("--disable-features=").count(), 1);
    }

    #[test]
    fn data_directory_is_isolated() {
        let root = Path::new("C:/data/cogito");
        let directory = data_directory(root);
        assert!(directory.ends_with(PROFILE_DIR));
        assert_ne!(directory.as_path(), root);
    }

    #[test]
    fn parse_page_targets_filters_non_pages() {
        let raw = r#"[
            {"id":"a","type":"page","url":"https://a.test/","title":"A"},
            {"id":"b","type":"iframe","url":"https://b.test/","title":"B"},
            {"id":"c","type":"page","url":"about:blank"}
        ]"#;
        let pages = parse_page_targets(raw).unwrap();
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].id, "a");
        assert_eq!(pages[1].url, "about:blank");
        assert_eq!(pages[1].title, "");
    }

    #[test]
    fn decode_chunked_reassembles_body() {
        let raw = "5\r\n{\"a\":\r\n3\r\n1}\n\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(raw).unwrap(), "{\"a\":1}\n");
    }
}
