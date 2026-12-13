#![allow(non_snake_case)]

use sea_orm::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "agent_session")]
#[serde(rename_all = "camelCase")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: String,
    pub title: String,
    pub pinned: bool,
    #[sea_orm(column_name = "providerID")]
    pub providerID: Option<String>,
    #[sea_orm(column_name = "workspaceID")]
    pub workspaceID: Option<String>,
    #[sea_orm(column_name = "createdAt")]
    pub createdAt: i64,
    #[sea_orm(column_name = "updatedAt")]
    pub updatedAt: i64,
    /// 有未读回复：`false` = 已读（默认），`true` = 这一轮跑完但用户还没打开过。
    ///
    /// 放列里而不是前端内存：切会话、重启之后未读也不该丢 —— 这正是它跟
    /// `run-state.ts` 那个「跑完待领取」集合的区别（后者只是本次进程内的运行态）。
    #[sea_orm(column_name = "unread")]
    pub unread: bool,
    /// 这一会话绑定的 goose ACP session id（S9）。
    ///
    /// 以前只活在渲染进程的 localStorage 里：换机器、清缓存、重装就丢，
    /// 「刷新后恢复进行中回合」也就跟着失效。落库之后 Rust 侧是唯一源。
    #[sea_orm(column_name = "acpSessionID")]
    pub acpSessionID: Option<String>,
    /// 绑定时用的工作目录（恢复时要原样回传给 goose，不能拿 UI 当前目录顶替）。
    #[sea_orm(column_name = "acpCwd")]
    pub acpCwd: Option<String>,
    /// 已消费到的事件序号（S9）：断线重连时告诉 goose 从哪续；0 = 从未连过。
    #[sea_orm(column_name = "lastSeq")]
    pub lastSeq: i64,
    /// 事件流所属的 agentd 进程标识：重启后旧 seq 不可比较，客户端据此丢弃游标。
    #[sea_orm(column_name = "lastEpoch")]
    pub lastEpoch: Option<String>,
    /// 路由档位（S11 起用）：`local`（默认）/ `cloud`。
    #[sea_orm(column_name = "routeTier")]
    pub routeTier: String,
    /// 会话来源：`main`（用户会话，默认）/ `subagent`（子代理派生）。
    ///
    /// 子会话有自己的 transcript 与 ACP 绑定，但那是一次派生的内部工作区，不是用户开的
    /// 会话 —— 客户端据此把它从会话列表 / 搜索 / 任务绑定里排除，只在父对话里以卡片呈现。
    #[sea_orm(column_name = "origin")]
    pub origin: String,
    /// 子会话的父会话 id（`origin = "subagent"` 时有值）；其它会话为 null。
    #[sea_orm(column_name = "parentID")]
    pub parentID: Option<String>,
}

impl ActiveModelBehavior for ActiveModel {}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Read {
    pub id: Option<String>,
    pub workspaceID: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadP {
    One(Read),
    Many(Vec<Read>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Write {
    pub id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub pinned: bool,
    pub providerID: Option<String>,
    pub workspaceID: Option<String>,
    pub createdAt: Option<i64>,
    pub updatedAt: Option<i64>,
    /// 新会话默认已读（`#[serde(default)]`）：用户点开它才会有第一条消息。
    #[serde(default)]
    pub unread: bool,
    /// ACP 绑定（S9）：新建会话时通常为空，第一次连上 goose 后由 `agentSession:bindAcp` 写。
    #[serde(default)]
    pub acpSessionID: Option<String>,
    #[serde(default)]
    pub acpCwd: Option<String>,
    #[serde(default)]
    pub lastSeq: i64,
    /// 事件流 epoch（与 lastSeq 成对）；老前端不传也安全。
    #[serde(default)]
    pub lastEpoch: Option<String>,
    /// 不传就用 `local`（见 `write_one`），老前端不传也安全。
    #[serde(default)]
    pub routeTier: Option<String>,
    /// 会话来源：只认 `subagent`，其余（不传 / 空 / 未知值）一律落 `main`
    /// —— 来源写错会让一个用户会话从列表里消失，宁可偏保守。
    #[serde(default)]
    pub origin: Option<String>,
    /// 子会话的父会话 id；普通会话不传。
    #[serde(default)]
    pub parentID: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WriteP {
    One(Write),
    Many(Vec<Write>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub providerID: Option<Option<String>>,
    pub workspaceID: Option<Option<String>>,
    /// 已读 / 未读（唯一一个**不**推进 `updatedAt` 的可改字段，见 `update_one`）
    pub unread: Option<bool>,
    /// ACP 绑定（S9）：`Some(None)` = 显式解绑；缺省 = 不动。
    /// 这四个字段同样**不**推进 `updatedAt`（它们是运行态元数据，不是会话内容）。
    #[serde(default)]
    pub acpSessionID: Option<Option<String>>,
    #[serde(default)]
    pub acpCwd: Option<Option<String>>,
    #[serde(default)]
    pub lastSeq: Option<i64>,
    /// `Some(None)` = 显式清空 epoch；缺省 = 不动。
    #[serde(default)]
    pub lastEpoch: Option<Option<String>>,
    #[serde(default)]
    pub routeTier: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Update {
    pub key: String,
    pub change: Change,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum UpdateP {
    One(Update),
    Many(Vec<Update>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RemoveP {
    One(String),
    Many(Vec<String>),
}
