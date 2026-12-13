//! 文档与资产能力内核（数据所有权见 README.md）。
//!
//! 状态：**规则与词汇已迁入**（B5a）。`asset` / `chunk` 的落库（B5b）与对象存储端口随
//! P3b 继续从 `service/src/services/upload` 迁入。
//!
//! 迁入之前：不要在 `service/src/services/**` 里新增资产 / 切片 / 索引逻辑，
//! 也不要在这里堆放未接线的脚手架——`pnpm arch` 会检查两侧。

pub mod asset;
pub mod blob;
pub mod error;
pub mod persistence;
pub mod validation;

pub use asset::{UploadStatus, Visibility, viewers_from_json, viewers_to_json};
pub use blob::{CasStore, content_hash};
pub use error::DocumentError;
pub use persistence::NewAsset;
