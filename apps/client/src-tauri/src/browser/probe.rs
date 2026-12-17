//! 浏览器 CDP 通道的自检探针（`browser:probe` / 前端「自检」按钮）。
//!
//! 页面读写已经交给 agentd 转发的 browser-worker（Playwright，见 `bridge::service::tools::forward_to_page_host`），
//! 这里只保留「宿主侧通道还能不能用」的诊断：`Runtime` / `Network` / 真实拦截往返 /
//! 正式截图通道 / 设备模拟。它回答的是「这台机器上 CDP 有没有被别的策略挡住」，
//! 与自动化实现无关，所以不随迁移删除。

use serde_json::{Value, json};
use tauri::AppHandle;

use super::{capture, cdp, emulate, intercept};

/// 探针：确认 CDP 通道在这台机器上确实可用。
///
/// 四项分别对应「读 / 看网络 / 拦截改参 / 看画面」：
/// `Runtime.evaluate` / `Network.enable` / **真实拦截往返** / 正式截图通道。
pub async fn probe(app: &AppHandle, label: &str) -> Result<Value, String> {
    let evaluate = cdp::call(
        app,
        label,
        "Runtime.evaluate",
        json!({ "expression": "({ title: document.title, url: location.href })", "returnByValue": true }),
    )
    .await;
    let network = cdp::call(app, label, "Network.enable", json!({})).await;

    let mut report = serde_json::Map::new();
    report.insert("evaluate".into(), summarize(evaluate));
    report.insert("network".into(), summarize(network));
    report.insert("intercept".into(), probe_intercept(app, label).await);
    // 设备模拟（Emulation 域 + 缩放通道）：会短暂改页面状态，探针自己负责复原
    report.insert("emulation".into(), emulate::probe(app, label).await);

    // 截图走正式通道（控件位图优先）。base64 动辄几 MB，探针只留长度和通道。
    let screenshot = capture::screenshot(app, label, Some("jpeg"), false).await;
    report.insert("screenshot".into(), summarize_screenshot(screenshot));

    Ok(Value::Object(report))
}

/// 拦截真测：临时挂一条 mock 规则 → 从页面里 fetch 它 → 校验响应 → 还原规则。
///
/// 只验证 `Fetch.enable` 能不能调是没意义的：enable 成功不代表 `requestPaused`
/// 有人处理，而一旦处理链路断了，页面上所有请求都会卡住。所以这里跑一次真实往返。
async fn probe_intercept(app: &AppHandle, label: &str) -> Value {
    const PATTERN: &str = "/__cogito_probe__";
    const ECHO: &str = "cogito-intercept-ok";
    const TIMEOUT_MS: u32 = 3000;

    let backup = intercept::rules(label);
    let rules = vec![intercept::Rule {
        pattern: PATTERN.to_string(),
        action: "mock".to_string(),
        status: Some(200),
        body: Some(ECHO.to_string()),
        mime: Some("text/plain".to_string()),
        ..Default::default()
    }];
    if let Err(error) = intercept::set_rules(app, label, rules).await {
        return json!({ "ok": false, "error": error });
    }

    let script = format!(
        r#"Promise.race([
            fetch("{PATTERN}?probe=" + Date.now(), {{ cache: "no-store" }}).then(r => r.text()),
            new Promise(r => setTimeout(() => r("__timeout__"), {TIMEOUT_MS}))
        ])"#
    );
    let outcome = cdp::call(
        app,
        label,
        "Runtime.evaluate",
        json!({ "expression": script, "returnByValue": true, "awaitPromise": true }),
    )
    .await;

    // 不论成败都要还原：否则探针跑完页面还挂着 Fetch.enable，每个请求都要过一次拦截
    if let Err(error) = intercept::set_rules(app, label, backup).await {
        log::warn!("browser: 探针结束后恢复拦截规则失败（{label}）: {error}");
    }

    match outcome {
        Ok(response) => {
            let echo = response
                .get("result")
                .and_then(|result| result.get("value"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            json!({ "ok": echo == ECHO, "echo": echo })
        }
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

/// 截图只报「能不能拿到」、字节数和实际通道
fn summarize_screenshot(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => {
            let length = value
                .get("base64")
                .and_then(Value::as_str)
                .map(str::len)
                .unwrap_or(0);
            json!({
                "ok": length > 0,
                "base64Length": length,
                "mode": value.get("mode").and_then(Value::as_str).unwrap_or("")
            })
        }
        Err(message) => json!({ "ok": false, "error": message }),
    }
}

/// 成败都折成一句话，避免把整个 CDP 原始响应铺给调用方
fn summarize(result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => json!({ "ok": true, "result": value }),
        Err(message) => json!({ "ok": false, "error": message }),
    }
}
