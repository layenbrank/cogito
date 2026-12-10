//! `agent_goal` 查询。没有 HTTP，没有「是否无人值守」的判定。

use cogito_database::entity::agent_goal::{self, ReadP};
use sea_orm::ConnectionTrait;
use sea_orm::TransactionTrait;

use crate::bridge::constant::GOAL_STATUS_RUNNING;

fn goal_running_read(session_id: &str) -> agent_goal::Read {
    agent_goal::Read {
        id: None,
        sessionID: Some(session_id.to_string()),
        status: Some(GOAL_STATUS_RUNNING.to_string()),
    }
}

/// 按调用方已经算好的会话键查「还在 running」的目标行。
///
/// `thread` 为空、或与 `raw` 相同：只查原文。否则原文和剥掉前缀的 thread id 都查。
pub(crate) async fn find_running_goals(
    db: &(impl ConnectionTrait + TransactionTrait),
    raw: &str,
    thread: &str,
) -> Result<Vec<agent_goal::Model>, cogito_core::Exception> {
    let params = if thread.is_empty() || thread == raw {
        ReadP::One(goal_running_read(raw))
    } else {
        ReadP::Many(vec![goal_running_read(raw), goal_running_read(thread)])
    };
    cogito_core::agent_goal::Service::toRead(db, params).await
}
