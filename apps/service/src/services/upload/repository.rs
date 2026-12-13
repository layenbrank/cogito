//! 资产契约的映射与分页包装。
//!
//! 真正的读写已经迁到 [`document::persistence`](../../../crates/document/src/persistence.rs)，
//! 这里只剩两件事：把 `asset::Model` 变成契约形状（`AssetR`），以及把请求 DTO 变成
//! 建行输入（`NewAsset`）。两者都是边界工作，不该进能力 crate。

use document::persistence::{self, NewAsset};
use document::viewers_from_json;
use entity::asset;
use sea_orm::DatabaseTransaction;
use uuid::Uuid;

use crate::services::upload::error::UploadError;
use crate::services::upload::schema::{
    AssetR, PrepareP, PrepareR, UploadStatus, UploadedChunk, Visibility,
};
use crate::utils::paths::{asset_url, file_url};

/// 请求 DTO → 建行输入（可见对象在这里就解析并校验完）。
///
/// # Errors
/// `viewers` 超过上限或含非法 UUID。
pub fn build_record(req: &PrepareP) -> Result<NewAsset, UploadError> {
    let visibility = req.visibility();
    let viewers = document::validation::parse_viewers(&visibility, req.viewers.as_deref())?;
    Ok(NewAsset {
        name: req.name.clone(),
        size: req.size,
        mime: req.mime.clone(),
        chunk: req.chunk,
        hash: req.hash.clone(),
        tenant_id: req.tenant_id.clone(),
        index: req.index,
        visibility,
        viewers,
    })
}

/// 新建上传会话。
///
/// # Errors
/// 同 [`build_record`]；数据库写入失败。
pub async fn create_session(
    tx: &DatabaseTransaction,
    req: &PrepareP,
    creator: Option<Uuid>,
) -> Result<asset::Model, UploadError> {
    let new = build_record(req)?;
    Ok(persistence::insert(tx, new, creator).await?)
}

/// 已上传分片（含 hash，供续传对比与分片秒传）。
///
/// # Errors
/// 数据库读取失败。
pub async fn uploaded_list(
    tx: &DatabaseTransaction,
    asset_id: Uuid,
) -> Result<Vec<UploadedChunk>, UploadError> {
    let rows = persistence::list_chunk_rows(tx, asset_id).await?;
    Ok(rows
        .into_iter()
        .map(|r| UploadedChunk {
            index: r.index as u32,
            hash: r.hash,
        })
        .collect())
}

/// 本人资产分页：行 + 总数（`page` 从 1 起，`size` 夹在 1..=100）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_owned(
    tx: &DatabaseTransaction,
    creator: Uuid,
    page: u32,
    size: u32,
    status: Option<&UploadStatus>,
) -> Result<(Vec<AssetR>, u64), UploadError> {
    let (rows, count) = persistence::list_owned(tx, creator, page, size, status).await?;
    Ok((rows.into_iter().map(asset_to_r).collect(), count))
}

/// 准备/续传响应：带上已上传分片清单与下一步该打哪个地址。
///
/// # Errors
/// 数据库读取失败。
pub async fn prepare_response(
    tx: &DatabaseTransaction,
    asset: &asset::Model,
    exists: bool,
) -> Result<PrepareR, UploadError> {
    let uploaded = uploaded_list(tx, asset.id).await?;
    Ok(PrepareR {
        id: asset.id.to_string(),
        exists,
        chunks: uploaded.iter().map(|c| c.index).collect(),
        uploaded,
        url: "/api/v1/upload/chunk".to_string(),
    })
}

pub fn asset_to_r(asset: asset::Model) -> AssetR {
    let visibility = Visibility::from_db(&asset.visibility);
    let viewers = match visibility {
        Visibility::Restricted => viewers_from_json(&asset.viewers)
            .into_iter()
            .map(|id| id.to_string())
            .collect(),
        _ => Vec::new(),
    };
    AssetR {
        id: asset.id.to_string(),
        tenant_id: asset.tenant_id,
        name: asset.name,
        size: asset.size as u64,
        mime: asset.mime,
        hash: asset.hash.clone(),
        index: asset.index,
        status: UploadStatus::from_db(&asset.status),
        visibility,
        viewers,
        created_at: asset.created_at.timestamp_millis(),
        url: asset_url(asset.id),
    }
}

pub fn file_url_by_hash(hash: &str) -> String {
    file_url(hash)
}

pub fn file_url_by_id(id: &Uuid) -> String {
    asset_url(id)
}
