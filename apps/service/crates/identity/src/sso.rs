//! SSO 连接行（`sso_connection`）的读写。
//!
//! 连接是租户的登录配置，和 `tenant` / `tenant_member` 同属身份边界，所以写者只有本 crate。
//! 加密、状态白名单、issuer 归一化、OIDC 往返都在调用方（api 的 sso 域），这里只搬行。

use chrono::{DateTime, FixedOffset};
use entity::sso_connection;
use sea_orm::{ActiveModelTrait, ConnectionTrait, EntityTrait, Set};
use uuid::Uuid;

use crate::persistence::PersistError;

/// 新建一条连接（字段已由调用方归一化与加密）。
pub struct NewConnection {
    pub tenant_id: Uuid,
    pub provider: String,
    pub issuer: String,
    pub client_id: String,
    pub client_secret_enc: String,
    pub redirect_uri: String,
    pub status: String,
}

/// 局部更新：`None` 表示该列不动。
#[derive(Default)]
pub struct ConnectionPatch {
    pub provider: Option<String>,
    pub issuer: Option<String>,
    pub client_id: Option<String>,
    pub client_secret_enc: Option<String>,
    pub redirect_uri: Option<String>,
    pub status: Option<String>,
}

/// 全部连接（平台运维面；跨租户）。
///
/// # Errors
/// 数据库读取失败。
pub async fn list<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<sso_connection::Model>, PersistError> {
    Ok(sso_connection::Entity::find().all(conn).await?)
}

/// 按 id 读取；不存在返回 `None`。
///
/// # Errors
/// 数据库读取失败。
pub async fn find<C: ConnectionTrait>(
    conn: &C,
    id: Uuid,
) -> Result<Option<sso_connection::Model>, PersistError> {
    Ok(sso_connection::Entity::find_by_id(id).one(conn).await?)
}

/// # Errors
/// 数据库写入失败。
pub async fn insert<C: ConnectionTrait>(
    conn: &C,
    new: NewConnection,
    actor: Uuid,
) -> Result<sso_connection::Model, PersistError> {
    let now = chrono::Utc::now().fixed_offset();
    Ok(sso_connection::ActiveModel {
        id: Set(Uuid::new_v4()),
        tenant_id: Set(new.tenant_id),
        provider: Set(new.provider),
        issuer: Set(new.issuer),
        client_id: Set(new.client_id),
        client_secret_enc: Set(new.client_secret_enc),
        redirect_uri: Set(new.redirect_uri),
        status: Set(new.status),
        archived_at: Set(None),
        created_at: Set(now),
        creator: Set(Some(actor)),
        updated_at: Set(now),
        updater: Set(Some(actor)),
        expires_at: Set(None),
    }
    .insert(conn)
    .await?)
}

/// # Errors
/// 数据库写入失败。
pub async fn save<C: ConnectionTrait>(
    conn: &C,
    row: sso_connection::Model,
    patch: ConnectionPatch,
    actor: Uuid,
    now: DateTime<FixedOffset>,
) -> Result<sso_connection::Model, PersistError> {
    let mut active: sso_connection::ActiveModel = row.into();
    if let Some(provider) = patch.provider {
        active.provider = Set(provider);
    }
    if let Some(issuer) = patch.issuer {
        active.issuer = Set(issuer);
    }
    if let Some(client_id) = patch.client_id {
        active.client_id = Set(client_id);
    }
    if let Some(enc) = patch.client_secret_enc {
        active.client_secret_enc = Set(enc);
    }
    if let Some(redirect_uri) = patch.redirect_uri {
        active.redirect_uri = Set(redirect_uri);
    }
    if let Some(status) = patch.status {
        active.status = Set(status);
    }
    active.updated_at = Set(now);
    active.updater = Set(Some(actor));
    Ok(active.update(conn).await?)
}

/// 删除一行，返回是否真的删掉了（`false` = 不存在）。
///
/// # Errors
/// 数据库写入失败。
pub async fn delete<C: ConnectionTrait>(conn: &C, id: Uuid) -> Result<bool, PersistError> {
    let result = sso_connection::Entity::delete_by_id(id).exec(conn).await?;
    Ok(result.rows_affected > 0)
}
