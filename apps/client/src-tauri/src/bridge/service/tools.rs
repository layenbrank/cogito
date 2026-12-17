//! 宿主侧工具在 app 里的执行：浏览器（`cogito_browser_*`）与终端（`cogito_terminal_*`）。
//!
//! 目录在 `cogito_core::tools::{browser,terminal}`（core 不依赖 tauri，只能放描述），
//! 这里负责拿到 `AppHandle` 后真正干活：标签页生命周期走 `browser::lifecycle`、
//! 截图走 `browser::capture`、设备模拟走 `browser::emulate`；页面的读/写/等**不在**
//! 这里 —— 它们转发给 agentd 后由 browser-worker（Playwright）执行（见 `forward_to_page_host`）。
//!
//! 两边都是「用户看得见的那个面板」：`tab` 省略时落到当前活动标签页，终端命令打进右栏
//! 那个 tab —— agent 和用户看到、能接管的是同一份东西。

use serde_json::Value;
use tauri::AppHandle;
use super::tools_agents::{agent_cancel, agent_result, agent_spawn, agent_wait};
use super::tools_browser::{
    act, browser_tabs, close, console_list, device, intercept_rules, network_list, open, read,
    screenshot, wait,
};
pub(crate) use super::tools_browser::forward_to_page_host;
use super::tools_terminal::{terminal_list, terminal_read, terminal_run, terminal_write};
use super::tools_state::{goal_get, goal_update, plan_write, todo_write};
use cogito_core::tools::agents as agents_catalog;
use cogito_core::tools::browser as browser_catalog;
use cogito_core::tools::goal as goal_catalog;
use cogito_core::tools::tasks as tasks_catalog;
use cogito_core::tools::terminal as terminal_catalog;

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
        agents_catalog::WAIT => agent_wait(app, arguments).await,
        agents_catalog::RESULT => agent_result(app, arguments).await,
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
pub(super) fn text_arg<'a>(arguments: &'a Value, key: &str) -> Option<&'a str> {
    arguments
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
}

/// 多个别名里取第一个非空文本。
///
/// 模型会按它熟悉的概念写 key：ACP 叫 `sessionId`、`tail -n` 叫 `lines`。
/// 只报「缺少 id」会让它换个猜法重试 —— 别名归一比让它猜便宜得多。
pub(super) fn pick_arg<'a>(arguments: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|key| text_arg(arguments, key))
}

/// 发起方会话 → 「它最近一次 `cogito_terminal_run` 的终端 id」。
///
/// 为什么要记：模型调 `cogito_terminal_read` 时手里往往只有一个会话（`x-cogito-session`），
/// 没有 tab id。要求它先去 `cogito_terminal_list` 再读，就多一步、多一次失败机会。
#[cfg(test)]
mod spec {
    use serde_json::json;

    use super::*;
    use crate::bridge::service::tools_state::session_thread_id;
    use crate::bridge::service::tools_terminal::{
        decorate_terminal_output, find_session_terminal, remember_session_terminal,
    };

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
