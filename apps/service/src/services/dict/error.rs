//! 字典域的失败类型。
//!
//! 单独一层是为了让 [`super::repository`] 与 [`super::service`] 都能产出同一个错误，
//! 而不必让数据访问层反过来依赖业务层。

use crate::filters::exception::Exception;
use crate::utils::code::{data, request};

#[derive(Debug, thiserror::Error)]
pub enum DictError {
    #[error("Invalid parameter: {0}")]
    BadParam(String),
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("Conflict: {0}")]
    Conflict(String),
    #[error("Database error: {0}")]
    Db(String),
}

impl From<DictError> for Exception {
    fn from(err: DictError) -> Self {
        match err {
            DictError::BadParam(msg) => Exception::custom(request::INVALID_PARAMETER_VALUE, msg),
            DictError::NotFound(msg) => Exception::not_found(msg),
            DictError::Conflict(msg) => Exception::custom(data::DUPLICATE_DATA, msg),
            DictError::Db(msg) => Exception::database(msg),
        }
    }
}
