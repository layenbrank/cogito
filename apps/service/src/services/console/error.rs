//! 控制台的失败类型。

use crate::filters::exception::Exception;
use crate::utils::code::request;

#[derive(Debug, thiserror::Error)]
pub enum ConsoleError {
    #[error("Invalid parameter: {0}")]
    BadParam(String),
    #[error("Database error: {0}")]
    Db(String),
}

impl From<ConsoleError> for Exception {
    fn from(err: ConsoleError) -> Self {
        match err {
            ConsoleError::BadParam(msg) => Exception::custom(request::INVALID_PARAMETER_VALUE, msg),
            ConsoleError::Db(msg) => Exception::database(msg),
        }
    }
}
