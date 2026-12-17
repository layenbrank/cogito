//! agent 任务台账行 → 出参投影（只读、无副作用）。

use entity::agent_task;

use crate::orchestrations::agent::{pending_approval, steps_from_progress};
use crate::services::agent::schema::{
    TaskR, ThreadGateR, ThreadR, ThreadSnapshotR, ThreadTurnR,
};

const STATUS_SUCCEEDED: &str = "016";
const STATUS_FAILED: &str = "017";

/// task 台账行投影为桌面/云端共用的规范 Thread 快照。
pub(super) fn to_thread_snapshot(task: &TaskR) -> ThreadSnapshotR {
    let pending = task.pending_approval.as_ref();
    let status = if task.status == STATUS_SUCCEEDED || task.status == STATUS_FAILED {
        "settled"
    } else if pending.is_some() {
        "awaiting-approval"
    } else {
        "running"
    };
    let turn_status = if task.status == STATUS_SUCCEEDED {
        "succeeded"
    } else if task.status == STATUS_FAILED {
        "failed"
    } else {
        "running"
    };
    let gates = pending
        .map(|approval| {
            vec![ThreadGateR {
                gate_id: approval.approval_id.clone(),
                thread_id: task.id.clone(),
                status: "pending".to_string(),
                step: Some(approval.step),
                tool: Some(approval.tool.clone()),
                arguments: Some(approval.arguments.clone()),
                expires_at: Some(approval.expires_at),
            }]
        })
        .unwrap_or_default();
    ThreadSnapshotR {
        thread: ThreadR {
            thread_id: task.id.clone(),
            backend: "cloud".to_string(),
            objective: task.objective.clone(),
            status: status.to_string(),
            created_at: task.created_at,
            updated_at: task.updated_at,
        },
        turn: ThreadTurnR {
            run_id: task.id.clone(),
            status: turn_status.to_string(),
            steps: task.steps,
            max_steps: task.max_steps,
            progress: task.progress.clone(),
            error: task.error.clone(),
        },
        gates,
        result: match (&task.result, task.finished) {
            (Some(result), Some(finished)) => {
                let mut value = result.clone();
                if let Some(object) = value.as_object_mut() {
                    object
                        .entry("finished".to_string())
                        .or_insert(serde_json::Value::Bool(finished));
                }
                Some(value)
            }
            (Some(result), None) => Some(result.clone()),
            _ => None,
        },
    }
}

pub(super) fn render(row: &agent_task::Model, progress: Option<&str>) -> TaskR {
    TaskR {
        id: row.id.to_string(),
        tenant_id: row.tenant_id.to_string(),
        user_id: row.user_id.map(|id| id.to_string()),
        status: row.status.clone(),
        objective: row.objective.clone(),
        model: row.model.clone(),
        max_steps: row.max_steps,
        allowed_tools: tools_of(row),
        steps: progress.and_then(steps_from_progress).unwrap_or(row.steps),
        progress: progress.map(str::to_owned),
        pending_approval: progress.and_then(pending_approval),
        finished: row
            .result
            .as_ref()
            .and_then(|result| result.get("finished"))
            .and_then(serde_json::Value::as_bool),
        result: row.result.clone(),
        error: row.error.clone(),
        created_at: row.created_at.timestamp_millis(),
        updated_at: row.updated_at.timestamp_millis(),
    }
}

/// 台账里的工具白名单；坏形状（非字符串数组）当下线处理，不让它把整个响应带崩。
fn tools_of(row: &agent_task::Model) -> Vec<String> {
    let Some(items) = row.allowed_tools.as_array() else {
        tracing::error!(task = %row.id, "agent 台账的工具列不是数组");
        return Vec::new();
    };

    items
        .iter()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orchestrations::agent::PendingApproval;

    fn task(status: &str) -> TaskR {
        TaskR {
            id: "task-1".into(),
            tenant_id: "tenant-1".into(),
            user_id: None,
            status: status.into(),
            objective: "整理手册".into(),
            model: "m".into(),
            max_steps: 4,
            allowed_tools: vec![],
            steps: 1,
            progress: Some("step:1/4".into()),
            pending_approval: None,
            finished: None,
            result: None,
            error: None,
            created_at: 10,
            updated_at: 20,
        }
    }

    #[test]
    fn pending_approval_projects_to_thread_gate() {
        let mut row = task("015");
        row.pending_approval = Some(PendingApproval {
            approval_id: "gate-1".into(),
            step: 2,
            tool: "memory_write".into(),
            arguments: "{}".into(),
            expires_at: 99,
        });
        let snapshot = to_thread_snapshot(&row);
        assert_eq!(snapshot.thread.thread_id, "task-1");
        assert_eq!(snapshot.thread.status, "awaiting-approval");
        assert_eq!(snapshot.turn.status, "running");
        assert_eq!(snapshot.gates.len(), 1);
        assert_eq!(snapshot.gates[0].gate_id, "gate-1");
        assert_eq!(snapshot.gates[0].tool.as_deref(), Some("memory_write"));
    }

    #[test]
    fn succeeded_task_projects_settled_snapshot_and_finished_result() {
        let mut row = task(STATUS_SUCCEEDED);
        row.finished = Some(true);
        row.result = Some(serde_json::json!({ "answer": "完成" }));
        let snapshot = to_thread_snapshot(&row);
        assert_eq!(snapshot.thread.status, "settled");
        assert_eq!(snapshot.turn.status, "succeeded");
        assert!(snapshot.gates.is_empty());
        let result = snapshot.result.expect("result");
        assert_eq!(result["finished"], serde_json::json!(true));
    }
}
