//! 桥的请求 / 响应形状。没有 IO，没有鉴权。

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 桥的对外信息：只给本机侧车用。token 每次启动轮换，且不交给渲染进程。
///
/// 前端只拿到文件路径；真正的令牌由 `cogito-mcp` 自己读文件（见 `bridge::token`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeInfo {
    pub url: String,
    /// `<appLocalData>/bridge/token`：MCP 通过 `COGITO_BRIDGE_TOKEN_FILE` 读它
    pub token_file: String,
}

/// `bridge:info` 的返回。令牌本身不在这里。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeInfoView {
    pub url: String,
    /// `<appLocalData>/bridge/token`：注入成 `COGITO_BRIDGE_TOKEN_FILE`
    pub token_file: String,
    /// 空串 = 没找到侧车（未 stage 或平台不支持），前端据此跳过注入
    pub mcp_path: String,
}

/// 工具效果目录的一行。审批判定直接用这里的 `effect`。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolEffectView {
    pub name: String,
    /// `read` | `write`
    pub effect: cogito_core::tools::Effect,
    /// `read` | `write` | `guarded`
    pub risk: cogito_core::tools::Risk,
}

/// MV3 剪藏正文。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipPayload {
    pub title: String,
    pub url: String,
    pub markdown: String,
}

/// 设置页灌入 Wiki / agent 开关。字段名是线格式，不要改。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WikiHttpConfigPatch {
    pub enabled: Option<bool>,
    pub allow_unauthenticated: Option<bool>,
    pub allow_lan_access: Option<bool>,
    pub mcp_enabled: Option<bool>,
    /// agent 代理开关（浏览器扩展用；默认关闭）
    pub agent_enabled: Option<bool>,
    pub token: Option<String>,
}

/// `POST /internal/tools/call` 的正文。
#[derive(Debug, Deserialize)]
pub(crate) struct CallBody {
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) arguments: Value,
}

/// `POST /api/v1/search` 的正文。
///
/// 线格式沿用 `baseId`（浏览器剪藏插件已按此发布），内部标识符叫 `space_id`。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchBody {
    pub(crate) query: String,
    #[serde(rename = "baseId")]
    pub(crate) space_id: Option<String>,
    pub(crate) top_k: Option<u32>,
}

/// `GET /api/v1/search` 的查询串。
#[derive(Debug, Deserialize)]
pub(crate) struct SearchQuery {
    pub(crate) q: Option<String>,
    #[serde(rename = "baseId")]
    pub(crate) space_id: Option<String>,
    #[serde(rename = "topK")]
    pub(crate) top_k: Option<u32>,
}
