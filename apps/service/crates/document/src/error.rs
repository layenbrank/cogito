//! 资产规则 / 读写的失败。
//!
//! 只装「调用方要区别对待」的变体：api 侧按变体给出 HTTP 语义（400 / 403 / 404 / 500），
//! 不在这里拼消息与状态码 —— 那属于契约层。

/// 资产规则 / 读写判定的失败。
#[derive(Debug, thiserror::Error)]
pub enum DocumentError {
    /// 请求侧不成立（大小、分片、哈希、可见性写法、会话状态不允许继续）。
    #[error("{0}")]
    BadRequest(String),
    /// 身份不满足：不是创建者、不在 viewers、或匿名访问私有资产。
    #[error("无权访问该资产")]
    Forbidden,
    /// 资产行不存在（含「看不见」：作用域会让你看不见别的租户的行）。
    #[error("资源不存在")]
    NotFound,
    /// 会话在并发 cancel 之后消失了：写入落在了已不存在的 asset 上。
    #[error("上传会话不存在或已结束")]
    SessionGone,
    /// 数据库读写失败。保留原始错误，由 api 决定怎么记日志、怎么对外说。
    #[error("数据库错误: {0}")]
    Database(#[from] sea_orm::DbErr),
    /// 元数据在、字节不在：CAS 对象被丢过（目录没持久化、换机器、误清）。
    /// 带上哈希，日志里能定位是哪个对象。
    #[error("文件内容不存在: {0}")]
    ContentMissing(String),
    /// 读出来的字节与声明的摘要不符。
    #[error("文件完整性校验失败")]
    ChecksumFailed,
    /// 字节层失败（建目录、读元数据、写盘）。消息只进日志，对外是「上传失败」。
    #[error("存储错误: {0}")]
    Storage(String),
}

impl From<std::io::Error> for DocumentError {
    fn from(err: std::io::Error) -> Self {
        Self::Storage(err.to_string())
    }
}
