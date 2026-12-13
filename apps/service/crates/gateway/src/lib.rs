//! 模型网关能力内核（数据所有权见 README.md）。
//!
//! 本 crate 只装**与 HTTP 无关**的部分：目录规则（能力声明怎么解释、谁能用哪行模型）、
//! 带作用域事务的目录查询、上游用量字段的解析、用量与审计的落库。路由编排、SSE 直传
//! 与契约类型留在 api 侧（`apps/service/src/services/gateway`）——它们要 HTTP 请求上下文，
//! 而这个 crate 要能被 worker / orchestrator 原样复用。
//!
//! 状态：**迁入进行中**（P3b）。已迁入 `admin` / `catalog` / `lookup` / `persistence` /
//! `usage`；出站编排（`prepare` / `assemble`）与 SSE 仍在 api 侧。

pub mod admin;
pub mod catalog;
pub mod lookup;
pub mod persistence;
pub mod usage;

pub use catalog::{AUTO_MODEL_NAME, CatalogError, ModelCapability, role_allowed};
pub use lookup::{
    LookupError, find_model, find_model_by_id, find_provider_name, pick_auto_model, provider_names,
    visible_models,
};
pub use persistence::{UsageInput, record_audit, record_usage};
pub use usage::TokenUsage;
