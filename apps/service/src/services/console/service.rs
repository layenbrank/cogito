//! 控制台用例编排：运维首页计数汇总 + 本人的界面偏好读写。
//!
//! 读写与计数都在 [`super::repository`]；本层只做上限校验与契约映射。

use uuid::Uuid;

use crate::guards::platform::PlatformScope;
use crate::services::console::error::ConsoleError;
use crate::services::console::repository::{self, PreferenceSlots};
use crate::services::console::schema::{PreferenceP, PreferenceR, SummaryR};

const MAX_NAV: usize = 64;
const MAX_PINNED: usize = 64;
const MAX_WIDGETS: usize = 32;
const MAX_BOOKMARKS: usize = 40;

pub struct ConsoleService;

impl ConsoleService {
    /// # Errors
    /// 数据库读取失败。
    pub async fn summary(scope: &PlatformScope) -> Result<SummaryR, ConsoleError> {
        let tx = scope.tx();
        Ok(SummaryR {
            users: repository::count_users(tx).await?,
            tenants: repository::count_tenants(tx).await?,
            open_exceptions: repository::count_open_exceptions(tx).await?,
            running_agents: repository::count_running_agents(tx).await?,
            running_indexes: repository::count_running_indexes(tx).await?,
        })
    }

    /// # Errors
    /// 数据库读取失败。
    pub async fn to_read(
        scope: &PlatformScope,
        actor: Uuid,
    ) -> Result<Option<PreferenceR>, ConsoleError> {
        Ok(repository::find_preference(scope.tx(), actor)
            .await?
            .map(repository::into_r))
    }

    /// # Errors
    /// 任一槽位超长，或数据库写入失败。
    pub async fn to_update(
        scope: &PlatformScope,
        actor: Uuid,
        body: PreferenceP,
    ) -> Result<PreferenceR, ConsoleError> {
        check_len(body.nav_order.len(), MAX_NAV, "navOrder")?;
        check_len(body.pinned_nav.len(), MAX_PINNED, "pinnedNav")?;
        check_len(
            body.dashboard_widgets.len(),
            MAX_WIDGETS,
            "dashboardWidgets",
        )?;
        check_len(body.bookmarks.len(), MAX_BOOKMARKS, "bookmarks")?;

        let model = repository::save_preference(
            scope.tx(),
            actor,
            PreferenceSlots {
                nav_order: body.nav_order,
                pinned_nav: body.pinned_nav,
                dashboard_widgets: body.dashboard_widgets,
                bookmarks: body.bookmarks,
            },
        )
        .await?;
        Ok(repository::into_r(model))
    }
}

fn check_len(len: usize, max: usize, field: &str) -> Result<(), ConsoleError> {
    if len > max {
        return Err(ConsoleError::BadParam(format!("{field} 过长")));
    }
    Ok(())
}
