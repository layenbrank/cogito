//! 启动自检：`agent.chat_model` 是否在网关模型目录里。
//!
//! 目录（`gateway_model`）与配置是两份真源。配置里写了一个目录里没有的名字时，服务端
//! agent / 定时任务要到**第一步**才以 404（`400001` 模型不存在）失败、落成台账 `017`。
//! 启动时 warn 一次，运维不必等第一个任务到点才发现。
//!
//! 只 warn，不 fail：模型可以后补（管理员随时能加一行），缺模型不该让整个 api 起不来。

use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

use crate::configures::configure::Configure;
use crate::databases::database::Storage;
use crate::guards::platform::PlatformScope;

/// 配置里的对话模型不在目录里时打一条 warn（读一次平台作用域，查完即回滚）。
pub async fn warn_if_agent_model_missing(storage: &Storage, config: &Configure) {
    let model = config.agent.chat_model.trim();
    if model.is_empty() {
        return;
    }

    let scope = match PlatformScope::open(storage).await {
        Ok(scope) => scope,
        Err(error) => {
            tracing::warn!(error = %error, "无法检查 agent.chat_model 是否在网关目录里（跳过）");
            return;
        }
    };

    // 归档行不算：运行时解析（`find_model`）也不认它
    let found = entity::gateway_model::Entity::find()
        .filter(entity::gateway_model::Column::Name.eq(model))
        .filter(entity::gateway_model::Column::ArchivedAt.is_null())
        .one(scope.tx())
        .await;
    if let Err(error) = scope.rollback().await {
        tracing::debug!(error = %error, "模型自检事务回滚失败");
    }

    match found {
        Ok(Some(_)) => tracing::debug!(model, "agent.chat_model 在网关目录里"),
        Ok(None) => tracing::warn!(
            model,
            "agent.chat_model 不在网关模型目录里：服务端 agent / 定时任务会在第一步失败\
             （400001 模型不存在）。请在后台「网关 → 模型」启用同名模型，\
             或把配置改成目录里的名字"
        ),
        Err(error) => tracing::warn!(error = %error, "检查 agent.chat_model 失败（跳过）"),
    }
}
