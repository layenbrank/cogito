//! 字典合并读守卫：一次读两套作用域（全局目录 + 本租户覆盖）。
//!
//! 字典是「平台维护的全局词表 + 每个租户自己的覆盖」两层，成员看到的合并目录必须同时读
//! 两侧，而这两侧的行级策略互不相通：`dict_type` / `dict_item` / `dict_type_item` 的行
//! `tenantID IS NULL`，只有特权角色看得到；`dict_tenant_item` 的行只对本租户可见。
//!
//! 于是这里把「两段作用域」合成一个句柄，而不是让 `services` 自己去开
//! （门禁 R7/R8 都要求进入作用域的调用点只出现在 `src/guards/`）：
//! - 租户侧**借用调用方已有的事务**（[`TenantCtx`] 里那个，成员关系与权限已在那里判定过），
//!   所以本守卫不多开一个连接，也不改变判权结果；
//! - 平台侧单独开一段只读事务，用完即 [`rollback`](Self::rollback)。
//!
//! 只提供读：合并目录是纯读路径。哪天真要写全局词表，写入口仍是 [`crate::guards::platform`]。

use identity::TenantId;
use sea_orm::DatabaseTransaction;

use crate::databases::database::Storage;
use crate::guards::tenant::TenantCtx;

/// 字典合并读的作用域组合：平台特权事务 + 调用方的租户事务。
///
/// 生命周期与一次读绑定：**不得跨越外部网络调用持有**（会多占一条特权连接）。
pub struct DictionaryScope<'a> {
    platform: DatabaseTransaction,
    tenant: &'a DatabaseTransaction,
    tenant_id: TenantId,
}

impl<'a> DictionaryScope<'a> {
    /// 以调用方的租户作用域为租户侧，另开一段平台只读事务。
    ///
    /// # Errors
    /// 平台特权事务无法开启（或应用角色无法提权）时返回底层数据库错误。
    pub async fn open(storage: &Storage, ctx: &'a TenantCtx) -> Result<Self, sea_orm::DbErr> {
        let tenant_id = ctx.tenant_id();
        let platform = storage.platform_tx().await?;

        Ok(Self {
            platform,
            tenant: ctx.tx(),
            tenant_id,
        })
    }

    /// 平台特权事务：全局词表行（`tenantID IS NULL`）从这里读。
    #[must_use]
    pub const fn platform(&self) -> &DatabaseTransaction {
        &self.platform
    }

    /// 租户事务：本租户的覆盖行从这里读；所有权仍归调用方的 [`TenantCtx`]。
    #[must_use]
    pub const fn tenant(&self) -> &DatabaseTransaction {
        self.tenant
    }

    /// 当前租户（合并时判定覆盖归属用）。
    #[must_use]
    pub const fn tenant_id(&self) -> TenantId {
        self.tenant_id
    }

    /// 只释放平台侧事务；租户侧随调用方的 [`TenantCtx`] 结束。
    ///
    /// # Errors
    /// 回滚失败时返回底层数据库错误。
    pub async fn rollback(self) -> Result<(), sea_orm::DbErr> {
        self.platform.rollback().await
    }
}
