//! app 内 loopback 桥。
//!
//! 存在的理由：`cogito-mcp` 是独立进程，但它不能直接打开 `cogito-client.db` ——
//! 否则会出现第二个写者，绕过 store 事件与事务语义。桥把「读工具」收回 app 进程，
//! 侧车只做协议适配（MCP stdio ↔ HTTP）。
//!
//! 边界：只绑 `127.0.0.1`、每次启动轮换 token、校验 `Host` 必须是本机（挡 DNS rebinding）、
//! 不挂 CORS（浏览器同源策略下外部页面无法读取响应）。
//! 令牌本身落 `<appLocalData>/bridge/token`（仅当前用户可读），不经过渲染进程。
//!
//! 分层只在这里装配：
//! - `constant` 线协议常量
//! - `schema` 请求 / 响应类型
//! - `controller` HTTP 路由与状态码
//! - `service` 鉴权、Host、目标推进、令牌比较、宿主工具
//! - `repository` `agent_goal` 查询
//!
//! 单测过滤器（`bridge::http` / `bridge::clip` / `bridge::agent` 已随文件拆开）：
//! `bridge::controller::tool::spec`、`bridge::controller::clip::spec`、
//! `bridge::controller::agent::spec`、`bridge::service::spec`、
//! `bridge::service::tools::spec`、`bridge::token::spec`。
//! `bridge::` 仍覆盖以上全部。

pub mod command;
mod constant;
mod controller;
mod repository;
mod schema;
pub mod service;
pub mod token;

pub use controller::clip::{clip_port, start as start_clip_server};
pub use controller::tool::start;
pub use schema::{BridgeInfo, ClipPayload};
pub use service::{BridgeState, SessionRegistry, is_clip_running as clip_is_running};
