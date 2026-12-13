//! CAS 根目录的**进程级装配**，以及下载文件名的清洗。
//!
//! 字节存储本身已经迁到 [`document::blob`](../../../crates/document/src/blob.rs)：那里是
//! `CasStore`（根目录为构造参数，可单测）。本模块只剩进程级的那一步——启动时把
//! `configure.upload.cas_dir` 定下来，之后全进程共用同一个 `CasStore`。
//!
//! 为什么这里必须是全局：三个二进制（api / worker / orchestrator）各自在启动早期调
//! [`configure`]，而请求处理与后台任务拿不到配置对象。重复调用只保留第一次的值。

use std::path::PathBuf;
use std::sync::OnceLock;

use document::CasStore;
pub use document::blob::content_hash;

/// 没配 `upload.cas_dir` 时的默认目录名（相对进程工作目录）。
pub const CAS_DIR: &str = "cas";

/// 进程级存储实例。第一次 `configure` 定下根目录，之后只读。
static STORE: OnceLock<CasStore> = OnceLock::new();

/// 定下 CAS 根目录：相对路径按当前工作目录转绝对路径，调用方随后能安全 `chdir`。
///
/// 重复调用只保留第一次的值：三个二进制各自进程，互不影响。
pub fn configure(root: PathBuf) {
    let _ = STORE.set(CasStore::new(root));
}

/// 全进程共用的存储实例；没人配过就用默认目录名（相对工作目录）。
pub fn cas() -> &'static CasStore {
    STORE.get_or_init(|| CasStore::new(CAS_DIR))
}

/// 下载用的文件名：去掉路径、控制字符与会破坏 `Content-Disposition` 的引号分号。
///
/// 这是**响应头**的事，不是存储的事，所以留在 api。
pub fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
    let sanitized: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '"' | '\\' | ';' | '/'))
        .take(200)
        .collect();
    if sanitized.is_empty() {
        "download".to_string()
    } else {
        sanitized
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_path_and_quotes() {
        assert_eq!(safe_filename(r#"..\..\evil"name.txt"#), "evilname.txt");
    }

    #[test]
    fn empty_falls_back() {
        assert_eq!(safe_filename("///"), "download");
    }
}
