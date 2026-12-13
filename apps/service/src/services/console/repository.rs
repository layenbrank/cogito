//! 控制台偏好行的读写，以及运维首页那五个计数。
//!
//! 计数**一律转手给拥有该表的层**（`identity` / 异常台账 / `agent` / `rag`）：本域没有一张
//! 表的所有权，自己写 `Entity::find().count()` 就等于把别人的状态字面量（`015`、`009`）
//! 抄进第二份。偏好行是控制台自己的表，读写留在这里。

use entity::console_preference;
use sea_orm::{ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, Set};
use serde_json::Value;
use uuid::Uuid;

use crate::services::console::error::ConsoleError;
use crate::services::console::schema::PreferenceR;

/// 四个可自定义的界面槽位（已按上限校验过）。
pub struct PreferenceSlots {
    pub nav_order: Vec<String>,
    pub pinned_nav: Vec<String>,
    pub dashboard_widgets: Vec<String>,
    pub bookmarks: Vec<Value>,
}

fn db(err: sea_orm::DbErr) -> ConsoleError {
    ConsoleError::Db(err.to_string())
}

// ---------------------------------------------------------------- 偏好行

/// # Errors
/// 数据库读取失败。
pub async fn find_preference(
    tx: &impl ConnectionTrait,
    user_id: Uuid,
) -> Result<Option<console_preference::Model>, ConsoleError> {
    console_preference::Entity::find()
        .filter(console_preference::Column::UserId.eq(user_id))
        .one(tx)
        .await
        .map_err(db)
}

/// 有则改、无则插。
///
/// # Errors
/// 数据库写入失败。
pub async fn save_preference(
    tx: &impl ConnectionTrait,
    user_id: Uuid,
    slots: PreferenceSlots,
) -> Result<console_preference::Model, ConsoleError> {
    let now = chrono::Utc::now().fixed_offset();
    let nav_order = string_list(slots.nav_order);
    let pinned_nav = string_list(slots.pinned_nav);
    let dashboard_widgets = string_list(slots.dashboard_widgets);
    let bookmarks = Value::Array(slots.bookmarks);

    if let Some(row) = find_preference(tx, user_id).await? {
        let mut active: console_preference::ActiveModel = row.into();
        active.nav_order = Set(nav_order);
        active.pinned_nav = Set(pinned_nav);
        active.dashboard_widgets = Set(dashboard_widgets);
        active.bookmarks = Set(bookmarks);
        active.updated_at = Set(now);
        active.updater = Set(Some(user_id));
        return active.update(tx).await.map_err(db);
    }

    console_preference::ActiveModel {
        id: Set(Uuid::new_v4()),
        user_id: Set(user_id),
        nav_order: Set(nav_order),
        pinned_nav: Set(pinned_nav),
        dashboard_widgets: Set(dashboard_widgets),
        bookmarks: Set(bookmarks),
        created_at: Set(now),
        creator: Set(Some(user_id)),
        updated_at: Set(now),
        updater: Set(Some(user_id)),
    }
    .insert(tx)
    .await
    .map_err(db)
}

/// # Errors
/// 数据库读取失败。
pub async fn count_users(tx: &impl ConnectionTrait) -> Result<u64, ConsoleError> {
    identity::persistence::count_rows(tx)
        .await
        .map_err(|err| ConsoleError::Db(err.to_string()))
}

/// # Errors
/// 数据库读取失败。
pub async fn count_tenants(tx: &impl ConnectionTrait) -> Result<u64, ConsoleError> {
    identity::tenant::count(tx)
        .await
        .map_err(|err| ConsoleError::Db(err.to_string()))
}

/// # Errors
/// 数据库读取失败。
pub async fn count_open_exceptions(tx: &impl ConnectionTrait) -> Result<u64, ConsoleError> {
    crate::services::exception::repository::count_open(tx)
        .await
        .map_err(|err| ConsoleError::Db(err.to_string()))
}

/// # Errors
/// 数据库读取失败。
pub async fn count_running_agents(tx: &impl ConnectionTrait) -> Result<u64, ConsoleError> {
    agent::persistence::count_running(tx)
        .await
        .map_err(|err| ConsoleError::Db(err.to_string()))
}

/// # Errors
/// 数据库读取失败。
pub async fn count_running_indexes(tx: &impl ConnectionTrait) -> Result<u64, ConsoleError> {
    rag::persistence::count_running(tx)
        .await
        .map_err(|err| ConsoleError::Db(err.to_string()))
}

// ---------------------------------------------------------------- 契约映射

pub fn into_r(model: console_preference::Model) -> PreferenceR {
    PreferenceR {
        id: model.id.to_string(),
        user_id: model.user_id.to_string(),
        nav_order: string_array(&model.nav_order),
        pinned_nav: string_array(&model.pinned_nav),
        dashboard_widgets: string_array(&model.dashboard_widgets),
        bookmarks: match model.bookmarks {
            Value::Array(items) => items,
            _ => vec![],
        },
        updated_at: model.updated_at.timestamp_millis(),
    }
}

fn string_list(items: Vec<String>) -> Value {
    Value::Array(items.into_iter().map(Value::String).collect())
}

fn string_array(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect(),
        _ => vec![],
    }
}
