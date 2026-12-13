//! `bridge:info`：前端拿桥地址、令牌**文件路径**与 `cogito-mcp` 路径，再注入给 ACP 会话。
//!
//! 令牌不在这里返回：渲染进程只传路径，`cogito-mcp` 自己读文件（见 `bridge::token`）。
//! 调用时带上 `sessionID` 即完成会话登记，桥侧据此校验 `x-cogito-session`。
use tauri::State;

use super::controller::clip;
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

/// 子任务回填（S10）：渲染进程跑完 / 失败 / 被取消后调用。
///
/// 只认 board 里登记过的 `jobID`（未知 id 直接报错），摘要由 core 截到 2KB；
/// 幂等：同一任务重复回填只返回现状，终态不被覆盖。
#[tauri::command(rename = "agent:subagentResult")]
pub fn agent_subagent_result(
    report: cogito_core::tools::agents::Report,
) -> Result<cogito_core::tools::agents::Job, String> {
    cogito_core::tools::agents::shared().settle(report)
}

/// 子会话已开（S10）：渲染进程建完会话、还没开始跑就调一次。
///
/// 深度必须在这时登记：子会话跑的过程中就可能再 spawn 孙任务，那时还没有 settle。
#[tauri::command(rename = "agent:subagentStarted")]
pub fn agent_subagent_started(
    job_id: String,
    session_id: String,
) -> Result<cogito_core::tools::agents::Job, String> {
    cogito_core::tools::agents::shared().attach_session(&job_id, &session_id)
}

/// 渲染进程标记「这个子任务正在等用户审批」。
///
/// 需要它是因为：`wait` 的 30–120 秒远短于审批等待（5 分钟），只看状态无法区分
/// 「在等审批」与「还在跑」，模型会把前者当成超时反复重试。
#[tauri::command(rename = "agent:subagentApproval")]
pub fn agent_subagent_approval(
    job_id: String,
    awaiting: bool,
) -> Result<cogito_core::tools::agents::Job, String> {
    cogito_core::tools::agents::shared().set_awaiting_approval(&job_id, awaiting)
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
