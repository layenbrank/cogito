//! 目标 / 任务状态工具：会话头 → threadID → agentd `/threads/:id/{goal,tasks}` 转发与合并。
//!
//! 真源在 agentd：模型不能伪造 threadID，只能决定状态迁移或写 todo / plan。

use serde_json::{Value, json};
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

use crate::utils::agentd::AgentdState;

use super::tools::text_arg;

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
pub(super) fn session_thread_id(session: Option<&str>) -> Result<String, String> {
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

pub(super) async fn goal_get(app: &AppHandle, session: Option<&str>) -> Result<Value, String> {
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

pub(super) async fn goal_update(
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

pub(super) async fn todo_write(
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

pub(super) async fn plan_write(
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
