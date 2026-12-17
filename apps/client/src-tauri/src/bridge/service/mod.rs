//! 桥的策略：Host、令牌、会话、目标是否在跑、无人值守注入、Wiki / agent 准入。
//!
//! 不写 SQL。`agent_goal` 的查询在 `repository`。宿主工具的执行在 `tools`。

pub(crate) mod tools;
pub(crate) mod tools_browser;
pub(crate) mod tools_terminal;
pub(crate) mod tools_state;
pub(crate) mod tools_agents;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::{HeaderMap, header};
use cogito_database::Storage;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

use crate::bridge::constant::{
    API_TOKEN_HEADER, BEARER_PREFIX, GOOSE_ACP_PREFIX, HOST_LOCALHOST, HOST_LOOPBACK,
    SESSION_HEADER, TOKEN_HEADER,
};
use crate::bridge::repository;
use crate::bridge::schema::{ClipPayload, WikiHttpConfigPatch};
use crate::utils::instance::clip_port;
use cogito_core::tools::knowledge as knowledge_tools;
use cogito_core::tools::workspace::UNATTENDED_KEY;

/// 记住多少个已登记会话（超出后最早的被挤掉）。
const SESSION_LIMIT: usize = 64;

/// 工具桥调用的两种回包：401 的原因，或 200 的 JSON 正文。
pub(crate) enum ToolReply {
    Unauthorized(&'static str),
    Value(Value),
}

/// 工具桥的请求态。HTTP 层拿它做 axum `State`，判定在这里。
#[derive(Clone)]
pub(crate) struct ToolState {
    pub(crate) storage: Storage,
    pub(crate) token: Arc<str>,
    pub(crate) app: Option<AppHandle>,
    pub(crate) sessions: Arc<SessionRegistry>,
    pub(crate) require_session: bool,
}

/// 已登记会话集合：`bridge:info` 时由前端带上 `sessionID` 登记。
///
/// 这不是身份认证（令牌仍是唯一凭据），而是范围收窄：令牌若因日志泄漏，
/// 攻击者还需要一个正在运行的会话标识才能调用工具。集合为空时不校验。
#[derive(Default)]
pub struct SessionRegistry {
    ids: Mutex<VecDeque<String>>,
}

impl SessionRegistry {
    pub(crate) fn register(&self, id: &str) {
        let id = id.trim();
        if id.is_empty() {
            return;
        }
        let mut guard = match self.ids.lock() {
            Ok(guard) => guard,
            Err(error) => {
                log::warn!("会话登记锁已污染，跳过登记: {error}");
                return;
            }
        };
        if guard.iter().any(|known| known == id) {
            return;
        }
        guard.push_back(id.to_string());
        while guard.len() > SESSION_LIMIT {
            guard.pop_front();
        }
    }

    fn contains(&self, id: &str) -> bool {
        match self.ids.lock() {
            Ok(guard) => guard.iter().any(|known| known == id),
            Err(error) => {
                log::warn!("会话登记锁已污染，按未登记处理: {error}");
                false
            }
        }
    }

    fn is_empty(&self) -> bool {
        match self.ids.lock() {
            Ok(guard) => guard.is_empty(),
            Err(error) => {
                log::warn!("会话登记锁已污染，按尚未登记处理: {error}");
                true
            }
        }
    }
}

/// 桥的 Tauri state：前端经 `bridge:info` 取 url / tokenFile。
pub struct BridgeState {
    info: crate::bridge::schema::BridgeInfo,
    sessions: Arc<SessionRegistry>,
}

impl BridgeState {
    pub(crate) fn new(
        info: crate::bridge::schema::BridgeInfo,
        sessions: Arc<SessionRegistry>,
    ) -> Self {
        Self { info, sessions }
    }

    #[must_use]
    pub fn info(&self) -> &crate::bridge::schema::BridgeInfo {
        &self.info
    }

    /// 登记一个新会话（`bridge:info` 调用点）。
    pub fn register_session(&self, session_id: &str) {
        self.sessions.register(session_id);
    }
}

/// 本机回环请求必须禁用代理：reqwest 会读 Windows 系统代理，走代理时本机请求回 502。
///
/// 浏览器页转发与 agent 代理共用这一份。目标 / 任务工具另有自己的客户端。
pub(crate) fn proxy_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap_or_else(|error| {
                log::warn!("构建 agentd 代理客户端失败，回退默认客户端: {error}");
                reqwest::Client::new()
            })
    })
}

/// 请求的 Host 是否允许打到本机桥 / 剪藏口。
///
/// 缺 Host、或头不是合法字符串时不在这里拒绝（与工具桥原来的放行一致）。
/// 有 Host 时只允许 `127.0.0.1` 与 `localhost`，可以带端口。
pub(crate) fn request_host_allowed(headers: &HeaderMap) -> bool {
    let Some(value) = headers.get(header::HOST) else {
        return true;
    };
    let Ok(host) = value.to_str() else {
        return true;
    };
    host_is_loopback(host)
}

pub(crate) fn host_is_loopback(host: &str) -> bool {
    let hostname = host.rsplit_once(':').map_or(host, |(name, _)| name);
    hostname == HOST_LOOPBACK || hostname == HOST_LOCALHOST
}

/// 等长逐字节比较（避免 `!=` 按前缀提前返回）。
pub(crate) fn token_matches(expected: &str, got: &str) -> bool {
    let left = expected.as_bytes();
    let right = got.as_bytes();
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (one, other) in left.iter().zip(right.iter()) {
        diff |= one ^ other;
    }
    diff == 0
}

/// 请求里带的令牌：`Authorization: Bearer` 或 `x-api-token`。
fn presented_api_token(headers: &HeaderMap) -> String {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix(BEARER_PREFIX))
        .unwrap_or("");
    if !bearer.is_empty() {
        return bearer.to_string();
    }
    headers
        .get(API_TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string()
}

/// agent 面的令牌判定。期望值为空时一律拒绝。
pub(crate) fn match_agent_token(expected: &str, headers: &HeaderMap) -> bool {
    if expected.trim().is_empty() {
        return false;
    }
    let presented = presented_api_token(headers);
    !presented.is_empty() && token_matches(expected, &presented)
}

fn api_token_snapshot(token: &Mutex<String>) -> String {
    match token.lock() {
        Ok(guard) => guard.clone(),
        Err(error) => {
            log::warn!("api token 锁已污染: {error}");
            String::new()
        }
    }
}

pub(crate) fn is_api_token_configured(token: &Mutex<String>) -> bool {
    !api_token_snapshot(token).trim().is_empty()
}

/// 工具桥鉴权：Host、令牌、会话绑定。比较本身是等长逐字节。
fn authorize_tool(
    headers: &HeaderMap,
    expected_token: &str,
    sessions: &SessionRegistry,
    require_session: bool,
) -> Result<(), &'static str> {
    if !request_host_allowed(headers) {
        return Err("Host 不是本机地址");
    }
    let token = headers
        .get(TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !token_matches(expected_token, token) {
        return Err("token 无效");
    }
    if require_session {
        let session = headers
            .get(SESSION_HEADER)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .trim();
        if session.is_empty() {
            return Err("缺少会话标识");
        }
        if !sessions.is_empty() && !sessions.contains(session) {
            return Err("会话未登记");
        }
    }
    Ok(())
}

/// 桥的会话头（`x-cogito-session`）：缺失 / 空串都视为「没有会话」。
fn find_session(headers: &HeaderMap) -> Option<String> {
    headers
        .get(SESSION_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// 桥会话头里的 thread id。`goose-acp:<threadID>` 去掉前缀；裸 id 原样返回。
pub(crate) fn session_thread_key(session: &str) -> &str {
    let trimmed = session.trim();
    trimmed
        .strip_prefix(GOOSE_ACP_PREFIX)
        .unwrap_or(trimmed)
        .trim()
}

/// 这个会话是否在目标推进。读不到按「需要确认」处理。
pub(crate) async fn is_goal_running(storage: &Storage, session_id: &str) -> bool {
    let raw = session_id.trim();
    if raw.is_empty() {
        return false;
    }
    let thread = session_thread_key(raw);
    match repository::find_running_goals(storage.connection(), raw, thread).await {
        Ok(rows) => !rows.is_empty(),
        Err(error) => {
            log::warn!("读 agent_goal 失败，按需要确认处理: {error}");
            false
        }
    }
}

/// 目标在跑就写入「受保护文件可写」；不在跑就删掉。模型自己带的同名参数被覆盖。
pub(crate) fn inject_unattended(arguments: &mut Value, running: bool) {
    let Value::Object(map) = arguments else {
        return;
    };
    if running {
        map.insert(UNATTENDED_KEY.to_string(), Value::Bool(true));
    } else {
        map.remove(UNATTENDED_KEY);
    }
}

async fn record_call(
    storage: &Storage,
    tool: &str,
    ok: bool,
    error: Option<&str>,
    arguments: &Value,
    duration_ms: i64,
) {
    if let Err(failure) = cogito_core::tools::audit::record(
        storage.connection(),
        tool,
        ok,
        error,
        arguments,
        duration_ms,
    )
    .await
    {
        tracing::warn!("工具审计写入失败（{tool}）：{failure}");
    }
}

async fn record_reject(storage: &Storage, tool: &str, reason: &str, arguments: &Value) {
    if let Err(error) =
        cogito_core::tools::audit::record_rejected(storage.connection(), tool, reason, arguments)
            .await
    {
        tracing::warn!("工具审计写入失败（拒绝 {tool}）：{error}");
    }
}

pub(crate) async fn reply_tool_catalog(state: &ToolState, headers: &HeaderMap) -> ToolReply {
    if let Err(reason) = authorize_tool(
        headers,
        &state.token,
        &state.sessions,
        state.require_session,
    ) {
        record_reject(&state.storage, "tools/list", reason, &Value::Null).await;
        return ToolReply::Unauthorized(reason);
    }
    ToolReply::Value(json!({ "tools": cogito_core::tools::catalog() }))
}

/// 执行一次工具调用。宿主工具在 `tools`；其余走 core，并按目标行注入无人值守。
pub(crate) async fn reply_tool_call(
    state: &ToolState,
    headers: &HeaderMap,
    name: &str,
    mut arguments: Value,
) -> ToolReply {
    if let Err(reason) = authorize_tool(
        headers,
        &state.token,
        &state.sessions,
        state.require_session,
    ) {
        record_reject(&state.storage, name, reason, &arguments).await;
        return ToolReply::Unauthorized(reason);
    }
    if tools::owns(name) {
        let Some(app) = &state.app else {
            record_call(
                &state.storage,
                name,
                false,
                Some("浏览器工具需要宿主窗口"),
                &arguments,
                0,
            )
            .await;
            return ToolReply::Value(json!({ "ok": false, "error": "浏览器工具需要宿主窗口" }));
        };
        let session = find_session(headers);
        let started = std::time::Instant::now();
        let outcome = tools::call(app, name, &arguments, session.as_deref()).await;
        let duration_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
        return match outcome {
            Some(Ok(value)) => {
                record_call(&state.storage, name, true, None, &arguments, duration_ms).await;
                ToolReply::Value(json!({ "ok": true, "value": value }))
            }
            Some(Err(error)) => {
                record_call(
                    &state.storage,
                    name,
                    false,
                    Some(&error),
                    &arguments,
                    duration_ms,
                )
                .await;
                ToolReply::Value(json!({ "ok": false, "error": error }))
            }
            None => {
                let error = format!("未实现的工具：{name}");
                record_call(
                    &state.storage,
                    name,
                    false,
                    Some(&error),
                    &arguments,
                    duration_ms,
                )
                .await;
                ToolReply::Value(json!({ "ok": false, "error": error }))
            }
        };
    }
    // 目标推进是桥侧事实。会话键同时认原文和剥掉 `goose-acp:` 的 thread id。
    // `.git` 不在这道豁免里（写保护在 core，Locked 一律拒绝）。
    let running = match find_session(headers) {
        Some(session_id) => is_goal_running(&state.storage, &session_id).await,
        None => false,
    };
    inject_unattended(&mut arguments, running);
    match cogito_core::tools::call(state.storage.connection(), name, &arguments).await {
        Ok(value) => {
            if name == knowledge_tools::INGEST
                && value.get("queued").and_then(Value::as_bool) == Some(true)
            {
                if let Some(app) = &state.app {
                    if let Err(error) = app.emit("knowledge://enqueue-ingest", &value) {
                        tracing::warn!("emit knowledge://enqueue-ingest failed: {error}");
                    }
                }
            }
            ToolReply::Value(json!({ "ok": true, "value": value }))
        }
        Err(error) => ToolReply::Value(json!({ "ok": false, "error": error })),
    }
}

// ── 剪藏 / Wiki / agent 运行时 ──────────────────────────────────────────────

static CLIP_RUNNING: AtomicBool = AtomicBool::new(false);

pub fn is_clip_running() -> bool {
    CLIP_RUNNING.load(Ordering::Relaxed)
}

pub(crate) fn mark_clip_running(running: bool) {
    CLIP_RUNNING.store(running, Ordering::Relaxed);
}

/// 状态 JSON 里报告的绑定地址。允许局域网时是 `0.0.0.0`，否则是回环。
pub(crate) fn bind_host_label(allow_lan: bool) -> &'static str {
    if allow_lan { "0.0.0.0" } else { HOST_LOOPBACK }
}

pub(crate) fn bind_host() -> std::net::Ipv4Addr {
    if config_handles().allow_lan_access.load(Ordering::Relaxed) {
        std::net::Ipv4Addr::UNSPECIFIED
    } else {
        std::net::Ipv4Addr::LOCALHOST
    }
}

#[derive(Clone)]
pub(crate) struct WikiHttpState {
    pub(crate) app: Option<AppHandle>,
    pub(crate) storage: Storage,
    pub(crate) api_enabled: Arc<AtomicBool>,
    pub(crate) allow_unauthenticated: Arc<AtomicBool>,
    pub(crate) allow_lan_access: Arc<AtomicBool>,
    pub(crate) mcp_enabled: Arc<AtomicBool>,
    pub(crate) agent_enabled: Arc<AtomicBool>,
    pub(crate) api_token: Arc<Mutex<String>>,
    pub(crate) last_clip_at: Arc<AtomicU64>,
    pub(crate) clip_count: Arc<AtomicU64>,
}

struct WikiHttpConfigHandles {
    api_enabled: Arc<AtomicBool>,
    allow_unauthenticated: Arc<AtomicBool>,
    allow_lan_access: Arc<AtomicBool>,
    mcp_enabled: Arc<AtomicBool>,
    agent_enabled: Arc<AtomicBool>,
    api_token: Arc<Mutex<String>>,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
    boot: Mutex<Option<(AppHandle, Storage)>>,
    last_clip_at: Arc<AtomicU64>,
    clip_count: Arc<AtomicU64>,
}

static CONFIG_HANDLES: OnceLock<WikiHttpConfigHandles> = OnceLock::new();

fn config_handles() -> &'static WikiHttpConfigHandles {
    CONFIG_HANDLES.get_or_init(|| WikiHttpConfigHandles {
        api_enabled: Arc::new(AtomicBool::new(true)),
        // 只读 Wiki API 的默认：未单独关开关时放行。agent 面不读这个值。
        allow_unauthenticated: Arc::new(AtomicBool::new(true)),
        allow_lan_access: Arc::new(AtomicBool::new(false)),
        mcp_enabled: Arc::new(AtomicBool::new(true)),
        agent_enabled: Arc::new(AtomicBool::new(false)),
        api_token: Arc::new(Mutex::new(String::new())),
        shutdown_tx: Mutex::new(None),
        boot: Mutex::new(None),
        last_clip_at: Arc::new(AtomicU64::new(0)),
        clip_count: Arc::new(AtomicU64::new(0)),
    })
}

pub(crate) fn wiki_runtime(app: Option<AppHandle>, storage: Storage) -> WikiHttpState {
    let handles = config_handles();
    WikiHttpState {
        app,
        storage,
        api_enabled: Arc::clone(&handles.api_enabled),
        allow_unauthenticated: Arc::clone(&handles.allow_unauthenticated),
        allow_lan_access: Arc::clone(&handles.allow_lan_access),
        mcp_enabled: Arc::clone(&handles.mcp_enabled),
        agent_enabled: Arc::clone(&handles.agent_enabled),
        api_token: Arc::clone(&handles.api_token),
        last_clip_at: Arc::clone(&handles.last_clip_at),
        clip_count: Arc::clone(&handles.clip_count),
    }
}

pub(crate) fn remember_boot(app: AppHandle, storage: Storage) {
    match config_handles().boot.lock() {
        Ok(mut guard) => *guard = Some((app, storage)),
        Err(error) => log::warn!("wiki http boot lock poisoned: {error}"),
    }
}

pub(crate) fn boot_pair() -> Option<(AppHandle, Storage)> {
    match config_handles().boot.lock() {
        Ok(guard) => guard.clone(),
        Err(error) => {
            log::warn!("wiki http restart: boot lock poisoned: {error}");
            None
        }
    }
}

pub(crate) fn install_shutdown(tx: oneshot::Sender<()>) {
    match config_handles().shutdown_tx.lock() {
        Ok(mut guard) => *guard = Some(tx),
        Err(error) => log::warn!("wiki http shutdown lock poisoned: {error}"),
    }
}

pub(crate) fn take_shutdown() -> Option<oneshot::Sender<()>> {
    match config_handles().shutdown_tx.lock() {
        Ok(mut guard) => guard.take(),
        Err(error) => {
            log::warn!("wiki http shutdown lock poisoned: {error}");
            None
        }
    }
}

/// Wiki 只读 API。`allow_unauthenticated` 为真、或还没配令牌时放行。
///
/// 这里用普通字符串相等：这条面是只读的。agent 面走 [`match_agent_token`]，那条是等长比较。
pub(crate) fn is_wiki_authorized(state: &WikiHttpState, headers: &HeaderMap) -> bool {
    if !state.api_enabled.load(Ordering::Relaxed) {
        return false;
    }
    if state.allow_unauthenticated.load(Ordering::Relaxed) {
        return true;
    }
    let expected = api_token_snapshot(&state.api_token);
    if expected.trim().is_empty() {
        return true;
    }
    let presented = presented_api_token(headers);
    !presented.is_empty() && presented == expected
}

pub(crate) fn is_agent_authorized(state: &WikiHttpState, headers: &HeaderMap) -> bool {
    let expected = api_token_snapshot(&state.api_token);
    match_agent_token(&expected, headers)
}

/// agent 代理的准入顺序。状态页和预检不要求令牌；局域网在开关判断之前拒绝。
pub(crate) enum AgentAdmit {
    Options,
    Status,
    ForbiddenLan,
    Disabled,
    Unauthorized,
    AgentdDown,
    Forward,
}

pub(crate) fn admit_agent(
    state: &WikiHttpState,
    method_is_options: bool,
    is_status: bool,
    headers: &HeaderMap,
    agentd_ready: bool,
) -> AgentAdmit {
    if method_is_options {
        return AgentAdmit::Options;
    }
    if is_status {
        return AgentAdmit::Status;
    }
    if state.allow_lan_access.load(Ordering::Relaxed) {
        return AgentAdmit::ForbiddenLan;
    }
    if !state.agent_enabled.load(Ordering::Relaxed) {
        return AgentAdmit::Disabled;
    }
    if !is_agent_authorized(state, headers) {
        return AgentAdmit::Unauthorized;
    }
    if !agentd_ready {
        return AgentAdmit::AgentdDown;
    }
    AgentAdmit::Forward
}

pub(crate) enum ClipAccept {
    Stored,
    Empty,
    EmitFailed,
}

pub(crate) fn accept_clip(state: &WikiHttpState, body: &ClipPayload) -> ClipAccept {
    if body.title.trim().is_empty() && body.markdown.trim().is_empty() {
        return ClipAccept::Empty;
    }
    let Some(app) = state.app.as_ref() else {
        log::error!("knowledge://clip emit failed: 没有宿主窗口");
        return ClipAccept::EmitFailed;
    };
    if let Err(error) = app.emit("knowledge://clip", body) {
        log::error!("knowledge://clip emit failed: {error}");
        return ClipAccept::EmitFailed;
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    state.last_clip_at.store(now, Ordering::Relaxed);
    state.clip_count.fetch_add(1, Ordering::Relaxed);
    ClipAccept::Stored
}

pub(crate) async fn list_wiki_spaces(
    storage: &Storage,
) -> Result<Vec<cogito_database::entity::knowledge_space::Model>, String> {
    cogito_core::knowledge::Service::toListSpaces(storage.connection())
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn search_wiki(
    storage: &Storage,
    query: &str,
    space_id: Option<&str>,
    top_k: Option<u32>,
) -> Result<Vec<cogito_core::knowledge::Hit>, String> {
    let limit = top_k.unwrap_or(20).clamp(1, 100) as usize;
    cogito_core::knowledge::Service::toSearch(storage.connection(), query, space_id, limit)
        .await
        .map_err(|error| error.to_string())
}

pub(crate) fn wiki_status() -> Value {
    let handles = config_handles();
    let allow_lan = handles.allow_lan_access.load(Ordering::Relaxed);
    json!({
        "running": is_clip_running(),
        "port": clip_port(),
        "enabled": handles.api_enabled.load(Ordering::Relaxed),
        "allowUnauthenticated": handles.allow_unauthenticated.load(Ordering::Relaxed),
        "allowLanAccess": allow_lan,
        "mcpEnabled": handles.mcp_enabled.load(Ordering::Relaxed),
        "agentEnabled": handles.agent_enabled.load(Ordering::Relaxed),
        "bindHost": bind_host_label(allow_lan),
        "authConfigured": is_api_token_configured(&handles.api_token),
        "clipHealth": format!("http://127.0.0.1:{}/health", clip_port()),
        "apiHealth": format!("http://127.0.0.1:{}/api/v1/health", clip_port()),
    })
}

/// 写入进程内开关。返回是否需要重绑端口（仅局域网开关发生变化时）。
pub(crate) fn store_wiki_config(patch: WikiHttpConfigPatch) -> Result<bool, String> {
    let handles = config_handles();
    if let Some(enabled) = patch.enabled {
        handles.api_enabled.store(enabled, Ordering::Relaxed);
    }
    if let Some(allow) = patch.allow_unauthenticated {
        handles
            .allow_unauthenticated
            .store(allow, Ordering::Relaxed);
    }
    if let Some(mcp) = patch.mcp_enabled {
        handles.mcp_enabled.store(mcp, Ordering::Relaxed);
    }
    if let Some(agent) = patch.agent_enabled {
        handles.agent_enabled.store(agent, Ordering::Relaxed);
    }
    let mut need_rebind = false;
    if let Some(allow_lan) = patch.allow_lan_access {
        let previous = handles.allow_lan_access.swap(allow_lan, Ordering::Relaxed);
        need_rebind = previous != allow_lan;
    }
    if let Some(token) = patch.token {
        let mut guard = handles
            .api_token
            .lock()
            .map_err(|error| format!("api token lock: {error}"))?;
        *guard = token;
    }
    Ok(need_rebind)
}

#[cfg(test)]
mod spec {
    use axum::http::{HeaderMap, HeaderName, HeaderValue, header};

    use super::*;

    fn headers_with(name: HeaderName, value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            name,
            HeaderValue::from_bytes(value.as_bytes()).expect("合法的 header 值"),
        );
        headers
    }

    #[test]
    fn token_compare_is_exact() {
        assert!(token_matches("abc", "abc"));
        assert!(!token_matches("abc", "abd"));
        assert!(!token_matches("abc", "abcd"));
        assert!(!token_matches("abc", ""));
    }

    /// 没配令牌 = 关闭 agent 面。写成「空就放行」等于装完客户端就有一个能改文件的入口。
    #[test]
    fn agent_token_rejects_when_not_configured() {
        assert!(!match_agent_token("", &HeaderMap::new()));
        assert!(!match_agent_token(
            "   ",
            &headers_with(header::AUTHORIZATION, "Bearer whatever")
        ));
    }

    #[test]
    fn agent_token_accepts_bearer_and_x_api_token() {
        assert!(match_agent_token(
            "abc",
            &headers_with(header::AUTHORIZATION, "Bearer abc")
        ));
        assert!(match_agent_token(
            "abc",
            &headers_with(HeaderName::from_static("x-api-token"), "abc")
        ));
    }

    #[test]
    fn agent_token_rejects_mismatch_and_missing() {
        assert!(!match_agent_token(
            "abc",
            &headers_with(header::AUTHORIZATION, "Bearer abd")
        ));
        assert!(!match_agent_token("abc", &HeaderMap::new()));
        assert!(!match_agent_token(
            "abc",
            &headers_with(header::AUTHORIZATION, "abc")
        ));
    }

    #[test]
    fn loopback_host_rule_allows_localhost_with_or_without_port() {
        assert!(host_is_loopback("127.0.0.1"));
        assert!(host_is_loopback("127.0.0.1:19828"));
        assert!(host_is_loopback("localhost"));
        assert!(host_is_loopback("localhost:19829"));
        assert!(!host_is_loopback("evil.example"));
        assert!(!host_is_loopback("evil.example:443"));
        assert!(request_host_allowed(&HeaderMap::new()));
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("localhost:19828"));
        assert!(request_host_allowed(&headers));
    }

    #[test]
    fn session_thread_key_strips_goose_acp_prefix() {
        assert_eq!(session_thread_key("goose-acp:t1"), "t1");
        assert_eq!(session_thread_key("  t1  "), "t1");
        assert_eq!(session_thread_key("goose-acp:   "), "");
    }

    #[test]
    fn session_registry_keeps_only_recent_entries() {
        let sessions = SessionRegistry::default();
        for index in 0..(SESSION_LIMIT + 5) {
            sessions.register(&format!("goose-acp:{index}"));
        }
        assert!(!sessions.contains("goose-acp:0"), "最早的会话应被挤掉");
        assert!(sessions.contains(&format!("goose-acp:{SESSION_LIMIT}")));
    }
}
