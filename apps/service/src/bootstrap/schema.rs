//! 启动期 schema 探针：库里的列与 `entity` 声明不一致时，把它喊出来。
//!
//! # 为什么必须有
//!
//! 仓库约定「不升表版本，直接重置」：改字段就改建库脚本，然后 `migrate:fresh`。
//! 但这条约定缺了后半个机制——**已经存在的库跑 `migrate up` 是 no-op**（v1 记在
//! `migration` 表里，migrator 认为无事可做），服务自己也不会核对。
//!
//! 实盘踩到过：`gateway_usage` 少了 `cacheHitTokens` / `cacheMissTokens` /
//! `reasoningTokens` 三列，而写它的是 best-effort 记账路径（失败只 warn）——
//! 于是每笔调用的计量都被静默吞掉，配额却在 Redis 里照常累加。
//!
//! # 判据
//!
//! 期望值取 `entity`：ORM 运行时真正 SELECT / INSERT 的列就是它，所以「实体有、库里没有」
//! 必然在那张表第一次读写时炸。一次 `information_schema` 查询拿到全库列，逐表比对。
//!
//! # 不检查什么
//!
//! 只比「表在不在、列在不在」。类型不符不在此列：库里有列而类型不对时 Postgres 会当场
//! 报错（比缺列更容易发现），把 `ColumnType` 与 `udt_name` 做全量映射不值得。

use std::collections::{HashMap, HashSet};

use sea_orm::entity::prelude::{ColumnTrait, EntityName, EntityTrait, IdenStatic};
use sea_orm::strum::IntoEnumIterator;
use sea_orm::{ConnectionTrait, DatabaseBackend, Statement};

use crate::databases::database::Storage;

/// 一张表的偏差：缺的列；整张表都不存在时 `missing` 为空、`table_missing` 为真。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Drift {
    pub table: &'static str,
    pub table_missing: bool,
    pub missing: Vec<String>,
}

impl Drift {
    /// 一行人读的说明，直接进日志与 `/ready` 的 detail。
    #[must_use]
    pub fn describe(&self) -> String {
        if self.table_missing {
            return format!("{}（整张表不存在）", self.table);
        }
        format!("{}（缺列：{}）", self.table, self.missing.join(", "))
    }
}

/// 全库偏差；空表示库与 `entity` 一致。
///
/// # Errors
/// `information_schema` 查询失败（库不可达）时返回底层数据库错误。
pub async fn drift(db: &Storage) -> Result<Vec<Drift>, sea_orm::DbErr> {
    let live = live_columns(db).await?;

    let mut out = Vec::new();
    // 顺序固定（按字母），日志与探针输出才稳定可 diff。
    // 新增实体必须加进这里：漏登记等于给那张表免检。
    macro_rules! check {
        ($($module:ident),+ $(,)?) => {
            $(
                if let Some(found) = compare::<entity::$module::Entity>(
                    live.get(table_of::<entity::$module::Entity>()),
                ) {
                    out.push(found);
                }
            )+
        };
    }
    check! {
        agent_approval,
        agent_task,
        asset,
        auth,
        billing_price,
        chat_message,
        chat_session,
        chat_sync_batch,
        chat_usage,
        chunk,
        console_preference,
        consumed_event,
        dict_item,
        dict_tenant_item,
        dict_type,
        dict_type_item,
        exception,
        gateway_audit,
        gateway_model,
        gateway_provider,
        gateway_usage,
        outbox,
        payment_order,
        rag_index_task,
        scheduled_job,
        sso_connection,
        subscription,
        tenant,
        tenant_member,
    }
    Ok(out)
}

/// 实体对应的真实表名（`#[sea_orm(table_name = ...)]`）。
fn table_of<E: EntityTrait>() -> &'static str {
    <E as EntityName>::table_name(&E::default())
}

/// 启动自检：库的列与 `entity` 不一致时逐表打 ERROR，并给出修复指引。
///
/// 只喊不停：drift 影响的是**动到那张表**的接口，其余接口照常可用；据此拒启会把
/// 「一个表少一列」放大成整站不可用。真正需要门禁的地方是 `/ready`（运维面）。
pub async fn warn_if_drifted(db: &Storage) {
    let found = match drift(db).await {
        Ok(found) => found,
        Err(error) => {
            tracing::warn!(error = %error, "schema 自检失败（跳过）");
            return;
        }
    };
    if found.is_empty() {
        tracing::debug!("schema 与 entity 一致");
        return;
    }

    for item in &found {
        tracing::error!(
            table = item.table,
            missing = ?item.missing,
            "schema 与 entity 不一致：{}",
            item.describe()
        );
    }
    tracing::error!(
        tables = found.len(),
        "库结构与 entity 不一致，上列字段的读写会全部失败（best-effort 路径只会静默丢数据）。\
         仓库不写增量迁移：改过建库脚本后请 `pnpm --filter @cogito/service migrate:fresh` \
         重建本库，或按上列缺失字段手工 `ALTER TABLE`"
    );
}

/// 当前 schema 下每张表的列名。
async fn live_columns(db: &Storage) -> Result<HashMap<String, HashSet<String>>, sea_orm::DbErr> {
    let stmt = Statement::from_string(
        DatabaseBackend::Postgres,
        "select table_name::text, column_name::text \
         from information_schema.columns \
         where table_schema = current_schema()"
            .to_string(),
    );
    let rows = db.raw().query_all_raw(stmt).await?;

    let mut out: HashMap<String, HashSet<String>> = HashMap::new();
    for row in rows {
        let table: String = row.try_get("", "table_name")?;
        let column: String = row.try_get("", "column_name")?;
        out.entry(table).or_default().insert(column);
    }
    Ok(out)
}

/// 单表比对：实体声明的列必须都在库里。
fn compare<E>(live: Option<&HashSet<String>>) -> Option<Drift>
where
    E: EntityTrait,
    E::Column: ColumnTrait + IdenStatic + IntoEnumIterator,
{
    let table = table_of::<E>();

    let Some(live) = live else {
        return Some(Drift {
            table,
            table_missing: true,
            missing: Vec::new(),
        });
    };
    let missing: Vec<String> = E::Column::iter()
        .map(|column| column.as_str().to_string())
        .filter(|name| !live.contains(name))
        .collect();
    if missing.is_empty() {
        return None;
    }
    Some(Drift {
        table,
        table_missing: false,
        missing,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn columns_of<E>() -> HashSet<String>
    where
        E: EntityTrait,
        E::Column: ColumnTrait + IdenStatic + IntoEnumIterator,
    {
        E::Column::iter()
            .map(|column| column.as_str().to_string())
            .collect()
    }

    #[test]
    fn entity_columns_use_the_wire_names() {
        // 探针的判据完全依赖这一点：`as_str()` 必须是库里的真实列名（含驼峰），
        // 而不是 Rust 字段名 —— 否则它会把「一致」判成「缺列」。
        assert_eq!(
            <entity::gateway_usage::Column as IdenStatic>::as_str(
                &entity::gateway_usage::Column::CacheHitTokens
            ),
            "cacheHitTokens"
        );
        assert_eq!(
            <entity::auth::Column as IdenStatic>::as_str(&entity::auth::Column::Avatar),
            "avatar"
        );
    }

    #[test]
    fn table_name_comes_from_the_entity() {
        assert_eq!(table_of::<entity::gateway_usage::Entity>(), "gateway_usage");
    }

    #[test]
    fn missing_table_is_reported_as_such() {
        let found = compare::<entity::gateway_usage::Entity>(None).expect("整表缺失要报");
        assert!(found.table_missing);
        assert_eq!(found.describe(), "gateway_usage（整张表不存在）");
    }

    #[test]
    fn missing_columns_are_listed_with_wire_names() {
        let mut live: HashSet<String> = HashSet::new();
        live.insert("id".to_string());
        let found = compare::<entity::gateway_usage::Entity>(Some(&live)).expect("缺列要报");
        assert!(!found.table_missing);
        assert!(
            found.missing.contains(&"cacheHitTokens".to_string()),
            "缺列要按线上列名报出来，实际：{:?}",
            found.missing
        );
    }

    #[test]
    fn complete_schema_reports_nothing() {
        let live = columns_of::<entity::gateway_usage::Entity>();
        assert_eq!(compare::<entity::gateway_usage::Entity>(Some(&live)), None);
    }
}
