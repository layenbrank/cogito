//! 对外 URL 形状：资产/文件的下载路径。
//!
//! 这几个前缀是**线上契约**（客户端、`<img>`、下载器都按它拼地址），所以只在这里定义一次：
//! 以前 `ASSET_URL_PREFIX` 同时在 `services/auth/schema.rs` 与以前的 `services/upload/validation.rs`（现已迁入 `document`），
//! `services/user/schema.rs` 又自己 `format!` 了一遍，改一个忘一个就会出现「接口给了一个
//! 打不开的地址」。
//!
//! 放在 `utils` 而不是某个 service 里，是因为用它的人横跨三层：上传/账号/用户三个 service，
//! 以及按前缀跳过响应体抓取的接入日志中间件——中间件依赖 service 是反向依赖。

/// 按资产 id 下载：`/api/v1/upload/asset/{id}`。头像与附件都用它（`PUBLIC` 可匿名读）。
pub const ASSET_URL_PREFIX: &str = "/api/v1/upload/asset";

/// 按整文件 hash 下载：`/api/v1/upload/files/{hash}`（仅本人）。
pub const FILE_URL_PREFIX: &str = "/api/v1/upload/files";

/// 按资产 id 拼下载地址。
#[must_use]
pub fn asset_url(id: impl std::fmt::Display) -> String {
    format!("{ASSET_URL_PREFIX}/{id}")
}

/// 按整文件 hash 拼下载地址。
#[must_use]
pub fn file_url(hash: &str) -> String {
    format!("{FILE_URL_PREFIX}/{hash}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_shape_is_stable() {
        assert_eq!(
            asset_url("550e8400-e29b-41d4-a716-446655440000"),
            "/api/v1/upload/asset/550e8400-e29b-41d4-a716-446655440000"
        );
        assert_eq!(file_url("abc"), "/api/v1/upload/files/abc");
    }
}
