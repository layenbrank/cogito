//! 异常上报域的失败类型。

use crate::filters::exception::Exception;
use crate::utils::code::{data, request, resource};

#[derive(Debug, thiserror::Error)]
pub enum ReportError {
    #[error("{0}")]
    BadParam(String),
    #[error("异常事件不存在")]
    NotFound,
    #[error("eventID 已存在")]
    DuplicateEvent,
    #[error("Database error: {0}")]
    Db(String),
}

impl From<ReportError> for Exception {
    fn from(err: ReportError) -> Self {
        match err {
            ReportError::BadParam(msg) => Exception::custom(request::INVALID_PARAMETER_VALUE, msg),
            ReportError::NotFound => Exception::custom(resource::NOT_FOUND, "异常事件不存在"),
            ReportError::DuplicateEvent => {
                Exception::custom(data::DUPLICATE_DATA, "eventID 已存在")
            }
            ReportError::Db(msg) => Exception::database(msg),
        }
    }
}
