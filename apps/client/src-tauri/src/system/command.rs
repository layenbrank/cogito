use serde::{Deserialize, Serialize};
use serde_json::json;

use std::time::Duration;

use crate::app::error::AppResult;
use crate::utils::agentd::{self, AgentdEndpoint, AgentdState};
use crate::utils::goose_permissions::GoosePermissions;
use crate::utils::ipc;
use crate::utils::sidecar::{self, SIDECAR_SHUTDOWN_TIMEOUT, SidecarState};

const ALLOWED_MODULES: &[&str] = &["morph", "capture", "scan", "file"];

#[derive(Debug, Deserialize, Serialize)]
pub struct Memory {
    total: u64,
    used: u64,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Swap {
    total: u64,
    used: u64,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Cpu {
    brand: String,
    frequency: u64,
    cores: usize,
    arch: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct OsContext {
    #[serde(rename = "OS")]
    pub os: String,
    pub version: String,
    pub kernel: String,
    pub hostname: String,
    #[serde(rename = "CPU")]
    pub cpu: Cpu,
    pub memory: Memory,
    pub swap: Swap,
}

#[tauri::command(rename = "system:greet")]
pub fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command(rename = "system:os")]
pub fn os() -> AppResult<OsContext> {
    let resp = ipc::invoke_with("scan", Some("os"), json!({}))?;
    if !resp.ok {
        return Err(resp
            .error
            .unwrap_or_else(|| "scan.os 失败".to_string())
            .into());
    }
    let data = resp.data.ok_or_else(|| "scan.os 未返回 data".to_string())?;
    Ok(serde_json::from_value(data).map_err(|e| format!("解析 OsContext 失败: {e}"))?)
}

/// 路径是否存在。Rust 侧存在性探测的唯一入口：渲染进程不许再引 `plugin-fs`（S1/1A）。
#[tauri::command(rename = "system:path-exists")]
pub fn path_exists(path: String) -> bool {
    let trimmed = path.trim();
    !trimmed.is_empty() && std::path::Path::new(trimmed).exists()
}

/// `None` = 启动中；`Some(true/false)` = 已结束。以管道连通性为准。
#[tauri::command(rename = "ipc:ready")]
pub fn ipc_ready(state: tauri::State<'_, SidecarState>) -> Option<bool> {
    if state.probe() {
        return Some(true);
    }
    state.status()
}

#[tauri::command(rename = "ipc:invoke")]
pub async fn ipc_invoke(
    module: String,
    args: serde_json::Value,
    action: Option<String>,
) -> Result<ipc::IpcResponse, String> {
    if !ALLOWED_MODULES.contains(&module.as_str()) {
        return Err(format!("IPC 模块不允许: {module}"));
    }
    if let Some(ref act) = action {
        if act.contains('.') {
            return Err("IPC action 不得包含 '.'".into());
        }
    }
    tokio::task::spawn_blocking(move || ipc::invoke_with(&module, action.as_deref(), args))
        .await
        .map_err(|e| format!("IPC 线程异常: {e}"))?
}

/// 从前端控制托盘图标徽章状态
#[tauri::command(rename = "tray:update-badge")]
pub fn tray_set_badge(app: tauri::AppHandle, has_badge: bool) {
    crate::ui::tray::set_badge(&app, has_badge);
}

/// 停止 corex-daemon 并等待进程退出（更新安装前调用）。
///
/// 超时仍返回 `Ok`，由 NSIS PREINSTALL hook 兜底，避免卡死更新。
#[tauri::command(rename = "sidecar:shutdown")]
pub async fn sidecar_shutdown(app: tauri::AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let _ = sidecar::shutdown_and_wait(&app, SIDECAR_SHUTDOWN_TIMEOUT);
    })
    .await
    .map_err(|e| format!("sidecar shutdown 线程异常: {e}"))?;
    Ok(())
}

/// agentd 状态：`None` = 启动中；`Some(true/false)` = 已结束。
///
/// 与旧 `goose:ready` 同构：前端 `waitGooseReady` 拿它做兜底轮询（事件可能早于订阅）。
#[tauri::command(rename = "agentd:ready")]
pub fn agentd_ready(state: tauri::State<'_, AgentdState>) -> Option<bool> {
    state.status()
}

/// 连 agentd 需要的 baseUrl / token / pid / version。
///
/// 令牌只经这条 IPC 交给渲染进程（它要自己发 HTTP/SSE）；不再像 goose 那样带在 url 里。
#[tauri::command(rename = "agentd:endpoint")]
pub fn agentd_endpoint(state: tauri::State<'_, AgentdState>) -> AppResult<AgentdEndpoint> {
    Ok(state
        .endpoint()
        .ok_or_else(|| "agentd 未就绪".to_string())?)
}

/// 已发生的自动重启次数（诊断页展示，用来判断是不是在反复崩）。
#[tauri::command(rename = "agentd:restarts")]
pub fn agentd_restarts(state: tauri::State<'_, AgentdState>) -> u32 {
    state.restarts()
}

/// 整体重启 agentd（计数清零）。
#[tauri::command(rename = "agentd:restart")]
pub async fn agentd_restart(app: tauri::AppHandle) -> AppResult<()> {
    Ok(agentd::restart(&app).await?)
}

/// 只重启 agentd 内层的 goose（换 provider / 换模型后用）。
#[tauri::command(rename = "agentd:restart-goose")]
pub async fn agentd_restart_goose(app: tauri::AppHandle) -> AppResult<()> {
    Ok(agentd::restart_goose(&app).await?)
}

/// 安装更新前停止 agentd（含内层 goose），并等进程真正退出。
#[tauri::command(rename = "agentd:shutdown")]
pub async fn agentd_shutdown(app: tauri::AppHandle) -> AppResult<()> {
    tokio::task::spawn_blocking(move || {
        let _ = agentd::shutdown_and_wait(&app, Duration::from_secs(5));
    })
    .await
    .map_err(|error| format!("agentd shutdown 线程异常: {error}"))?;
    Ok(())
}

/// goose 审批偏好快照：`permission.yaml` 的 `user`（用户手动记的，优先级最高）与
/// `smart_approve`（goose 的 LLM 判定缓存）两段。
///
/// 为什么前端需要这个：`user` 段命中后 goose 直接按它执行，**不再发审批请求**，
/// 于是「工具不弹审批 / 直接被拒」在 UI 上完全无迹可循。
#[tauri::command(rename = "goose:permissions:read")]
pub fn goose_permissions_read(app: tauri::AppHandle) -> AppResult<GoosePermissions> {
    Ok(crate::utils::goose_permissions::read(&app)?)
}

/// 重置手动审批偏好：备份后删掉 `permission.yaml`，并重启内层 goose 让新表生效。
///
/// 重启不能省：`PermissionManager` 在进程内缓存整个表，删文件对已跑起来的进程无效。
/// 封在这里而不是交给前端串两步，是为了让「删了必须重启」不可能被漏掉。
///
/// 返回备份文件路径；原本没有该文件时返回 `None`（也不重启）。
#[tauri::command(rename = "goose:permissions:reset")]
pub async fn goose_permissions_reset(app: tauri::AppHandle) -> AppResult<Option<String>> {
    let backup = crate::utils::goose_permissions::reset(&app)?;
    if backup.is_some() {
        agentd::restart_goose(&app).await?;
    }
    Ok(backup)
}

#[tauri::command(rename = "secret:find")]
pub fn secret_get(service: String, account: String) -> Result<Option<String>, String> {
    crate::utils::secret::get_secret(&service, &account)
}

#[tauri::command(rename = "secret:write")]
pub fn secret_set(service: String, account: String, secret: String) -> Result<(), String> {
    crate::utils::secret::set_secret(&service, &account, &secret)
}

#[tauri::command(rename = "secret:remove")]
pub fn secret_delete(service: String, account: String) -> Result<(), String> {
    crate::utils::secret::delete_secret(&service, &account)
}

/// 登录/刷新令牌时，把 JWT 原子写到 `<appData>/cogito/jwt`，供 goose 的 token helper 读取。
#[tauri::command(rename = "cogito:token:write")]
pub fn cogito_token_write(app: tauri::AppHandle, token: String) -> Result<(), String> {
    crate::utils::cogito_token::write_jwt(&app, &token)
}

/// 退出登录时清掉 JWT 文件。
#[tauri::command(rename = "cogito:token:clear")]
pub fn cogito_token_clear(app: tauri::AppHandle) -> Result<(), String> {
    crate::utils::cogito_token::clear_jwt(&app)
}

/// 幂等注册 cogito 网关 provider：写声明式 JSON，有变化才重启 goose。返回是否重启过。
/// `force` 为真时即使 JSON 已一致也重启（修复 goose 未加载自定义 provider 的裂隙）。
///
/// IPC 键名跟 Tauri 默认：`tenant_id` → `tenantId`（不是业务侧的 `tenantID`）。
#[tauri::command(rename = "cogito:provider:ensure")]
pub async fn cogito_provider_ensure(
    app: tauri::AppHandle,
    tenant_id: String,
    base_url: String,
    models: Vec<String>,
    context_windows: Option<std::collections::HashMap<String, u64>>,
    force: Option<bool>,
) -> Result<bool, String> {
    crate::utils::cogito_provider::ensure_provider(
        &app,
        &tenant_id,
        &base_url,
        &models,
        &context_windows.unwrap_or_default(),
        force.unwrap_or(false),
    )
    .await
}

/// 租户切换：只更新 provider 的 `X-Tenant-ID` 头，必要时重启 goose。返回是否重启过。
/// IPC 键名：`tenantId`（见 `cogito_provider_ensure`）。
#[tauri::command(rename = "cogito:provider:update-tenant")]
pub async fn cogito_provider_set_tenant(
    app: tauri::AppHandle,
    tenant_id: String,
) -> Result<bool, String> {
    crate::utils::cogito_provider::set_tenant(&app, &tenant_id).await
}

/// 探测本机 Cursor Agent CLI（`agent status`）：安装路径、是否已登录、是否有 CURSOR_API_KEY。
#[tauri::command(rename = "cursor-agent:status")]
pub async fn cursor_agent_status() -> Result<crate::utils::cursor_agent::CursorAgentStatus, String>
{
    tokio::task::spawn_blocking(crate::utils::cursor_agent::find_status)
        .await
        .map_err(|error| format!("cursor-agent status 线程异常: {error}"))
}

/// 应用出站代理环境变量（HTTP_PROXY / HTTPS_PROXY / NO_PROXY）。
#[tauri::command(rename = "system:proxy-apply")]
pub fn proxy_apply(config: crate::system::proxy::ProxyConfig) -> String {
    crate::system::proxy::apply_proxy_env(&config)
}

/// 读取当前进程代理相关 env（调试用）。
#[tauri::command(rename = "system:proxy-status")]
pub fn proxy_status() -> serde_json::Value {
    serde_json::json!({
        "httpProxy": std::env::var("HTTP_PROXY").ok(),
        "httpsProxy": std::env::var("HTTPS_PROXY").ok(),
        "noProxy": std::env::var("NO_PROXY").ok(),
    })
}
