//! 上传领域错误 → Exception

use uuid::Uuid;

use crate::filters::exception::Exception;
use crate::utils::code::{business, request, resource};

#[derive(Debug, thiserror::Error)]
pub enum UploadError {
    #[error("{0}")]
    BadRequest(String),
    #[error("资源不存在")]
    NotFound,
    #[error("上传会话不存在或已结束")]
    SessionGone,
    #[error("无权操作该上传会话")]
    Forbidden,
    /// 资产可见性写入被拒：只有创建者能改自己资产的可见性。
    #[error("无权写入该资产")]
    AssetForbidden,
    #[error("创建者 ID 无效")]
    InvalidCreator,
    #[error("资源 ID 无效")]
    InvalidId,
    #[error("数据库错误: {0}")]
    Database(String),
    #[error("存储错误: {0}")]
    Storage(String),
    /// 元数据在、字节不在：上传资产的内容被丢过（目录没持久化、换机器、误清）。
    /// 语义上是「这个资源的内容已经没了」，不是「请求参数不对」。
    #[error("文件内容不存在: {0}")]
    ContentMissing(String),
    #[error("文件完整性校验失败")]
    ChecksumFailed,
    #[error("内部错误: {0}")]
    Internal(String),
}

impl UploadError {
    pub fn parse_user_id(id: &str) -> Result<Uuid, Self> {
        Uuid::parse_str(id).map_err(|_| UploadError::InvalidCreator)
    }

    pub fn parse_asset_id(id: &str) -> Result<Uuid, Self> {
        Uuid::parse_str(id).map_err(|_| UploadError::InvalidId)
    }
}

impl From<std::io::Error> for UploadError {
    fn from(err: std::io::Error) -> Self {
        UploadError::Storage(err.to_string())
    }
}

/// 资产规则判出来的失败 → 本模块的错误词汇。
///
/// 两边变体一一对应（`BadRequest` → 400、`Forbidden` → 403），所以这里没有默认分支：
/// crate 那边新增变体时，这里会编译不过，而不是被悄悄折成 500。
impl From<document::DocumentError> for UploadError {
    fn from(err: document::DocumentError) -> Self {
        match err {
            document::DocumentError::BadRequest(msg) => Self::BadRequest(msg),
            document::DocumentError::Forbidden => Self::Forbidden,
            document::DocumentError::NotFound => Self::NotFound,
            document::DocumentError::SessionGone => Self::SessionGone,
            document::DocumentError::Database(err) => Self::Database(err.to_string()),
            document::DocumentError::ContentMissing(hash) => Self::ContentMissing(hash),
            document::DocumentError::ChecksumFailed => Self::ChecksumFailed,
            document::DocumentError::Storage(msg) => Self::Storage(msg),
        }
    }
}

impl From<UploadError> for Exception {
    fn from(err: UploadError) -> Self {
        match err {
            UploadError::BadRequest(msg) => {
                Exception::custom(request::INVALID_PARAMETER_VALUE, msg)
            }
            UploadError::NotFound => {
                Exception::custom(business::upload::FILE_NOT_FOUND, "资源不存在")
            }
            UploadError::ContentMissing(hash) => {
                // 元数据在、字节不在：日志留下是哪个对象，免得只剩一句「文件没了」
                tracing::warn!(cas_hash = %hash, "upload content missing in CAS");
                Exception::custom(business::upload::FILE_NOT_FOUND, "文件内容已不存在")
            }
            UploadError::SessionGone => {
                Exception::custom(business::upload::SESSION_GONE, "上传会话不存在或已结束")
            }
            UploadError::Forbidden => {
                Exception::custom(resource::ACCESS_RESTRICTED, "无权操作该上传会话")
            }
            UploadError::AssetForbidden => {
                Exception::custom(resource::ACCESS_RESTRICTED, "无权写入该资产")
            }
            UploadError::InvalidCreator => {
                Exception::custom(request::INVALID_PARAMETER_VALUE, "创建者 ID 无效")
            }
            UploadError::InvalidId => {
                Exception::custom(request::INVALID_PARAMETER_VALUE, "资源 ID 无效")
            }
            UploadError::Database(msg) => Exception::database(msg),
            UploadError::Storage(msg) => {
                tracing::error!(error = %msg, "upload storage error");
                Exception::custom(business::upload::UPLOAD_FAILED, "文件上传失败")
            }
            UploadError::ChecksumFailed => {
                Exception::custom(business::upload::CHECKSUM_FAILED, "文件完整性校验失败")
            }
            UploadError::Internal(msg) => Exception::internal_from(msg),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_gone_uses_dedicated_code() {
        let body = Exception::from(UploadError::SessionGone);
        assert_eq!(body.code, business::upload::SESSION_GONE);
        assert_eq!(body.msg, "上传会话不存在或已结束");
    }

    #[test]
    fn database_error_hides_internals() {
        let body = Exception::from(UploadError::Database(
            "relation \"x\" does not exist".into(),
        ));
        assert_eq!(body.msg, "数据库错误");
        assert!(!body.msg.contains("relation"));
    }
}
