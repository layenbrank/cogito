//! 给每个 tab 的页面注入 label 标记，让外部 CDP 客户端能把「label」和「page」对上。
//!
//! 为什么需要：CDP 的 `/json/list` 只给 `{id, url, title}`。同一个站点开两个标签页时
//! URL 完全一样，按 URL 匹配会选错页 —— 后果是「操作到了用户没在看的那一页」。
//! 所以建 tab 时把 label 写进页面，外部客户端（browser-worker 的 Playwright 会话）读它。
//!
//! 为什么走宿主侧 CDP 而不是等远程调试端点：远程端点只有启用 `COGITO_BROWSE_CDP_PORT`
//! 时才存在，而标记本身与自动化无关；宿主侧的 `CallDevToolsProtocolMethod` 一直都在。

use serde_json::json;
use tauri::AppHandle;

use super::cdp;

/// 注入的全局名，必须与 `apps/agentd/src/browser/session.ts` 的 `LABEL_KEY` 一致
pub const LABEL_KEY: &str = "__cogitoLabel";

/// 注入脚本。label 来自 `BrowserState::next_label()`（`browser-<uuid>`），
/// 仍然走 `serde_json` 转义 —— 这个函数也接受外部传入的 label。
#[must_use]
pub fn label_script(label: &str) -> String {
    let encoded = serde_json::to_string(label).unwrap_or_else(|_| "\"\"".to_string());
    format!("window.{LABEL_KEY} = {encoded};")
}

/// 给 tab 装标记。
///
/// 两条路都要走：
/// 1. `Page.addScriptToEvaluateOnNewDocument` —— 之后每次导航（含 target 重建）都会重注入；
/// 2. `Runtime.evaluate` —— 当前这份文档立刻生效（建 tab 时页面已经在加载了）。
///
/// 失败只打 debug：没有标记时外部客户端会退回按 URL/顺序猜，不该让建 tab 失败。
pub fn install(app: &AppHandle, label: &str) {
    let handle = app.clone();
    let owner = label.to_string();
    tauri::async_runtime::spawn(async move {
        let script = label_script(&owner);
        if let Err(error) = cdp::call(
            &handle,
            &owner,
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": script }),
        )
        .await
        {
            log::debug!("browser: 注入 tab 标记（新文档）失败（{owner}）: {error}");
        }
        if let Err(error) = cdp::call(
            &handle,
            &owner,
            "Runtime.evaluate",
            json!({ "expression": script }),
        )
        .await
        {
            log::debug!("browser: 注入 tab 标记（当前文档）失败（{owner}）: {error}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_assigns_the_shared_key() {
        let script = label_script("browser-1234");
        assert_eq!(script, r#"window.__cogitoLabel = "browser-1234";"#);
    }

    #[test]
    fn script_escapes_quotes() {
        // label 正常是 uuid，但注入脚本不能因为一个引号就变成可执行代码
        let script = label_script(r#"a"b"#);
        assert_eq!(script, r#"window.__cogitoLabel = "a\"b";"#);
    }
}
