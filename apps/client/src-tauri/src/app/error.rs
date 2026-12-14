//! IPC 错误信封：`{ code, message, details? }`。
//!
//! 为什么要有它：命令层原本一律 `Result<T, String>`（全仓 346 处），前端只能拿到一句
//! 自由文本 —— 既不能按类型分支，也不能稳定埋点。这里给出**结构化错误**的唯一形状，
//! 与 `@cogito/agent-protocol/failure` 的 `FailureCode` 同一套词表。
//!
//! 迁移策略（不搞大爆炸）：
//! - 新增 / 改动的命令用 `AppResult<T>`；
//! - 内部 `?` 出来的 `String` 由 `From<String>` 兜住，归到 `internal`；
//! - 前端 `toReadFailure()` 同时吃字符串与对象，所以分批迁移期间两侧都不会崩。

use serde::ser::{Serialize, SerializeStruct, Serializer};
use serde_json::Value;

/// 失败归因：与前端 `FailureCode` 对齐（前端多出 `unknown`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureCode {
    Cancelled,
    Timeout,
    Connection,
    Permission,
    Provider,
    Tool,
    Validation,
    NotFound,
    Conflict,
    Internal,
}

impl FailureCode {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            FailureCode::Cancelled => "cancelled",
            FailureCode::Timeout => "timeout",
            FailureCode::Connection => "connection",
            FailureCode::Permission => "permission",
            FailureCode::Provider => "provider",
            FailureCode::Tool => "tool",
            FailureCode::Validation => "validation",
            FailureCode::NotFound => "not_found",
            FailureCode::Conflict => "conflict",
            FailureCode::Internal => "internal",
        }
    }
}

/// 命令层错误：`code` 驱动前端分支，`message` 只给人看。
#[derive(Debug, Clone)]
pub struct AppError {
    pub code: FailureCode,
    pub message: String,
    pub details: Option<Value>,
}

impl AppError {
    #[must_use]
    pub fn new(code: FailureCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    #[must_use]
    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    #[must_use]
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(FailureCode::Internal, message)
    }

    #[must_use]
    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(FailureCode::Validation, message)
    }

    #[must_use]
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(FailureCode::NotFound, message)
    }
}

/// 旧代码的 `String` 错误统一归到 `internal`：先把形状统一，再逐个命令细化 code。
impl From<String> for AppError {
    fn from(message: String) -> Self {
        Self::internal(message)
    }
}

impl From<&str> for AppError {
    fn from(message: &str) -> Self {
        Self::internal(message)
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for AppError {}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let fields = if self.details.is_some() { 3 } else { 2 };
        let mut state = serializer.serialize_struct("AppError", fields)?;
        state.serialize_field("code", self.code.as_str())?;
        state.serialize_field("message", &self.message)?;
        if let Some(details) = &self.details {
            state.serialize_field("details", details)?;
        }
        state.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serializes_to_code_and_message() {
        let value = serde_json::to_value(AppError::validation("缺参数")).unwrap();
        assert_eq!(value["code"], "validation");
        assert_eq!(value["message"], "缺参数");
        assert!(value.get("details").is_none());
    }

    #[test]
    fn keeps_details_when_present() {
        let error = AppError::internal("boom").with_details(json!({ "hint": "重试" }));
        let value = serde_json::to_value(error).unwrap();
        assert_eq!(value["code"], "internal");
        assert_eq!(value["details"]["hint"], "重试");
    }

    #[test]
    fn string_errors_land_in_internal() {
        let error: AppError = String::from("agentd 未就绪").into();
        assert_eq!(error.code, FailureCode::Internal);
        assert_eq!(error.message, "agentd 未就绪");
    }

    #[test]
    fn every_code_has_a_wire_name() {
        let codes = [
            FailureCode::Cancelled,
            FailureCode::Timeout,
            FailureCode::Connection,
            FailureCode::Permission,
            FailureCode::Provider,
            FailureCode::Tool,
            FailureCode::Validation,
            FailureCode::NotFound,
            FailureCode::Conflict,
            FailureCode::Internal,
        ];
        for code in codes {
            assert!(!code.as_str().is_empty());
        }
    }
}
