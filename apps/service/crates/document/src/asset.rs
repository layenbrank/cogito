//! 资产自身的**词汇**：状态、可见性，以及 `viewers` 这一列的编解码。
//!
//! 这两个枚举是**库里的字面量**（`asset.status` / `asset.visibility` 存的是字符串），
//! 同时也是 openapi 里的枚举 —— 所以定义在这里、契约直接引用，避免「库认一套、文档写一套」。
//! 读库遇到未知值的兜底方向是刻意不对称的：降级成保守值无害，但把一个字符串当真写进去
//! 猜错方向就是权限事故（见 [`Visibility::parse`]）。

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum UploadStatus {
    Pending,
    Uploading,
    Completed,
    /// 整文件秒传：会话行保留，后续 chunk/progress 幂等成功
    Superseded,
    Failed,
    Expired,
}

impl UploadStatus {
    #[must_use]
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Uploading => "UPLOADING",
            Self::Completed => "COMPLETED",
            Self::Superseded => "SUPERSEDED",
            Self::Failed => "FAILED",
            Self::Expired => "EXPIRED",
        }
    }

    #[must_use]
    pub fn from_db(s: &str) -> Self {
        match s {
            "PENDING" => Self::Pending,
            "UPLOADING" => Self::Uploading,
            "COMPLETED" => Self::Completed,
            "SUPERSEDED" => Self::Superseded,
            "FAILED" => Self::Failed,
            "EXPIRED" => Self::Expired,
            other => {
                tracing::warn!(status = other, "unknown asset status");
                Self::Failed
            }
        }
    }

    /// COMPLETED / SUPERSEDED：在途分片应幂等成功，不再写入
    #[must_use]
    pub fn is_terminal_ok(&self) -> bool {
        matches!(self, Self::Completed | Self::Superseded)
    }
}

/// 资产可见性：私有 / 公开 / 指定用户
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Default, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Visibility {
    /// 仅创建者可下载（默认）
    #[default]
    Private,
    /// 任意已登录或匿名用户可下载
    Public,
    /// 创建者 + `viewers` 列表中的用户可下载
    Restricted,
}

impl Visibility {
    #[must_use]
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Private => "PRIVATE",
            Self::Public => "PUBLIC",
            Self::Restricted => "RESTRICTED",
        }
    }

    /// 认识的字面量就认，不认识返回 `None`。
    ///
    /// 与 [`Self::from_db`] 的差别是**不兜底**：读库遇到脏值降级成 PRIVATE 是无害的保守选择，
    /// 但要把一个字符串当真写成可见性（或写进令牌）时，猜错方向就是权限事故，
    /// 所以调用方必须自己处理「不认识」。
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "PRIVATE" => Some(Self::Private),
            "PUBLIC" => Some(Self::Public),
            "RESTRICTED" => Some(Self::Restricted),
            _ => None,
        }
    }

    #[must_use]
    pub fn from_db(s: &str) -> Self {
        Self::parse(s).unwrap_or_else(|| {
            tracing::warn!(visibility = s, "unknown asset visibility; treat as PRIVATE");
            Self::Private
        })
    }
}

/// `asset.viewers` 列 → 用户 id 列表；列不存在或形状不对都当作空（权限侧只会更严）。
#[must_use]
pub fn viewers_from_json(value: &Option<sea_orm::prelude::Json>) -> Vec<Uuid> {
    let Some(json) = value else {
        return Vec::new();
    };
    serde_json::from_value::<Vec<Uuid>>(json.clone()).unwrap_or_default()
}

/// 用户 id 列表 → `asset.viewers` 列；空列表写 `None`（与「没指定用户」同义）。
#[must_use]
pub fn viewers_to_json(ids: &[Uuid]) -> Option<sea_orm::prelude::Json> {
    if ids.is_empty() {
        return None;
    }
    Some(serde_json::to_value(ids).unwrap_or(serde_json::Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_db_maps_known_status() {
        assert_eq!(UploadStatus::from_db("PENDING"), UploadStatus::Pending);
        assert_eq!(UploadStatus::from_db("EXPIRED"), UploadStatus::Expired);
        assert_eq!(
            UploadStatus::from_db("SUPERSEDED"),
            UploadStatus::Superseded
        );
        assert!(UploadStatus::Superseded.is_terminal_ok());
        assert!(UploadStatus::Completed.is_terminal_ok());
        assert!(!UploadStatus::Uploading.is_terminal_ok());
    }

    #[test]
    fn from_db_unknown_is_failed() {
        assert_eq!(UploadStatus::from_db("bogus"), UploadStatus::Failed);
    }

    #[test]
    fn visibility_defaults_private() {
        assert_eq!(Visibility::default(), Visibility::Private);
        assert_eq!(Visibility::from_db("bogus"), Visibility::Private);
        assert_eq!(Visibility::from_db("PUBLIC"), Visibility::Public);
        assert_eq!(Visibility::from_db("RESTRICTED"), Visibility::Restricted);
    }

    /// 写路径用 `parse`：不认识就是 `None`，绝不悄悄降级成某个可见性。
    #[test]
    fn parse_rejects_unknown_visibility() {
        assert_eq!(Visibility::parse("PRIVATE"), Some(Visibility::Private));
        assert_eq!(Visibility::parse("PUBLIC"), Some(Visibility::Public));
        assert_eq!(
            Visibility::parse("RESTRICTED"),
            Some(Visibility::Restricted)
        );
        assert_eq!(Visibility::parse("public"), None);
        assert_eq!(Visibility::parse("INTERNAL"), None);
        assert_eq!(Visibility::parse(""), None);
    }

    #[test]
    fn viewers_round_trip_through_the_json_column() {
        let ids = vec![Uuid::new_v4(), Uuid::new_v4()];
        let json = viewers_to_json(&ids);
        assert!(json.is_some());
        assert_eq!(viewers_from_json(&json), ids);
        // 空列表写 None：与「没指定用户」同义，读回来也是空
        assert_eq!(viewers_to_json(&[]), None);
        assert!(viewers_from_json(&None).is_empty());
    }
}
