//! 子任务工具：台账与限额在 agentd（`/subagents`），这里只转发并派发渲染事件。

use reqwest::Method;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager};

use cogito_core::tools::agents as agents_catalog;

use super::proxy_client;
use super::tools::text_arg;
use crate::utils::agentd::AgentdState;

/// 子任务派发事件（渲染进程接活）：与 `shared/ipc/channels.ts` 的
/// `EVENTS.AGENT_SUBAGENT_SPAWN` 同名字符串。
pub(super) const SUBAGENT_EVENT: &str = "agent://subagent-spawn";
pub(super) const SUBAGENT_CANCEL_EVENT: &str = "agent://subagent-cancel";

pub(crate) async fn call_subagent(
    app: &AppHandle,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<(u16, Value), String> {
    let endpoint = app
        .try_state::<AgentdState>()
        .and_then(|state| state.endpoint())
        .ok_or_else(|| "agentd 还没就绪，子代理暂不可用（等它就绪再试）".to_string())?;
    let url = format!("{}{}", endpoint.base_url.trim_end_matches('/'), path);
    let mut request = proxy_client()
        .request(method, url)
        .bearer_auth(&endpoint.token)
        .timeout(std::time::Duration::from_secs(10));
    if let Some(payload) = body {
        request = request.json(&payload);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("请求 agentd 子代理服务失败：{error}"))?;
    let status = response.status().as_u16();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取 agentd 子代理响应失败：{error}"))?;
    let value = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    Ok((status, value))
}

pub(crate) fn ensure_subagent_ok(status: u16, value: Value) -> Result<Value, String> {
    if (200..300).contains(&status) {
        return Ok(value);
    }
    let message = value
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| value.to_string());
    Err(message)
}

async fn fetch_subagent(app: &AppHandle, job_id: &str) -> Result<Option<Value>, String> {
    let (status, value) = call_subagent(
        app,
        Method::GET,
        &format!("/subagents/{}", job_id.trim()),
        None,
    )
    .await?;
    if status == 404 {
        return Ok(None);
    }
    ensure_subagent_ok(status, value).map(Some)
}

fn summary_hint_of(job: &Value) -> Option<&'static str> {
    agents_catalog::summary_hint(
        job.get("summaryTruncated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    )
}

/// 子任务（S10）：登记 + 派给渲染进程，立刻返回 jobID。
///
/// 派不出去（没有窗口 / emit 失败）就把任务标成失败并直接报错 —— 让模型马上知道
/// 「这条路上没人接活」，而不是等一个永远不动的 `queued`。
pub(super) async fn agent_spawn(
    app: &AppHandle,
    arguments: &Value,
    session: Option<&str>,
) -> Result<Value, String> {
    let request = agents_catalog::spawn_request(arguments, session)?;
    let body = json!({
        "prompt": request.prompt,
        "cwd": request.cwd,
        "title": request.title,
        "parentSession": request.parent_session,
        "provider": request.provider,
        "model": request.model
    });
    let (status, value) = call_subagent(app, Method::POST, "/subagents", Some(body)).await?;
    let job = ensure_subagent_ok(status, value)?;
    let job_id = job
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "agentd 子代理响应缺少 jobID".to_string())?
        .to_string();
    let payload = json!({
        "jobID": job_id,
        "depth": job.get("depth").cloned().unwrap_or(Value::from(1)),
        "title": job.get("title").cloned().unwrap_or(Value::Null),
        "prompt": arguments.get("prompt").and_then(Value::as_str).unwrap_or_default(),
        "cwd": job.get("cwd").cloned().unwrap_or(Value::Null),
        // 渲染进程按它解析父会话的 provider / model / workspace —— 子任务不提权
        "parentSession": job.get("parentSession").cloned().unwrap_or(Value::Null),
        "provider": job.get("provider").cloned().unwrap_or(Value::Null),
        "model": job.get("model").cloned().unwrap_or(Value::Null)
    });
    if let Err(error) = app.emit(SUBAGENT_EVENT, &payload) {
        let _ = call_subagent(
            app,
            Method::POST,
            &format!("/subagents/{job_id}/result"),
            Some(json!({
                "ok": false,
                "error": format!("子任务派发失败：{error}"),
                "cancelled": false
            })),
        )
        .await;
        return Err(format!("子任务派发失败：{error}"));
    }
    Ok(json!({
        "jobID": job_id,
        "status": job.get("status").cloned().unwrap_or(json!("queued")),
        "depth": job.get("depth").cloned().unwrap_or(json!(1)),
        "title": job.get("title").cloned().unwrap_or(Value::Null),
        "hint": "用 cogito_agent_wait 等它收尾；wait 超时只是「还没完」，不是失败"
    }))
}

/// 取消一个还没收尾的子任务。
///
/// 台账先钉成 `cancelled`（之后子任务再报结果也翻不了案），再通知渲染进程把那个子会话
/// 停掉——顺序反过来会出现「会话已停、台账还在 running」的空等。
pub(super) async fn agent_cancel(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let job_id = text_arg(arguments, "jobID")
        .ok_or_else(|| "cancel: 缺少 jobID".to_string())?
        .to_string();
    let reason = text_arg(arguments, "reason");
    let (status, value) = call_subagent(
        app,
        Method::POST,
        &format!("/subagents/{}/cancel", job_id.trim()),
        Some(json!({ "reason": reason })),
    )
    .await?;
    let job = ensure_subagent_ok(status, value)?;
    if let Some(session_id) = job.get("sessionID").and_then(Value::as_str) {
        // 子会话可能还没起来（queued）或已经不在了：发不出去不算失败，台账已取消
        let _ = app.emit(
            SUBAGENT_CANCEL_EVENT,
            json!({ "jobID": job_id, "sessionID": session_id }),
        );
    }
    Ok(json!({
        "jobID": job_id,
        "status": job.get("status").cloned().unwrap_or(json!("cancelled")),
        "error": job.get("error").cloned().unwrap_or(Value::Null),
        "hint": "已取消；子会话会在下一次工具回调前中止。若它其实已经收尾，本次不做任何改动"
    }))
}

/// 等子任务收尾：台账在 agentd，这里轮询并负责超时与提示。
pub(super) async fn agent_wait(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let job_id = text_arg(arguments, "jobID")
        .ok_or_else(|| "wait: 缺少 jobID".to_string())?
        .to_string();
    let timeout = agents_catalog::clamp_wait_ms(arguments.get("timeoutMs").and_then(Value::as_u64));
    let started = std::time::Instant::now();
    let deadline = started + std::time::Duration::from_millis(timeout);
    loop {
        let job = match fetch_subagent(app, &job_id).await? {
            Some(job) => job,
            None => {
                return Ok(json!({
                    "jobID": job_id,
                    "status": "unknown",
                    "waitedMs": started.elapsed().as_millis() as u64,
                    "hint": "没有这个 jobID：可能拼错，或任务板在进程重启后清空"
                }));
            }
        };
        let status = job
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let active = status == "queued" || status == "running";
        let awaiting_approval = job
            .get("awaitingApproval")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !active {
            return Ok(json!({
                "jobID": job_id,
                "status": status,
                "depth": job.get("depth").cloned().unwrap_or(Value::Null),
                "waitedMs": started.elapsed().as_millis() as u64,
                "sessionID": job.get("sessionID").cloned().unwrap_or(Value::Null),
                "awaitingApproval": awaiting_approval,
                "summary": job.get("summary").cloned().unwrap_or(Value::Null),
                "summaryTruncated": job.get("summaryTruncated").and_then(Value::as_bool).unwrap_or(false),
                "summaryHint": summary_hint_of(&job),
                "error": job.get("error").cloned().unwrap_or(Value::Null)
            }));
        }
        if std::time::Instant::now() >= deadline {
            return Ok(json!({
                "jobID": job_id,
                "status": status,
                "timedOut": true,
                "awaitingApproval": awaiting_approval,
                "waitedMs": started.elapsed().as_millis() as u64,
                "hint": if awaiting_approval {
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
pub(super) async fn agent_result(app: &AppHandle, arguments: &Value) -> Result<Value, String> {
    let job_id = text_arg(arguments, "jobID")
        .ok_or_else(|| "result: 缺少 jobID".to_string())?
        .to_string();
    let job = match fetch_subagent(app, &job_id).await? {
        Some(job) => job,
        None => {
            return Ok(json!({
                "jobID": job_id,
                "status": "unknown",
                "hint": "没有这个 jobID：可能拼错，或任务板在进程重启后清空"
            }));
        }
    };
    Ok(json!({
        "jobID": job_id,
        "status": job.get("status").cloned().unwrap_or(Value::Null),
        "depth": job.get("depth").cloned().unwrap_or(Value::Null),
        "title": job.get("title").cloned().unwrap_or(Value::Null),
        "sessionID": job.get("sessionID").cloned().unwrap_or(Value::Null),
        "awaitingApproval": job.get("awaitingApproval").and_then(Value::as_bool).unwrap_or(false),
        "summary": job.get("summary").cloned().unwrap_or(Value::Null),
        "summaryTruncated": job.get("summaryTruncated").and_then(Value::as_bool).unwrap_or(false),
        "summaryHint": summary_hint_of(&job),
        "error": job.get("error").cloned().unwrap_or(Value::Null)
    }))
}
