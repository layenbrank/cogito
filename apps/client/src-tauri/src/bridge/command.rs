//! `bridge:info`：前端拿桥地址、令牌**文件路径**与 `cogito-mcp` 路径，再注入给 ACP 会话。
//!
//! 令牌不在这里返回：渲染进程只传路径，`cogito-mcp` 自己读文件（见 `bridge::token`）。
//! 调用时带上 `sessionID` 即完成会话登记，桥侧据此校验 `x-cogito-session`。
use reqwest::Method;
use serde::Deserialize;
use tauri::{AppHandle, State};

use super::controller::clip;
use super::service::tools_agents::{call_subagent, ensure_subagent_ok};
use super::schema::{AgentToolEffectView, BridgeInfoView, WikiHttpConfigPatch};
use super::service::{self, BridgeState};
use crate::system::sidecar_command::find_cogito_mcp_path;

#[tauri::command(rename = "bridge:info")]
#[must_use]
pub fn bridge_info(state: State<'_, BridgeState>, session_id: Option<String>) -> BridgeInfoView {
    let info = state.info();
    if let Some(session_id) = session_id.as_deref() {
        state.register_session(session_id);
    }
    BridgeInfoView {
        url: info.url.clone(),
        token_file: info.token_file.clone(),
        mcp_path: find_cogito_mcp_path()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentReportP {
    #[serde(default)]
    pub job_id: String,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub cancelled: bool,
}

/// 子任务回填（S10）：渲染进程跑完 / 失败 / 被取消后调用宿主台账；
/// 摘要由宿主截到 2KB，幂等：同一任务重复回填只返回现状，终态不被覆盖。
#[tauri::command(rename = "agent:subagentResult")]
pub async fn agent_subagent_result(
    app: AppHandle,
    report: SubagentReportP,
) -> Result<serde_json::Value, String> {
    let body = serde_json::json!({
        "ok": report.ok,
        "summary": report.summary,
        "error": report.error,
        "sessionID": report.session_id,
        "cancelled": report.cancelled
    });
    let (status, value) = call_subagent(
        &app,
        Method::POST,
        &format!("/subagents/{}/result", report.job_id.trim()),
        Some(body),
    )
    .await?;
    ensure_subagent_ok(status, value)
}

/// 子会话已开（S10）：渲染进程建完会话、还没开始跑就调一次。
///
/// 深度必须在这时登记：子会话跑的过程中就可能再 spawn 孙任务，那时还没有 settle。
#[tauri::command(rename = "agent:subagentStarted")]
pub async fn agent_subagent_started(
    app: AppHandle,
    job_id: String,
    session_id: String,
) -> Result<serde_json::Value, String> {
    let (status, value) = call_subagent(
        &app,
        Method::POST,
        &format!("/subagents/{}/started", job_id.trim()),
        Some(serde_json::json!({ "sessionID": session_id })),
    )
    .await?;
    ensure_subagent_ok(status, value)
}

/// 渲染进程标记「这个子任务正在等用户审批」。
///
/// 需要它是因为：`wait` 的 30–120 秒远短于审批等待（5 分钟），只看状态无法区分
/// 「在等审批」与「还在跑」，模型会把前者当成超时反复重试。
#[tauri::command(rename = "agent:subagentApproval")]
pub async fn agent_subagent_approval(
    app: AppHandle,
    job_id: String,
    awaiting: bool,
) -> Result<serde_json::Value, String> {
    let (status, value) = call_subagent(
        &app,
        Method::POST,
        &format!("/subagents/{}/approval", job_id.trim()),
        Some(serde_json::json!({ "awaiting": awaiting })),
    )
    .await?;
    ensure_subagent_ok(status, value)
}

/// 工具效果目录：审批判定的权威来源。
///
/// 前端直接用 Rust 目录里的 `effect`（与 `/internal/tools/list` 同源）。
#[tauri::command(rename = "agent:toolCatalog")]
#[must_use]
pub fn agent_tool_catalog() -> Vec<AgentToolEffectView> {
    cogito_core::tools::catalog()
        .into_iter()
        .map(|spec| AgentToolEffectView {
            name: spec.name,
            effect: spec.effect,
            risk: spec.risk,
        })
        .collect()
}

/// 供前端读取本机 API 开关（进程内；重启后读 settings 再灌）。
#[tauri::command]
pub fn wiki_http_status() -> serde_json::Value {
    service::wiki_status()
}

/// 前端设置页灌入 Wiki API 鉴权 / LAN bind / MCP / agent 开关。
/// LAN 变更会重绑端口。线格式字段名不变。
#[tauri::command]
pub fn wiki_http_configure(patch: WikiHttpConfigPatch) -> Result<(), String> {
    if service::store_wiki_config(patch)? {
        clip::schedule_restart();
    }
    Ok(())
}
