//! 资产规则的**唯一实现**：大小 / 分片 / 哈希 / 可见性 / 会话状态 / 下载 ACL。
//!
//! 全部是纯判定（读一行 `asset`、几个标量），不查库、不开事务、不碰 HTTP：
//! 这些规则决定「400 还是 403」，也决定分片边界与整文件校验，重复实现一份就是两份口径。
//!
//! 身份一律收 **类型化的 `Uuid`**：字符串 → id 的解析属于边界层（那里才知道该回哪个业务码），
//! 而且要区分「创建者 ID 无效」与「资源 ID 无效」两种说法。

use chrono::Utc;
use entity::asset;
use uuid::Uuid;

use crate::asset::{UploadStatus, Visibility, viewers_from_json, viewers_to_json};
use crate::error::DocumentError;

/// 单文件上限：10GB
pub const MAX_FILE_SIZE: u64 = 10 * 1024 * 1024 * 1024;
/// 分片下限：10MB
pub const MIN_CHUNK_SIZE: u32 = 1024 * 1024 * 10;
/// 分片上限：100MB
pub const MAX_CHUNK_SIZE: u32 = 1024 * 1024 * 100;
/// 上传会话存活时长（小时）：超时后会话作废，源文件请重新发起
pub const EXPIRE_HOURS: i64 = 24;
/// 资产种类：`asset.kind` 的字面量
pub const KIND: &str = "upload";
/// RESTRICTED 可见性最多指定多少个用户
pub const MAX_VIEWERS: usize = 100;

/// 空串 / 空白当成「没有哈希」。
#[must_use]
pub fn normalize_hash(hash: Option<&str>) -> Option<&str> {
    hash.map(str::trim).filter(|h| !h.is_empty())
}

/// SHA-256 十六进制：64 位十六进制字符。
///
/// # Errors
/// 长度不是 64 或含非十六进制字符时 [`DocumentError::BadRequest`]。
pub fn validate_hash_hex(hash: &str) -> Result<(), DocumentError> {
    if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(DocumentError::BadRequest("文件哈希格式无效".into()));
    }
    Ok(())
}

/// 文件布局：大小上限、分片大小区间、大小非零（顺序即报错优先级）。
///
/// # Errors
/// 任一条不满足时 [`DocumentError::BadRequest`]。
pub fn validate_layout(size: u64, chunk: u32) -> Result<(), DocumentError> {
    if size > MAX_FILE_SIZE {
        return Err(DocumentError::BadRequest(format!(
            "文件大小超过 {}GB 限制",
            MAX_FILE_SIZE / (1024 * 1024 * 1024)
        )));
    }

    if !(MIN_CHUNK_SIZE..=MAX_CHUNK_SIZE).contains(&chunk) {
        return Err(DocumentError::BadRequest(format!(
            "分片大小须在 {}MB 至 {}MB 之间",
            MIN_CHUNK_SIZE / (1024 * 1024),
            MAX_CHUNK_SIZE / (1024 * 1024)
        )));
    }

    if size == 0 {
        return Err(DocumentError::BadRequest("文件大小必须大于 0".into()));
    }

    Ok(())
}

/// 文件名不能是空白。
///
/// # Errors
/// 去掉首尾空白后为空时 [`DocumentError::BadRequest`]。
pub fn validate_name(name: &str) -> Result<(), DocumentError> {
    if name.trim().is_empty() {
        return Err(DocumentError::BadRequest("文件名不能为空".into()));
    }
    Ok(())
}

/// 解析 `viewers`：只有 RESTRICTED 才看它，其它可见性一律忽略（返回空）。
///
/// 去重且保序：同一个用户写两遍不报错，但也不会写进两行。
///
/// # Errors
/// 超过 [`MAX_VIEWERS`] 或含非法 UUID 时 [`DocumentError::BadRequest`]。
pub fn parse_viewers(
    visibility: &Visibility,
    raw: Option<&[String]>,
) -> Result<Vec<Uuid>, DocumentError> {
    if *visibility != Visibility::Restricted {
        return Ok(Vec::new());
    }
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    if raw.len() > MAX_VIEWERS {
        return Err(DocumentError::BadRequest(format!(
            "指定用户数不能超过 {MAX_VIEWERS}"
        )));
    }
    let mut out = Vec::with_capacity(raw.len());
    for id in raw {
        let uid = Uuid::parse_str(id.trim())
            .map_err(|_| DocumentError::BadRequest(format!("viewers 含无效用户 ID: {id}")))?;
        if !out.contains(&uid) {
            out.push(uid);
        }
    }
    Ok(out)
}

/// 落库用的可见性 + viewers 列（`viewers` 为空写 `NULL`）。
///
/// # Errors
/// 同 [`parse_viewers`]。
pub fn visibility_for_insert(
    visibility: &Visibility,
    raw_viewers: Option<&[String]>,
) -> Result<(String, Option<sea_orm::prelude::Json>), DocumentError> {
    let viewers = parse_viewers(visibility, raw_viewers)?;
    Ok((visibility.as_str().to_string(), viewers_to_json(&viewers)))
}

/// 文件级秒传要求 size 与分片大小一致（从而 total 一致）。
///
/// 秒传判据是「同一份内容」，但复用别人的行要连分片边界一起对得上：
/// 布局不同的行克隆过来，分片登记会指向错误的字节区间。
#[must_use]
pub fn layout_matches(pending: &asset::Model, existing: &asset::Model) -> bool {
    pending.size == existing.size && pending.chunk == existing.chunk
}

/// 会话还能不能继续收分片：未归档、未过期，且状态是在途。
///
/// # Errors
/// 已归档 / 已过期 / 已秒传 / 已完成 / 已失败时 [`DocumentError::BadRequest`]。
pub fn validate_status(asset: &asset::Model) -> Result<(), DocumentError> {
    if asset.archived_at.is_some() {
        return Err(DocumentError::BadRequest("资源已归档".into()));
    }

    if asset
        .expires_at
        .is_some_and(|expires_at| expires_at < Utc::now().fixed_offset())
    {
        return Err(DocumentError::BadRequest("上传已过期".into()));
    }

    match UploadStatus::from_db(&asset.status) {
        UploadStatus::Pending | UploadStatus::Uploading => Ok(()),
        UploadStatus::Superseded => Err(DocumentError::BadRequest("上传已秒传".into())),
        UploadStatus::Completed => Err(DocumentError::BadRequest("上传已完成".into())),
        UploadStatus::Failed => Err(DocumentError::BadRequest("上传已失败，无法继续".into())),
        UploadStatus::Expired => Err(DocumentError::BadRequest("上传已过期".into())),
    }
}

/// 第 `index` 个分片应有的字节数：最后一片吃掉余数，其余都是整片。
///
/// # Errors
/// 索引越界（`index >= total`）时 [`DocumentError::BadRequest`]。
pub fn expected_chunk_size(asset: &asset::Model, index: u32) -> Result<usize, DocumentError> {
    if index >= asset.total as u32 {
        return Err(DocumentError::BadRequest(format!("分片索引无效: {index}")));
    }

    let expected_size = if index == asset.total as u32 - 1 {
        let remaining = asset.size as u64 % asset.chunk as u64;
        if remaining == 0 {
            asset.chunk as usize
        } else {
            remaining as usize
        }
    } else {
        asset.chunk as usize
    };
    Ok(expected_size)
}

/// 客户端声明的分片哈希必须格式合法且与实际算出的一致。
///
/// # Errors
/// 格式非法或不一致时 [`DocumentError::BadRequest`]。
pub fn validate_chunk_hash(hash: &str, calculated_hash: &str) -> Result<(), DocumentError> {
    validate_hash_hex(hash)?;
    if calculated_hash != hash {
        return Err(DocumentError::BadRequest(format!(
            "分片哈希不匹配：期望 {hash}，实际 {calculated_hash}"
        )));
    }
    Ok(())
}

/// 分片字节数必须等于 [`expected_chunk_size`]。
///
/// # Errors
/// 大小不符或索引越界时 [`DocumentError::BadRequest`]。
pub fn validate_chunk_size(
    asset: &asset::Model,
    index: u32,
    data_len: usize,
) -> Result<(), DocumentError> {
    let expected_size = expected_chunk_size(asset, index)?;
    if data_len != expected_size {
        return Err(DocumentError::BadRequest(format!(
            "分片大小不匹配：期望 {expected_size}，实际 {data_len}"
        )));
    }
    Ok(())
}

/// 收一片的完整判定：哈希对得上、字节数对得上。
///
/// # Errors
/// 同 [`validate_chunk_hash`] 与 [`validate_chunk_size`]。
pub fn validate_chunk(
    asset: &asset::Model,
    index: u32,
    data: &[u8],
    hash: &str,
    calculated_hash: &str,
) -> Result<(), DocumentError> {
    validate_chunk_hash(hash, calculated_hash)?;
    validate_chunk_size(asset, index, data.len())
}

/// 收尾前置条件：整文件哈希已绑定且合法、分片数已齐。
///
/// # Errors
/// 哈希未绑定 / 非法、分片数不足时 [`DocumentError::BadRequest`]。
pub fn validate_completion(asset: &asset::Model, uploaded: u64) -> Result<(), DocumentError> {
    if normalize_hash(Some(asset.hash.as_str())).is_none() {
        return Err(DocumentError::BadRequest(
            "尚未绑定整文件哈希，请先 PATCH /upload/hash".into(),
        ));
    }
    validate_hash_hex(&asset.hash)?;

    if uploaded != asset.total as u64 {
        return Err(DocumentError::BadRequest(format!(
            "上传未完成，缺少分片：{uploaded} / {}",
            asset.total
        )));
    }

    Ok(())
}

/// 写操作必须是创建者本人。
///
/// # Errors
/// 创建者为空或不是该用户时 [`DocumentError::Forbidden`]。
pub fn ensure_owner(asset: &asset::Model, user_id: Uuid) -> Result<(), DocumentError> {
    match asset.creator {
        Some(creator) if creator == user_id => Ok(()),
        _ => Err(DocumentError::Forbidden),
    }
}

/// 下载 ACL：PUBLIC 可匿名；创建者始终可下；RESTRICTED 须登录且在 viewers 里。
///
/// # Errors
/// 未登录访问非公开资产、或登录了但没有权限时 [`DocumentError::Forbidden`]。
pub fn ensure_can_download(
    asset: &asset::Model,
    user_id: Option<Uuid>,
) -> Result<(), DocumentError> {
    match Visibility::from_db(&asset.visibility) {
        Visibility::Public => Ok(()),
        Visibility::Private => {
            let Some(user_id) = user_id else {
                return Err(DocumentError::Forbidden);
            };
            ensure_owner(asset, user_id)
        }
        Visibility::Restricted => {
            let Some(user_id) = user_id else {
                return Err(DocumentError::Forbidden);
            };
            if asset.creator == Some(user_id) {
                return Ok(());
            }
            let viewers = viewers_from_json(&asset.viewers);
            if viewers.contains(&user_id) {
                Ok(())
            } else {
                Err(DocumentError::Forbidden)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset_fixture(
        status: UploadStatus,
        visibility: Visibility,
        creator: Option<Uuid>,
    ) -> asset::Model {
        asset::Model {
            id: Uuid::new_v4(),
            tenant_id: None,
            kind: Some(KIND.into()),
            hash: String::new(),
            sha: None,
            size: 1,
            index: 0,
            mime: "application/octet-stream".into(),
            extension: None,
            name: "a.bin".into(),
            status: status.as_str().to_string(),
            visibility: visibility.as_str().to_string(),
            viewers: None,
            chunk: MIN_CHUNK_SIZE as i32,
            total: 1,
            archived_at: None,
            created_at: Utc::now().fixed_offset(),
            creator,
            updated_at: Utc::now().fixed_offset(),
            updater: creator,
            expires_at: None,
            superseded: None,
        }
    }

    #[test]
    fn hash_rules() {
        assert!(normalize_hash(Some("")).is_none());
        assert!(normalize_hash(Some("   ")).is_none());
        assert!(normalize_hash(None).is_none());
        assert_eq!(normalize_hash(Some(" ab ")), Some("ab"));
        assert!(validate_hash_hex(&"a".repeat(64)).is_ok());
        assert!(validate_hash_hex("short").is_err());
        assert!(validate_hash_hex(&"z".repeat(64)).is_err());
    }

    #[test]
    fn layout_checks_size_then_chunk_then_zero() {
        assert!(validate_layout(1024, MIN_CHUNK_SIZE).is_ok());
        // 超上限先报，哪怕分片也非法
        assert!(
            matches!(validate_layout(MAX_FILE_SIZE + 1, 1), Err(DocumentError::BadRequest(msg)) if msg.contains("GB"))
        );
        assert!(
            matches!(validate_layout(1024, MIN_CHUNK_SIZE - 1), Err(DocumentError::BadRequest(msg)) if msg.contains("MB"))
        );
        assert!(
            matches!(validate_layout(0, MIN_CHUNK_SIZE), Err(DocumentError::BadRequest(msg)) if msg.contains("大于 0"))
        );
        assert!(validate_name("  ").is_err());
        assert!(validate_name("a.bin").is_ok());
    }

    #[test]
    fn viewers_are_only_parsed_for_restricted() {
        let raw = vec![Uuid::new_v4().to_string()];
        assert!(
            parse_viewers(&Visibility::Private, Some(&raw))
                .expect("非 RESTRICTED 忽略 viewers")
                .is_empty()
        );
        assert!(
            parse_viewers(&Visibility::Restricted, None)
                .expect("没写 viewers 就是空")
                .is_empty()
        );
        // 同一个 id 写两遍去重后只留一个
        let id = Uuid::new_v4();
        let dup = vec![id.to_string(), id.to_string()];
        assert_eq!(
            parse_viewers(&Visibility::Restricted, Some(&dup)).unwrap(),
            vec![id]
        );
        assert!(matches!(
            parse_viewers(&Visibility::Restricted, Some(&["not-a-uuid".into()])),
            Err(DocumentError::BadRequest(_))
        ));
        let too_many: Vec<String> = (0..=MAX_VIEWERS)
            .map(|_| Uuid::new_v4().to_string())
            .collect();
        assert!(parse_viewers(&Visibility::Restricted, Some(&too_many)).is_err());
    }

    #[test]
    fn visibility_for_insert_persists_literal_and_viewers() {
        let viewer = Uuid::new_v4();
        let raw = vec![viewer.to_string()];
        let (literal, viewers) =
            visibility_for_insert(&Visibility::Restricted, Some(&raw)).expect("构造可见性失败");
        assert_eq!(literal, "RESTRICTED");
        assert_eq!(viewers_from_json(&viewers), vec![viewer]);

        let (literal, viewers) =
            visibility_for_insert(&Visibility::Public, Some(&raw)).expect("构造可见性失败");
        assert_eq!(literal, "PUBLIC");
        assert!(viewers.is_none(), "非 RESTRICTED 不写 viewers");
    }

    #[test]
    fn only_in_flight_sessions_accept_chunks() {
        let mut asset = asset_fixture(UploadStatus::Superseded, Visibility::Private, None);
        assert!(
            matches!(validate_status(&asset), Err(DocumentError::BadRequest(msg)) if msg.contains("秒传"))
        );
        asset.status = UploadStatus::Uploading.as_str().to_string();
        assert!(validate_status(&asset).is_ok());

        asset.archived_at = Some(Utc::now().fixed_offset());
        assert!(
            matches!(validate_status(&asset), Err(DocumentError::BadRequest(msg)) if msg.contains("归档"))
        );
    }

    #[test]
    fn chunk_sizes_follow_the_last_remainder() {
        let mut asset = asset_fixture(UploadStatus::Uploading, Visibility::Private, None);
        asset.size = MIN_CHUNK_SIZE as i64 * 2 + 7;
        asset.chunk = MIN_CHUNK_SIZE as i32;
        asset.total = 3;
        assert_eq!(
            expected_chunk_size(&asset, 0).unwrap(),
            MIN_CHUNK_SIZE as usize
        );
        assert_eq!(expected_chunk_size(&asset, 2).unwrap(), 7);
        assert!(expected_chunk_size(&asset, 3).is_err());

        assert!(validate_chunk_size(&asset, 0, MIN_CHUNK_SIZE as usize).is_ok());
        assert!(
            matches!(validate_chunk_size(&asset, 0, 1), Err(DocumentError::BadRequest(msg)) if msg.contains("分片大小不匹配"))
        );
    }

    #[test]
    fn completion_requires_bound_hash_and_all_chunks() {
        let mut asset = asset_fixture(UploadStatus::Uploading, Visibility::Private, None);
        asset.total = 2;
        assert!(
            matches!(validate_completion(&asset, 2), Err(DocumentError::BadRequest(msg)) if msg.contains("哈希"))
        );
        asset.hash = "a".repeat(64);
        assert!(
            matches!(validate_completion(&asset, 1), Err(DocumentError::BadRequest(msg)) if msg.contains("缺少分片"))
        );
        assert!(validate_completion(&asset, 2).is_ok());
    }

    #[test]
    fn owner_rules_are_typed_and_strict() {
        let owner = Uuid::new_v4();
        let asset = asset_fixture(UploadStatus::Completed, Visibility::Private, Some(owner));
        assert!(ensure_owner(&asset, owner).is_ok());
        assert!(matches!(
            ensure_owner(&asset, Uuid::new_v4()),
            Err(DocumentError::Forbidden)
        ));
        let anonymous = asset_fixture(UploadStatus::Completed, Visibility::Private, None);
        assert!(matches!(
            ensure_owner(&anonymous, owner),
            Err(DocumentError::Forbidden)
        ));
    }

    #[test]
    fn download_acl_private_public_restricted() {
        let owner = Uuid::new_v4();
        let other = Uuid::new_v4();
        let guest = Uuid::new_v4();
        let mut asset = asset_fixture(UploadStatus::Completed, Visibility::Private, Some(owner));

        assert!(ensure_can_download(&asset, Some(owner)).is_ok());
        assert!(ensure_can_download(&asset, Some(other)).is_err());
        assert!(ensure_can_download(&asset, None).is_err());

        asset.visibility = Visibility::Public.as_str().to_string();
        assert!(ensure_can_download(&asset, Some(other)).is_ok());
        assert!(ensure_can_download(&asset, None).is_ok());

        asset.visibility = Visibility::Restricted.as_str().to_string();
        asset.viewers = viewers_to_json(&[other]);
        assert!(ensure_can_download(&asset, Some(owner)).is_ok());
        assert!(ensure_can_download(&asset, Some(other)).is_ok());
        assert!(ensure_can_download(&asset, Some(guest)).is_err());
        assert!(ensure_can_download(&asset, None).is_err());
    }
}
