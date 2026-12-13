//! 字节存储：内容寻址（CAS）的本地实现。
//!
//! 文件名就是内容的 SHA-256，于是「同一份字节只存一份」是结构决定的，不是去重逻辑：
//! 分片秒传、整文件秒传、跨租户复用都建立在这一点上。
//!
//! # 为什么是具体类型而不是 `trait BlobStore`
//!
//! 端口只有在**存在第二个实现**时才值得抽象。现在只有本地目录一种落地方式，
//! 唯一会变的「配置」是根目录，那是构造参数而不是实现替换。异步 trait 还要 `dyn`
//! 或 `async_trait` 才能装进 `app_data`，为不存在的第二实现付这笔钱没有收益。
//! 真上 S3/OSS 时再引入 trait：那时才有「多实现 + 生命周期隔离」的真需求，
//! 而现在的调用点（`CasStore` 的固有方法）一处处替换成端口方法是机械改动。
//!
//! # 不做什么
//!
//! 不认识 HTTP：流式读取返回 `Vec<u8>` 分块，转成框架的 `Bytes` 是调用方的事。
//! 不持数据库连接：这里全是文件 I/O，绝不能包在事务里。

use std::path::{Path, PathBuf};

use futures::stream::{self, Stream};
use sha2::{Digest, Sha256};
use tokio::fs::{self, File};
use tokio::io::AsyncReadExt;

use crate::error::DocumentError;

/// 流式读出的块大小。
pub const STREAM_BLOCK: usize = 64 * 1024;

/// 本地 CAS 存储。根目录在构造时定下，之后不再变。
#[derive(Debug, Clone)]
pub struct CasStore {
    root: PathBuf,
}

impl CasStore {
    /// 定下根目录：相对路径按**当前工作目录**转绝对路径，调用方随后能安全 `chdir`。
    #[must_use]
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let root = std::path::absolute(&root).unwrap_or(root);
        Self { root }
    }

    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 哈希对应的对象路径（不做校验：调用方给的一定是已校验的十六进制摘要）。
    #[must_use]
    pub fn path_of(&self, hash: &str) -> PathBuf {
        self.root.join(hash)
    }

    /// 对象是否存在（只读元数据，同步；用于不持连接时的存在性判定）。
    #[must_use]
    pub fn exists(&self, hash: &str) -> bool {
        self.path_of(hash).exists()
    }

    /// 建根目录（幂等）。
    ///
    /// # Errors
    /// 目录建不起来（权限、磁盘满）。
    pub async fn ensure_dir(&self) -> Result<(), DocumentError> {
        fs::create_dir_all(&self.root).await?;
        Ok(())
    }

    /// 对象字节数。
    ///
    /// # Errors
    /// 对象不存在或读元数据失败。
    pub async fn len(&self, hash: &str) -> Result<u64, DocumentError> {
        Ok(fs::metadata(self.path_of(hash)).await?.len())
    }

    /// 写入对象；已存在则不覆盖、不拷贝。返回 `true` 表示复用。
    ///
    /// 已存在但大小不同 = 哈希碰撞或存储被写坏，一律拒（继续用会让分片字节错位）。
    ///
    /// # Errors
    /// 大小不一致（[`DocumentError::BadRequest`]）、写入/改名失败。
    pub async fn put(&self, hash: &str, data: &[u8]) -> Result<bool, DocumentError> {
        self.ensure_dir().await?;
        let path = self.path_of(hash);
        if path.exists() {
            let existing = self.len(hash).await?;
            if existing != data.len() as u64 {
                return Err(DocumentError::BadRequest(format!(
                    "CAS 对象大小不一致：期望 {}，实际 {existing}",
                    data.len()
                )));
            }
            return Ok(true);
        }

        // 先写临时文件再改名：中途失败的半截对象永远不会被当成完整分片读到
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, data).await?;
        match fs::rename(&tmp, &path).await {
            Ok(()) => Ok(false),
            Err(err) => {
                let _ = fs::remove_file(&tmp).await;
                // 并发写同一份字节：另一个请求先改名成功了，那这次就是复用
                if path.exists() {
                    Ok(true)
                } else {
                    Err(DocumentError::Storage(err.to_string()))
                }
            }
        }
    }

    /// 这批分片的字节是否都在。
    #[must_use]
    pub fn present(&self, chunk_hashes: &[String]) -> bool {
        chunk_hashes.iter().all(|hash| self.exists(hash))
    }

    /// 这批分片的字节是否都在；缺哪个就报哪个。
    ///
    /// 元数据在、字节不在是**真实会发生的**（换机器、重建容器、清目录），
    /// 所以这里把哈希带进错误里——否则只剩一句「文件没了」。
    ///
    /// # Errors
    /// 任一对象缺失时 [`DocumentError::ContentMissing`]。
    pub fn ensure_present(&self, chunk_hashes: &[String]) -> Result<(), DocumentError> {
        for hash in chunk_hashes {
            if !self.exists(hash) {
                return Err(DocumentError::ContentMissing(hash.clone()));
            }
        }
        Ok(())
    }

    /// 按序读出全部分片并累加摘要，与客户端声明的整文件哈希比对。
    ///
    /// # Errors
    /// 分片缺失（[`DocumentError::ContentMissing`]）、摘要不符（[`DocumentError::ChecksumFailed`]）、
    /// 读文件失败。
    pub async fn verify(
        &self,
        chunk_hashes: &[String],
        expected_hash: &str,
    ) -> Result<String, DocumentError> {
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; STREAM_BLOCK];

        for hash in chunk_hashes {
            let path = self.path_of(hash);
            if !path.exists() {
                return Err(DocumentError::ContentMissing(hash.clone()));
            }
            let mut file = File::open(&path).await?;
            loop {
                let n = file.read(&mut buffer).await?;
                if n == 0 {
                    break;
                }
                hasher.update(&buffer[..n]);
            }
        }

        let calculated = hex_encode(hasher.finalize().as_slice());
        if calculated != expected_hash {
            return Err(DocumentError::ChecksumFailed);
        }
        Ok(calculated)
    }

    /// 按序流式输出分片字节（每块 [`STREAM_BLOCK`]）。
    ///
    /// 一次只开一个文件：整文件动辄 GB 级，同时开全部分片会耗光句柄。
    pub fn stream_chunks(
        &self,
        chunk_hashes: Vec<String>,
    ) -> impl Stream<Item = Result<Vec<u8>, std::io::Error>> {
        let root = self.root.clone();
        stream::try_unfold(
            (chunk_hashes.into_iter(), None::<File>),
            move |(mut hashes, mut file)| {
                let root = root.clone();
                async move {
                    loop {
                        if let Some(mut open) = file.take() {
                            let mut buf = vec![0u8; STREAM_BLOCK];
                            let n = open.read(&mut buf).await?;
                            if n == 0 {
                                continue;
                            }
                            buf.truncate(n);
                            return Ok(Some((buf, (hashes, Some(open)))));
                        }

                        let Some(hash) = hashes.next() else {
                            return Ok(None);
                        };
                        file = Some(File::open(root.join(hash)).await?);
                    }
                }
            },
        )
    }
}

/// 内容的 SHA-256（小写十六进制）——CAS 文件名的唯一来源。
#[must_use]
pub fn content_hash(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex_encode(hasher.finalize().as_slice())
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;

    /// 每个用例独占一个临时目录：根目录是构造参数，不需要全局覆盖。
    async fn store() -> (CasStore, TempDir) {
        let dir = std::env::temp_dir().join(format!("cas-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = CasStore::new(dir.clone());
        store.ensure_dir().await.unwrap();
        (store, TempDir(dir))
    }

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn content_hash_is_sha256_hex() {
        assert_eq!(
            content_hash(b"hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }

    #[test]
    fn path_of_uses_the_hash_as_filename() {
        let store = CasStore::new("cas");
        assert!(store.path_of("abc").ends_with("abc"));
    }

    #[tokio::test]
    async fn put_reuses_without_copy() {
        let (store, _dir) = store().await;
        let data = b"chunk-payload-aaaa";
        let hash = content_hash(data);
        assert!(!store.put(&hash, data).await.unwrap());
        assert!(store.put(&hash, data).await.unwrap());
        assert_eq!(store.len(&hash).await.unwrap(), data.len() as u64);
        assert_eq!(tokio::fs::read(store.path_of(&hash)).await.unwrap(), data);
    }

    #[tokio::test]
    async fn put_rejects_a_size_mismatch_on_the_same_hash() {
        let (store, _dir) = store().await;
        let hash = content_hash(b"payload");
        store.put(&hash, b"payload").await.unwrap();
        let err = store
            .put(&hash, b"payload-and-then-some")
            .await
            .expect_err("同 hash 不同长度必须拒绝");
        assert!(matches!(err, DocumentError::BadRequest(_)));
    }

    #[tokio::test]
    async fn stream_chunks_concatenates_in_order() {
        let (store, _dir) = store().await;
        let ha = content_hash(b"AAA");
        let hb = content_hash(b"BBBB");
        store.put(&ha, b"AAA").await.unwrap();
        store.put(&hb, b"BBBB").await.unwrap();

        let mut stream = Box::pin(store.stream_chunks(vec![ha, hb]));
        let mut out = Vec::new();
        while let Some(item) = stream.next().await {
            out.extend_from_slice(&item.unwrap());
        }
        assert_eq!(out, b"AAABBBB");
    }

    #[tokio::test]
    async fn missing_bytes_are_reported_with_the_hash() {
        let (store, _dir) = store().await;
        let data = b"present";
        let hash = content_hash(data);
        store.put(&hash, data).await.unwrap();
        assert!(store.present(std::slice::from_ref(&hash)));
        assert!(store.ensure_present(std::slice::from_ref(&hash)).is_ok());

        // 字节被清掉（容器重建就是这种效果）：元数据还在，内容没了
        std::fs::remove_file(store.path_of(&hash)).unwrap();
        assert!(!store.present(std::slice::from_ref(&hash)));
        assert!(matches!(
            store.ensure_present(std::slice::from_ref(&hash)),
            Err(DocumentError::ContentMissing(missing)) if missing == hash
        ));
        assert!(matches!(
            store.verify(std::slice::from_ref(&hash), &hash).await,
            Err(DocumentError::ContentMissing(_))
        ));
    }

    #[tokio::test]
    async fn verify_catches_a_checksum_mismatch() {
        let (store, _dir) = store().await;
        let ha = content_hash(b"AAA");
        store.put(&ha, b"AAA").await.unwrap();
        let ok = store
            .verify(std::slice::from_ref(&ha), &content_hash(b"AAA"))
            .await;
        assert!(ok.is_ok());
        let err = store
            .verify(std::slice::from_ref(&ha), &content_hash(b"BBB"))
            .await
            .expect_err("摘要不符必须报");
        assert!(matches!(err, DocumentError::ChecksumFailed));
    }
}
