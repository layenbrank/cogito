//! `asset` / `chunk` 的读写（事务由调用方提供）。
//!
//! 两张表都有行级策略：`asset` 靠创建者/租户可见性，`chunk` 没有租户列、只跟着 `asset` 走。
//! 所以这里**不开事务、不决定身份**——调用方（api 的守卫）已经把作用域建好了，
//! 本模块只负责「查什么、写什么」。身份一律收类型化的 `Uuid`，字符串解析留在边界层。
//!
//! 展示映射（`AssetR` / `PrepareR`）不在这里：那是契约形状，属于 api。

use chrono::{Duration, Utc};
use entity::{asset, chunk};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, DatabaseTransaction, EntityTrait, PaginatorTrait,
    QueryFilter, QueryOrder, QuerySelect, Set,
};
use uuid::Uuid;

use crate::asset::{UploadStatus, Visibility};
use crate::error::DocumentError;
use crate::validation::{EXPIRE_HOURS, KIND, normalize_hash};

/// 新建上传会话的输入（与请求 DTO 解耦：这里只收已经过规则校验的字段）。
pub struct NewAsset {
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub chunk: u32,
    pub hash: Option<String>,
    pub tenant_id: Option<String>,
    pub index: Option<i64>,
    pub visibility: Visibility,
    /// 已解析、已去重的可见对象（非 RESTRICTED 时为空）
    pub viewers: Vec<Uuid>,
}

/// 取一条完成的资产（按 hash，任意创建者）：秒传的源行。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_completed(
    tx: &DatabaseTransaction,
    hash: &str,
) -> Result<Option<asset::Model>, DocumentError> {
    if normalize_hash(Some(hash)).is_none() {
        return Ok(None);
    }
    Ok(asset::Entity::find()
        .filter(asset::Column::Hash.eq(hash))
        .filter(asset::Column::Status.eq(UploadStatus::Completed.as_str()))
        .filter(asset::Column::ArchivedAt.is_null())
        .order_by_desc(asset::Column::CreatedAt)
        .limit(1)
        .one(tx)
        .await?)
}

/// 取本人一条完成的同 hash 资产：上传前先判「我自己已经传过」。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_completed_owned(
    tx: &DatabaseTransaction,
    hash: &str,
    creator: Uuid,
) -> Result<Option<asset::Model>, DocumentError> {
    if normalize_hash(Some(hash)).is_none() {
        return Ok(None);
    }
    Ok(asset::Entity::find()
        .filter(asset::Column::Hash.eq(hash))
        .filter(asset::Column::Creator.eq(creator))
        .filter(asset::Column::Status.eq(UploadStatus::Completed.as_str()))
        .filter(asset::Column::ArchivedAt.is_null())
        .order_by_desc(asset::Column::CreatedAt)
        .limit(1)
        .one(tx)
        .await?)
}

/// 取本人一条在途、未过期的同 hash 会话：续传要接回这一行。
///
/// 没有创建者（匿名）时一律 `None`——在途会话只对创建者本人有意义。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_pending(
    tx: &DatabaseTransaction,
    hash: &str,
    creator: Option<Uuid>,
) -> Result<Option<asset::Model>, DocumentError> {
    if normalize_hash(Some(hash)).is_none() {
        return Ok(None);
    }
    let Some(creator) = creator else {
        return Ok(None);
    };
    let now = Utc::now().fixed_offset();

    Ok(asset::Entity::find()
        .filter(asset::Column::Hash.eq(hash))
        .filter(asset::Column::Creator.eq(creator))
        .filter(asset::Column::ArchivedAt.is_null())
        .filter(asset::Column::Status.is_in([
            UploadStatus::Pending.as_str(),
            UploadStatus::Uploading.as_str(),
        ]))
        .filter(
            Condition::any()
                .add(asset::Column::ExpiresAt.is_null())
                .add(asset::Column::ExpiresAt.gt(now)),
        )
        .order_by_desc(asset::Column::CreatedAt)
        .limit(1)
        .one(tx)
        .await?)
}

/// 按 id 取资产。
///
/// # Errors
/// 行不存在时 [`DocumentError::NotFound`]；数据库读取失败时 [`DocumentError::Database`]。
pub async fn find_by_id(tx: &DatabaseTransaction, id: Uuid) -> Result<asset::Model, DocumentError> {
    asset::Entity::find_by_id(id)
        .one(tx)
        .await?
        .ok_or(DocumentError::NotFound)
}

/// 按 id 取资产，看不见就是 `None`。
///
/// 与 [`find_by_id`] 的差别只在「怎么表达没有」：调用方需要区分「不存在」与「无权看」时用
/// 前者的 404，只需要「能不能用」时用这里 —— 可见性由行级策略决定，本函数不做判断。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_visible(
    tx: &DatabaseTransaction,
    id: Uuid,
) -> Result<Option<asset::Model>, DocumentError> {
    Ok(asset::Entity::find_by_id(id).one(tx).await?)
}

/// 新建会话行（状态 `PENDING`，带 24h 有效期）。
///
/// # Errors
/// 数据库写入失败。
pub async fn insert(
    tx: &DatabaseTransaction,
    new: NewAsset,
    creator: Option<Uuid>,
) -> Result<asset::Model, DocumentError> {
    let total = new.size.div_ceil(new.chunk as u64);
    let now = Utc::now().fixed_offset();
    let extension = std::path::Path::new(&new.name)
        .extension()
        .map(|e| e.to_string_lossy().into_owned());
    let hash = normalize_hash(new.hash.as_deref())
        .unwrap_or("")
        .to_string();
    let viewers = crate::viewers_to_json(&new.viewers);

    Ok(asset::ActiveModel {
        id: Set(Uuid::new_v4()),
        tenant_id: Set(new.tenant_id),
        kind: Set(Some(KIND.to_string())),
        hash: Set(hash),
        sha: Set(None),
        size: Set(new.size as i64),
        index: Set(new.index.unwrap_or(0)),
        mime: Set(new.mime),
        extension: Set(extension),
        name: Set(new.name),
        status: Set(UploadStatus::Pending.as_str().to_string()),
        visibility: Set(new.visibility.as_str().to_string()),
        viewers: Set(viewers),
        chunk: Set(new.chunk as i32),
        total: Set(total as i32),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(creator),
        updated_at: Set(now),
        updater: Set(creator),
        expires_at: Set(Some(now + Duration::hours(EXPIRE_HOURS))),
        ..Default::default()
    }
    .insert(tx)
    .await?)
}

/// 为当前用户克隆一条 COMPLETED 资产 + 它的分片登记（共享 CAS，不拷贝字节）。
///
/// 克隆出来的行一律 PRIVATE、无租户：秒传不继承源行的可见性与归属。
///
/// # Errors
/// 数据库写入失败。
pub async fn clone_completed_for(
    tx: &DatabaseTransaction,
    source: &asset::Model,
    creator: Uuid,
    name: &str,
) -> Result<asset::Model, DocumentError> {
    let now = Utc::now().fixed_offset();
    let extension = std::path::Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().into_owned())
        .or_else(|| source.extension.clone());
    let inserted = asset::ActiveModel {
        id: Set(Uuid::new_v4()),
        tenant_id: Set(None),
        kind: Set(source.kind.clone()),
        hash: Set(source.hash.clone()),
        sha: Set(source.sha.clone()),
        size: Set(source.size),
        index: Set(0),
        mime: Set(source.mime.clone()),
        extension: Set(extension),
        name: Set(name.to_string()),
        status: Set(UploadStatus::Completed.as_str().to_string()),
        visibility: Set(Visibility::Private.as_str().to_string()),
        viewers: Set(None),
        chunk: Set(source.chunk),
        total: Set(source.total),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(Some(creator)),
        updated_at: Set(now),
        updater: Set(Some(creator)),
        expires_at: Set(None),
        ..Default::default()
    }
    .insert(tx)
    .await?;
    copy_chunks(tx, source.id, inserted.id, Some(creator)).await?;
    Ok(inserted)
}

/// Abort 未完成会话：硬删 asset（连带清分片登记），不动 CAS 里的字节。
///
/// # Errors
/// 数据库写入失败。
pub async fn discard_session(
    tx: &DatabaseTransaction,
    asset: asset::Model,
) -> Result<(), DocumentError> {
    asset::Entity::delete_by_id(asset.id).exec(tx).await?;
    Ok(())
}

async fn copy_chunks(
    tx: &DatabaseTransaction,
    from_asset: Uuid,
    to_asset: Uuid,
    creator: Option<Uuid>,
) -> Result<(), DocumentError> {
    let rows = list_chunk_rows(tx, from_asset).await?;
    let now = Utc::now().fixed_offset();
    for row in rows {
        chunk::ActiveModel {
            id: Set(Uuid::new_v4()),
            asset_id: Set(to_asset),
            index: Set(row.index),
            hash: Set(row.hash),
            size: Set(row.size),
            created_at: Set(now),
            creator: Set(creator),
        }
        .insert(tx)
        .await?;
    }
    Ok(())
}

/// 一条资产的分片登记，按分片序号升序。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_chunk_rows(
    tx: &DatabaseTransaction,
    asset_id: Uuid,
) -> Result<Vec<chunk::Model>, DocumentError> {
    Ok(chunk::Entity::find()
        .filter(chunk::Column::AssetId.eq(asset_id))
        .order_by_asc(chunk::Column::Index)
        .all(tx)
        .await?)
}

/// 分片哈希（按序）；数量或序号对不上 `asset.total` 即为坏登记。
///
/// # Errors
/// 分片登记不完整/跳号（[`DocumentError::BadRequest`]）、数据库读取失败。
pub async fn ordered_chunk_hashes(
    tx: &DatabaseTransaction,
    asset: &asset::Model,
) -> Result<Vec<String>, DocumentError> {
    let rows = list_chunk_rows(tx, asset.id).await?;
    if rows.len() != asset.total as usize {
        return Err(DocumentError::BadRequest(format!(
            "分片记录不完整：{} / {}",
            rows.len(),
            asset.total
        )));
    }
    let mut out = Vec::with_capacity(asset.total as usize);
    for (expected, row) in rows.into_iter().enumerate() {
        if row.index != expected as i32 {
            return Err(DocumentError::BadRequest(format!(
                "缺少分片索引 {expected}：实际 {}",
                row.index
            )));
        }
        out.push(row.hash);
    }
    Ok(out)
}

/// 取一片的分片登记。
///
/// # Errors
/// 数据库读取失败。
pub async fn find_chunk(
    tx: &DatabaseTransaction,
    asset_id: Uuid,
    index: u32,
) -> Result<Option<chunk::Model>, DocumentError> {
    Ok(chunk::Entity::find()
        .filter(chunk::Column::AssetId.eq(asset_id))
        .filter(chunk::Column::Index.eq(index as i32))
        .one(tx)
        .await?)
}

/// 已登记的分片数。
///
/// # Errors
/// 数据库读取失败。
pub async fn count_chunks(tx: &DatabaseTransaction, asset_id: Uuid) -> Result<u64, DocumentError> {
    Ok(chunk::Entity::find()
        .filter(chunk::Column::AssetId.eq(asset_id))
        .count(tx)
        .await?)
}

/// 忘掉一条分片登记：字节已经不在 CAS 里时，这条登记只会让客户端以为「传过了」。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete_chunk(
    tx: &DatabaseTransaction,
    asset_id: Uuid,
    index: u32,
) -> Result<(), DocumentError> {
    chunk::Entity::delete_many()
        .filter(chunk::Column::AssetId.eq(asset_id))
        .filter(chunk::Column::Index.eq(index as i32))
        .exec(tx)
        .await?;
    Ok(())
}

/// 丢掉一条**空壳**完成行：元数据说 COMPLETED，CAS 里却没有字节。
///
/// 不删它就会一直挡路——秒传判据是「这个 hash 我已完成过」，于是每次重传都被判成秒传、
/// 每次都拿回一个打不开的资产。删行（连带分片登记）是唯一能自愈的做法：下次上传真的重传字节。
/// 两张表的外键都是 `ON DELETE SET NULL`（`fk_auth_avatar` / `fk_asset_superseded`），
/// 所以删掉后引用它的头像自动变成「未设置」、指向它的秒传会话自动失去目标，不会抛外键错误。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete_stale_asset(
    tx: &DatabaseTransaction,
    asset: &asset::Model,
) -> Result<(), DocumentError> {
    chunk::Entity::delete_many()
        .filter(chunk::Column::AssetId.eq(asset.id))
        .exec(tx)
        .await?;
    asset::Entity::delete_by_id(asset.id).exec(tx).await?;
    Ok(())
}

/// 登记分片：同 index 同 hash 幂等，同 index 不同 hash 拒绝；成功后把会话标成 `UPLOADING`。
///
/// 「会话被并发 cancel 删掉」按**数据**判定，不靠外键错误的文本或 SQLSTATE：
/// 插入前后各看一次 asset 行在不在。比嗅错误字符串稳，也不依赖驱动实现细节。
///
/// # Errors
/// hash 冲突（[`DocumentError::BadRequest`]）、会话已消失（[`DocumentError::SessionGone`]）、
/// 冲突后仍读不到行（[`DocumentError::Internal`]）、数据库读写失败。
pub async fn upsert_chunk(
    tx: &DatabaseTransaction,
    asset: &asset::Model,
    index: u32,
    chunk_hash: &str,
    size: i64,
    creator: Option<Uuid>,
) -> Result<(), DocumentError> {
    if let Some(existing) = find_chunk(tx, asset.id, index).await? {
        if existing.hash != chunk_hash {
            return Err(DocumentError::BadRequest(format!(
                "分片 {index} 已存在但 hash 不一致，请取消后重传"
            )));
        }
        return Ok(());
    }

    // cancel 硬删可能与并发 chunk 竞态：插入前再确认会话仍在
    if asset_exists(tx, asset.id).await? {
        // 在，继续
    } else {
        return Err(DocumentError::SessionGone);
    }

    let now = Utc::now().fixed_offset();
    let inserted = chunk::ActiveModel {
        id: Set(Uuid::new_v4()),
        asset_id: Set(asset.id),
        index: Set(index as i32),
        hash: Set(chunk_hash.to_string()),
        size: Set(size),
        created_at: Set(now),
        creator: Set(creator),
    }
    .insert(tx)
    .await;

    if let Err(err) = inserted {
        // 唯一约束 / 外键都会落到这里：先看会话还在不在，再决定是哪一类
        if !asset_exists(tx, asset.id).await? {
            return Err(DocumentError::SessionGone);
        }
        // 并发插入同一分片：再读一次校验
        if let Some(existing) = find_chunk(tx, asset.id, index).await? {
            if existing.hash != chunk_hash {
                return Err(DocumentError::BadRequest(format!(
                    "分片 {index} 已存在但 hash 不一致，请取消后重传"
                )));
            }
            return Ok(());
        }
        return Err(DocumentError::from(err));
    }

    let mut active: asset::ActiveModel = asset.clone().into();
    active.status = Set(UploadStatus::Uploading.as_str().to_string());
    active.updated_at = Set(now);
    active.update(tx).await?;
    Ok(())
}

async fn asset_exists(tx: &DatabaseTransaction, id: Uuid) -> Result<bool, DocumentError> {
    Ok(asset::Entity::find_by_id(id).one(tx).await?.is_some())
}

/// 绑定整文件哈希（秒传/收尾前的一步）。
///
/// # Errors
/// 数据库写入失败。
pub async fn bind_hash(
    tx: &DatabaseTransaction,
    asset: asset::Model,
    hash: &str,
) -> Result<asset::Model, DocumentError> {
    let mut active: asset::ActiveModel = asset.into();
    active.hash = Set(hash.to_string());
    active.updated_at = Set(Utc::now().fixed_offset());
    Ok(active.update(tx).await?)
}

/// 改可见性与可见对象；`updater` 记进审计列。
///
/// 行级策略只认创建者：调用方必须已经以创建者身份进入作用域，否则这次 UPDATE 会一行都改不到
/// （而不是改错行）。
///
/// # Errors
/// 数据库写入失败。
pub async fn update_visibility(
    tx: &DatabaseTransaction,
    asset: asset::Model,
    visibility: &str,
    viewers: Option<sea_orm::prelude::Json>,
    updater: Uuid,
) -> Result<asset::Model, DocumentError> {
    let mut active: asset::ActiveModel = asset.into();
    active.visibility = Set(visibility.to_string());
    active.viewers = Set(viewers);
    active.updater = Set(Some(updater));
    active.updated_at = Set(Utc::now().fixed_offset());
    Ok(active.update(tx).await?)
}

/// 秒传：保留当前会话行，标记 SUPERSEDED 并指向已完成资产。
///
/// # Errors
/// 数据库写入失败。
pub async fn mark_superseded(
    tx: &DatabaseTransaction,
    asset: asset::Model,
    target: Uuid,
) -> Result<(), DocumentError> {
    let mut active: asset::ActiveModel = asset.into();
    active.status = Set(UploadStatus::Superseded.as_str().to_string());
    active.superseded = Set(Some(target));
    active.updated_at = Set(Utc::now().fixed_offset());
    active.update(tx).await?;
    Ok(())
}

/// 收尾成功：COMPLETED + 整文件摘要，并清掉会话有效期。
///
/// # Errors
/// 数据库写入失败。
pub async fn mark_completed(
    tx: &DatabaseTransaction,
    asset: &asset::Model,
    sha: &str,
) -> Result<(), DocumentError> {
    let mut active: asset::ActiveModel = asset.clone().into();
    active.status = Set(UploadStatus::Completed.as_str().to_string());
    active.sha = Set(Some(sha.to_string()));
    active.expires_at = Set(None);
    active.updated_at = Set(Utc::now().fixed_offset());
    active.update(tx).await?;
    Ok(())
}

/// 收尾失败：FAILED + 归档，并清掉分片登记（字节留在 CAS，可能是别人的内容）。
///
/// # Errors
/// 数据库写入失败。
pub async fn mark_failed(
    tx: &DatabaseTransaction,
    asset: asset::Model,
) -> Result<(), DocumentError> {
    let now = Utc::now().fixed_offset();
    let asset_id = asset.id;
    let mut active: asset::ActiveModel = asset.into();
    active.status = Set(UploadStatus::Failed.as_str().to_string());
    active.archived_at = Set(Some(now));
    active.updated_at = Set(now);
    active.update(tx).await?;

    chunk::Entity::delete_many()
        .filter(chunk::Column::AssetId.eq(asset_id))
        .exec(tx)
        .await?;
    Ok(())
}

/// 本人资产分页（`page` 从 1 起，`size` 夹在 1..=100）。
///
/// 返回行与总数，展示映射留给 api。
///
/// # Errors
/// 数据库读取失败。
pub async fn list_owned(
    tx: &DatabaseTransaction,
    creator: Uuid,
    page: u32,
    size: u32,
    status: Option<&UploadStatus>,
) -> Result<(Vec<asset::Model>, u64), DocumentError> {
    let status_filter = status
        .map(UploadStatus::as_str)
        .unwrap_or(UploadStatus::Completed.as_str());

    let selector = asset::Entity::find()
        .filter(asset::Column::Creator.eq(creator))
        .filter(asset::Column::ArchivedAt.is_null())
        .filter(asset::Column::Status.eq(status_filter))
        .order_by_asc(asset::Column::Index)
        .order_by_desc(asset::Column::CreatedAt);

    let count = selector.clone().count(tx).await?;

    let page = page.max(1);
    let size = size.clamp(1, 100);
    let rows = selector
        .paginate(tx, size as u64)
        .fetch_page((page as u64).saturating_sub(1))
        .await?;
    Ok((rows, count))
}
