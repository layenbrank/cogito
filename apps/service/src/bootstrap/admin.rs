//! 启动时幂等就位平台超级管理员（`auth.role = ADMIN`），并给他开通个人空间。
//!
//! Backend Console（`apps/backend`）全挂 `Auth::admin()`，公开注册只会建 `USER`，
//! 没有这条种子就永远进不了管理面。凭据来自 `auth.bootstrap_admin`（YAML / `COGITO__AUTH__BOOTSTRAP_ADMIN__*`）。
//!
//! 账号就位后还要 `provision_personal`：没有个人租户，`GET /tenants` 就是空数组，
//! 客户端解析不到租户 → 组织模型 / 服务端任务 / MCP 全部降级。
//! 注册、管理建号、SSO 三条路都开了空间，bootstrap 这条不能是例外。

use chrono::Utc;
use entity::auth;
use identity::{AccountStatus, PlatformRole};
use sea_orm::{ActiveModelTrait, ColumnTrait, EntityTrait, QueryFilter, Set};
use uuid::Uuid;

use crate::configures::configure::Configure;
use crate::databases::database::Storage;
use crate::services::tenant::service::TenantService;
use crate::utils::encryption::encrypt_password;

/// 按配置确保平台 ADMIN 账号存在且可用。
///
/// - 未启用配置：直接返回 Ok
/// - 账号不存在：创建 `ADMIN` + `ACTIVE`
/// - 账号已存在：补升 `ADMIN` / 启停为 `ACTIVE`；仅当 `sync_password` 时改密
pub async fn ensure_bootstrap_admin(
    storage: &Storage,
    config: &Configure,
) -> Result<(), BootstrapAdminError> {
    let bootstrap = &config.auth.bootstrap_admin;
    if !bootstrap.is_enabled() {
        tracing::debug!("auth.bootstrap_admin 未配置，跳过平台管理员种子");
        return Ok(());
    }

    let username = bootstrap.username.trim();
    let password = bootstrap.password.as_str();
    let now = Utc::now().fixed_offset();
    let encrypted = encrypt_password(password, &config.encryption(), config.aes_key())
        .map_err(BootstrapAdminError::Encryption)?;

    let existing = auth::Entity::find()
        .filter(auth::Column::Username.eq(username))
        .one(storage.raw())
        .await
        .map_err(|e| BootstrapAdminError::Database(e.to_string()))?;

    let user_id = match existing {
        None => {
            let id = Uuid::new_v4();
            auth::ActiveModel {
                id: Set(id),
                username: Set(username.to_string()),
                password: Set(encrypted),
                email: Set(None),
                phone: Set(None),
                age: Set(None),
                gender: Set(None),
                birthday: Set(None),
                avatar: Set(None),
                role: Set(PlatformRole::Admin.as_str().to_string()),
                status: Set(AccountStatus::Active.as_str().to_string()),
                archived_at: Set(None),
                created_at: Set(now),
                creator: Set(None),
                updated_at: Set(now),
                updater: Set(None),
                expires_at: Set(None),
            }
            .insert(storage.raw())
            .await
            .map_err(|e| BootstrapAdminError::Database(e.to_string()))?;

            tracing::info!(username, "已创建平台超级管理员（auth.bootstrap_admin）");
            id
        }
        Some(user) => {
            let mut active: auth::ActiveModel = user.clone().into();
            let mut changed = false;

            if user.role != PlatformRole::Admin.as_str() {
                active.role = Set(PlatformRole::Admin.as_str().to_string());
                changed = true;
            }
            if user.status != AccountStatus::Active.as_str() {
                active.status = Set(AccountStatus::Active.as_str().to_string());
                changed = true;
            }
            if bootstrap.sync_password {
                active.password = Set(encrypted);
                changed = true;
            }

            if changed {
                active.updated_at = Set(now);
                active
                    .update(storage.raw())
                    .await
                    .map_err(|e| BootstrapAdminError::Database(e.to_string()))?;
                tracing::info!(
                    username,
                    sync_password = bootstrap.sync_password,
                    "已更新平台超级管理员（auth.bootstrap_admin）"
                );
            } else {
                tracing::debug!(username, "平台超级管理员已就位，无需变更");
            }
            user.id
        }
    };

    // 平台管理员也必须有自己的空间：`GET /tenants` 为空时，客户端解析不到租户，
    // 组织模型（goose provider 注册）、服务端任务与 MCP 工具全部降级 —— 桌面上表现成
    // 「暂无组织模型（需登录）」。注册 / 管理建号 / SSO 三条路都会开个人租户，
    // 只有 bootstrap 这条漏了，这里补上（幂等：已有 PERSONAL 成员关系直接返回）。
    TenantService::provision_personal(storage, user_id, username)
        .await
        .map_err(|error| BootstrapAdminError::Tenant(error.to_string()))?;

    Ok(())
}

#[derive(Debug, thiserror::Error)]
pub enum BootstrapAdminError {
    #[error("加密密码失败: {0}")]
    Encryption(#[from] crate::utils::encryption::EncryptionError),
    #[error("数据库错误: {0}")]
    Database(String),
    #[error("开通个人租户失败: {0}")]
    Tenant(String),
}
