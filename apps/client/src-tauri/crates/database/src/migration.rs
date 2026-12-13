use crate::migrations::{dict_seed, migrations_0001};
use crate::storage::Connection;
use sea_orm::sea_query::IntoIden;
use sea_orm::{ConnectionTrait, DatabaseBackend, DbErr, Statement};
use sea_orm_migration::MigratorTrait;
use tracing::{error, info};

pub struct AppMigrator;

impl MigratorTrait for AppMigrator {
    fn migration_table_name() -> sea_orm::DynIden {
        sea_orm::sea_query::Alias::new("migrations").into_iden()
    }

    fn migrations() -> Vec<Box<dyn sea_orm_migration::MigrationTrait>> {
        vec![Box::new(migrations_0001::Migration)]
    }
}

pub async fn run(db: &Connection) -> Result<(), DbErr> {
    info!("开始执行数据库迁移...");
    match AppMigrator::up(&**db, None).await {
        Ok(_) => info!("数据库迁移完成"),
        Err(e) => {
            error!("数据库迁移失败: {}", e);
            return Err(e);
        }
    }
    // 单文件 0001 已打标记后追加的表不会再跑；dict seed 全是 IF NOT EXISTS / OR IGNORE，启动兜底补齐。
    // 开发期改列名走 `migrate:fresh`，这里不再改写已有列名。
    ensure_dict(db).await?;
    // `knowledge_base` → `knowledge_space`、`baseID` → `spaceID` 是改名而非新增：
    // 基线不会重跑，这里做一次数据保留式 ALTER，跑过即跳过。
    ensure_knowledge(db).await?;
    // `agent_plan` / `agent_goal` 同样是 0001 之后追加的表：老库已打过 0001 标记，
    // 不加这层兜底就永远查不到这两张表（`no such table`）。
    ensure_agent_plan(db).await?;
    // composer 队列同样是 0001 之后追加的独立新表（零 ALTER、不改在用表）：
    // 老库已打过 0001 标记，不加这层兜底就会 `no such table: agent_composer_queue`。
    ensure_composer_queue(db).await?;
    // 工具审计表（S6）：Agent 每次调本地工具都落一行，老库靠这里补建
    ensure_tool_audit(db).await?;
    // 成本账本（S8）：与 `agent_usage` 同一写入路径落账，老库同样靠这里补建
    ensure_run_cost(db).await?;
    // `automation` 是 0001 基线里的老表：`CREATE TABLE IF NOT EXISTS` 不改既有库结构，
    // 执行配置（工作目录 / 审批档）这两列只能靠启动时 ALTER 补齐。
    ensure_automation(db).await?;
    // `agent_session` 是老表：`unread`（已读 / 未读）是 0001 之后加的列，老库只能靠
    // 启动时 ALTER 补齐 —— 不动 0001 基线，也不新增迁移版本。
    ensure_agent_session(db).await?;
    // 壁纸磁贴写在已发布的 0001 里。老库不会重跑基线，这里按种子标记补一次。
    // 标记留下之后，用户删掉这块磁贴不会在下次启动被插回来。
    ensure_wallpaper_tile(db).await?;
    // 图库的五张表（策展侧表 + 相簿归属 + 关键词 + 智能相簿 + 根目录）：
    // 与基线共用 `gallery_schema::statements()` 这一份 DDL，老库靠 IF NOT EXISTS 补建。
    ensure_gallery(db).await?;
    Ok(())
}

/// 表 / 列改名跟进：老库把 `knowledge_base` 改成 `knowledge_space`，`baseID` 改成 `spaceID`。
///
/// 只在「新名不存在、旧名存在」时 `ALTER`，跑过一次就不会再动；新库由 0001 基线直接建成新名。
async fn ensure_knowledge(db: &Connection) -> Result<(), DbErr> {
    for (from, to) in crate::migrations::knowledge_schema::table_renames() {
        if table_exists(db, to).await? || !table_exists(db, from).await? {
            continue;
        }
        db.execute_unprepared(&format!("ALTER TABLE {from} RENAME TO {to}"))
            .await?;
        info!("数据库表改名: {} → {}", from, to);
    }
    for (table, from, to) in crate::migrations::knowledge_schema::column_renames() {
        if !table_exists(db, table).await? || column_exists(db, table, to).await? {
            continue;
        }
        if !column_exists(db, table, from).await? {
            continue;
        }
        db.execute_unprepared(&format!(
            "ALTER TABLE {table} RENAME COLUMN \"{from}\" TO \"{to}\""
        ))
        .await?;
        info!("数据库列改名: {}.{} → {}", table, from, to);
    }
    for (old_index, table, new_index, columns) in
        crate::migrations::knowledge_schema::index_renames()
    {
        if !index_exists(db, old_index).await? || index_exists(db, new_index).await? {
            continue;
        }
        db.execute_unprepared(&format!("DROP INDEX IF EXISTS {old_index}"))
            .await?;
        db.execute_unprepared(&format!(
            "CREATE INDEX IF NOT EXISTS {new_index} ON {table} ({columns})"
        ))
        .await?;
    }
    Ok(())
}

/// 表是否存在（`sqlite_master`）。
async fn table_exists(db: &Connection, table: &str) -> Result<bool, DbErr> {
    let found = db
        .query_one(Statement::from_string(
            DatabaseBackend::Sqlite,
            format!("SELECT count(*) AS v FROM sqlite_master WHERE type = 'table' AND name = '{table}'"),
        ))
        .await?;
    Ok(found
        .and_then(|row| row.try_get::<i64>("", "v").ok())
        .unwrap_or(0)
        > 0)
}

/// 索引是否存在（`sqlite_master`）。
async fn index_exists(db: &Connection, index: &str) -> Result<bool, DbErr> {
    let found = db
        .query_one(Statement::from_string(
            DatabaseBackend::Sqlite,
            format!("SELECT count(*) AS v FROM sqlite_master WHERE type = 'index' AND name = '{index}'"),
        ))
        .await?;
    Ok(found
        .and_then(|row| row.try_get::<i64>("", "v").ok())
        .unwrap_or(0)
        > 0)
}

/// 列是否存在（`pragma_table_info`）。
async fn column_exists(db: &Connection, table: &str, column: &str) -> Result<bool, DbErr> {
    let found = db
        .query_one(Statement::from_string(
            DatabaseBackend::Sqlite,
            format!("SELECT count(*) AS v FROM pragma_table_info('{table}') WHERE name = '{column}'"),
        ))
        .await?;
    Ok(found
        .and_then(|row| row.try_get::<i64>("", "v").ok())
        .unwrap_or(0)
        > 0)
}

/// 补建图库表（已存在则跳过；语句全部幂等），并给老库补上后加的列。
async fn ensure_gallery(db: &Connection) -> Result<(), DbErr> {
    for statement in crate::migrations::gallery_schema::statements() {
        db.execute_unprepared(statement).await?;
    }
    for (column, alter) in crate::migrations::gallery_schema::column_patches() {
        let found = db
            .query_one(Statement::from_string(
                DatabaseBackend::Sqlite,
                format!(
                    "SELECT count(*) AS v FROM pragma_table_info('galleryAsset') WHERE name = '{column}'"
                ),
            ))
            .await?;
        let count = found
            .and_then(|row| row.try_get::<i64>("", "v").ok())
            .unwrap_or(0);
        if count == 0 {
            db.execute_unprepared(alter).await?;
        }
    }
    Ok(())
}

async fn ensure_wallpaper_tile(db: &Connection) -> Result<(), DbErr> {
    db.execute_unprepared(
        "CREATE TABLE IF NOT EXISTS seedMark (id TEXT PRIMARY KEY NOT NULL)",
    )
    .await?;
    let marked = db
        .execute_unprepared(
            "INSERT OR IGNORE INTO seedMark (id) VALUES ('builtin-wallpaper')",
        )
        .await?;
    if marked.rows_affected() == 0 {
        return Ok(());
    }
    db.execute_unprepared(&crate::migrations::builtin_seed::wallpaper_statement())
        .await?;
    Ok(())
}

/// 补建计划 / 目标档案表（已存在则跳过；语句全部幂等），并补齐老库缺列。
async fn ensure_agent_plan(db: &Connection) -> Result<(), DbErr> {
    for statement in crate::migrations::agent_plan_schema::statements() {
        db.execute(Statement::from_string(DatabaseBackend::Sqlite, statement))
            .await?;
    }
    // 表名 + 补列清单：`CREATE TABLE IF NOT EXISTS` 不改既有表结构，老库只能靠 ALTER 补。
    // 两张表共用同一段 pragma 判定逻辑 —— 以后再有新列只加定义，不动循环。
    let tables = [
        (
            "agent_goal",
            crate::migrations::agent_plan_schema::goal_column_patches(),
        ),
        (
            "agent_plan",
            crate::migrations::agent_plan_schema::plan_column_patches(),
        ),
    ];
    for (table, patches) in tables {
        for (column, alter) in patches {
            let found = db
                .query_one(Statement::from_string(
                    DatabaseBackend::Sqlite,
                    format!(
                        "SELECT count(*) AS v FROM pragma_table_info('{table}') WHERE name = '{column}'"
                    ),
                ))
                .await?;
            let count = found
                .and_then(|row| row.try_get::<i64>("", "v").ok())
                .unwrap_or(0);
            if count == 0 {
                db.execute(Statement::from_string(
                    DatabaseBackend::Sqlite,
                    alter.to_string(),
                ))
                .await?;
            }
        }
    }
    Ok(())
}

/// 给老库的 `automation` 补执行配置列（`workspaceID` / `approval`）。
///
/// 判定方式与 `ensure_agent_plan()` 一致：先 `pragma_table_info` 查列，缺了才 `ALTER`
/// —— SQLite 的 `ADD COLUMN` 不幂等，每次启动都会重复执行。
async fn ensure_automation(db: &Connection) -> Result<(), DbErr> {
    let patches = crate::migrations::automation_schema::column_patches();
    for (table, column, alter) in patches {
        let found = db
            .query_one(Statement::from_string(
                DatabaseBackend::Sqlite,
                format!(
                    "SELECT count(*) AS v FROM pragma_table_info('{table}') WHERE name = '{column}'"
                ),
            ))
            .await?;
        let count = found
            .and_then(|row| row.try_get::<i64>("", "v").ok())
            .unwrap_or(0);
        if count == 0 {
            db.execute(Statement::from_string(
                DatabaseBackend::Sqlite,
                alter.to_string(),
            ))
            .await?;
        }
    }
    Ok(())
}

/// 给老库的 `agent_session` 补「已读 / 未读」列。
///
/// 判定方式与 `ensure_automation()` 一致：先 `pragma_table_info` 查列，缺了才 `ALTER`
/// —— SQLite 的 `ADD COLUMN` 不幂等，每次启动都会重复执行。
async fn ensure_agent_session(db: &Connection) -> Result<(), DbErr> {
    let patches = crate::migrations::agent_session_schema::column_patches();
    for (table, column, alter) in patches {
        let found = db
            .query_one(Statement::from_string(
                DatabaseBackend::Sqlite,
                format!(
                    "SELECT count(*) AS v FROM pragma_table_info('{table}') WHERE name = '{column}'"
                ),
            ))
            .await?;
        let count = found
            .and_then(|row| row.try_get::<i64>("", "v").ok())
            .unwrap_or(0);
        if count == 0 {
            db.execute(Statement::from_string(
                DatabaseBackend::Sqlite,
                alter.to_string(),
            ))
            .await?;
        }
    }
    Ok(())
}

/// 补建 composer 队列表（已存在则跳过；语句全部幂等）。
async fn ensure_composer_queue(db: &Connection) -> Result<(), DbErr> {
    for statement in crate::migrations::composer_queue_schema::statements() {
        db.execute(Statement::from_string(DatabaseBackend::Sqlite, statement))
            .await?;
    }
    Ok(())
}

/// 工具审计表（S6）：同样是「0001 之后追加的独立新表」，老库只能靠启动兜底建。
async fn ensure_tool_audit(db: &Connection) -> Result<(), DbErr> {
    for statement in crate::migrations::tool_audit_schema::statements() {
        db.execute(Statement::from_string(DatabaseBackend::Sqlite, statement))
            .await?;
    }
    Ok(())
}

/// 成本账本表（S8）：0001 之后追加的独立新表；老库已打过 0001 标记，只能靠启动兜底建。
async fn ensure_run_cost(db: &Connection) -> Result<(), DbErr> {
    for statement in crate::migrations::run_cost_schema::statements() {
        db.execute(Statement::from_string(DatabaseBackend::Sqlite, statement))
            .await?;
    }
    Ok(())
}

/// 补建状态字典表并写入缺省条目（已存在则跳过）。
async fn ensure_dict(db: &Connection) -> Result<(), DbErr> {
    for statement in dict_seed::statements() {
        db.execute(Statement::from_string(DatabaseBackend::Sqlite, statement))
            .await?;
    }
    Ok(())
}

pub async fn rollback(db: &Connection, steps: u32) -> Result<(), DbErr> {
    AppMigrator::down(&**db, Some(steps)).await
}

pub async fn check(db: &Connection) -> Result<(), DbErr> {
    let status = AppMigrator::get_migration_with_status(&**db).await?;
    info!("迁移状态条目数量: {}", status.len());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entity::{
        AgentComposerQueueEntity, AgentGoalEntity, AgentMessageEntity, AgentPlanEntity,
        AgentRunCostEntity, AgentToolAuditEntity,
        AgentProviderEntity, AgentSessionEntity, AgentUsageEntity, AgentWorkspaceEntity,
        AgentWorkspaceFolderEntity, AlbumEntity, AssetEntity, AutomationEntity,
        AutomationRunEntity, BookmarkEntity, CalendarEntity, CountdownEntity, DictItemEntity,
        DictTenantItemEntity, DictTypeEntity, DictTypeItemEntity, DirectiveDraftEntity,
        GalleryAlbumAssetEntity, GalleryAssetEntity, GalleryKeywordEntity, GalleryRootEntity,
        GallerySmartAlbumEntity, KnowledgeSpaceEntity, KnowledgeDocEntity, KnowledgeIndexStateEntity,
        MagneticTileEntity, MirrorEntity, OverlayEntity, ReminderEntity, SignboardAutomationEntity,
        SignboardCheckEntity, SignboardColumnEntity, SignboardEntity, SignboardEntryAssetEntity,
        SignboardEntryEntity, SignboardTagEntity, SignboardTaggedEntity,
    };
    use sea_orm::{
        ConnectionTrait, Database, DatabaseBackend, EntityTrait, IdenStatic, Iterable, Statement,
        entity::prelude::*,
    };

    async fn fresh() -> Connection {
        let db = Database::connect("sqlite::memory:")
            .await
            .expect("connect in-memory sqlite");
        let connection = std::sync::Arc::new(db);
        run(&connection).await.expect("migration should succeed");
        connection
    }

    async fn scalar_i64(db: &Connection, sql: &str) -> i64 {
        let row = db
            .query_one(Statement::from_string(DatabaseBackend::Sqlite, sql))
            .await
            .expect("query should succeed")
            .expect("row should exist");
        row.try_get::<i64>("", "v")
            .or_else(|_| row.try_get::<i64>("", "V"))
            .expect("column v should exist")
    }

    async fn scalar_string(db: &Connection, sql: &str) -> String {
        let row = db
            .query_one(Statement::from_string(DatabaseBackend::Sqlite, sql))
            .await
            .expect("query should succeed")
            .expect("row should exist");
        row.try_get::<String>("", "v")
            .or_else(|_| row.try_get::<String>("", "V"))
            .expect("column v should exist")
    }

    #[tokio::test]
    async fn migration_runs_on_empty_sqlite() {
        let connection = fresh().await;
        check(&connection)
            .await
            .expect("migration status should be readable");
    }

    /// 仍是单基线：新增表追加进 0001，并由 `ensure_agent_plan()` 给老库兜底。
    #[tokio::test]
    async fn migrations_include_only_0001() {
        assert_eq!(AppMigrator::migrations().len(), 1);
        assert_eq!(AppMigrator::migrations()[0].name(), "0001");
    }

    /// 计划 / 目标档案表：新库由基线建，老库由 `ensure_agent_plan()` 兜底。
    #[tokio::test]
    async fn agent_plan_and_goal_tables_exist() {
        let db = fresh().await;
        for table in ["agent_plan", "agent_goal"] {
            let count = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM sqlite_master WHERE type='table' AND name='{table}'"
                ),
            )
            .await;
            assert_eq!(count, 1, "{table} 应该存在");
        }
        let unique = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM sqlite_master WHERE type='index' AND name IN ('idx_agent_plan_sessionID', 'idx_agent_goal_sessionID')",
        )
        .await;
        assert_eq!(unique, 2, "一个会话只允许一份计划 / 一个目标");
    }

    /// 工具审计表（S6）：新库由基线建，老库由 `ensure_tool_audit()` 兜底
    #[tokio::test]
    async fn agent_tool_audit_table_exists() {
        let db = fresh().await;
        for (kind, name) in [
            ("table", "agent_tool_audit"),
            ("index", "idx_agent_tool_audit_createdAt"),
        ] {
            let count = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM sqlite_master WHERE type='{kind}' AND name='{name}'"
                ),
            )
            .await;
            assert_eq!(count, 1, "{name} 应该存在");
        }
    }

    /// 成本账本表（S8）：新库由基线建，老库由 `ensure_run_cost()` 兜底
    #[tokio::test]
    async fn agent_run_cost_table_exists() {
        let db = fresh().await;
        for (kind, name) in [
            ("table", "agent_run_cost"),
            ("index", "idx_agent_run_cost_createdAt"),
            ("index", "idx_agent_run_cost_dayKey"),
        ] {
            let count = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM sqlite_master WHERE type='{kind}' AND name='{name}'"
                ),
            )
            .await;
            assert_eq!(count, 1, "{name} 应该存在");
        }
        // 未知模型要能落 NULL：priceMicros / currency 不许 NOT NULL
        let not_null = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('agent_run_cost') WHERE name IN ('priceMicros','currency') AND \"notnull\" = 1",
        )
        .await;
        assert_eq!(not_null, 0, "priceMicros / currency 必须可空（未计价）");
    }

    /// composer 队列：独立新表（零 ALTER），新库由基线建，老库由 `ensure_composer_queue()` 兜底。
    #[tokio::test]
    async fn composer_queue_table_exists() {
        let db = fresh().await;
        let tables = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM sqlite_master WHERE type='table' AND name='agent_composer_queue'",
        )
        .await;
        assert_eq!(tables, 1, "agent_composer_queue 应该存在");
        let columns = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('agent_composer_queue')",
        )
        .await;
        assert_eq!(columns, 8, "队列表必须是 8 列");
        let index = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM sqlite_master WHERE type='index' AND name='idx_agent_composer_queue_sessionID'",
        )
        .await;
        assert_eq!(index, 1, "按会话取队列必须有索引");
    }

    #[tokio::test]
    async fn knowledge_tile_is_seeded() {
        let db = fresh().await;
        let component = scalar_string(
            &db,
            "SELECT component AS v FROM magneticTile WHERE id = '63e46df5-44a7-494f-a9ca-b4303186a511'",
        )
        .await;
        assert_eq!(component, "knowledge");
        let title = scalar_string(
            &db,
            "SELECT title AS v FROM magneticTile WHERE id = '63e46df5-44a7-494f-a9ca-b4303186a511'",
        )
        .await;
        assert_eq!(title, "知识库");
        let background = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = '63e46df5-44a7-494f-a9ca-b4303186a511'",
        )
        .await;
        assert_eq!(background, r##"{"color":"#047857"}"##);
        let knowledge_size = scalar_i64(
            &db,
            "SELECT size AS v FROM magneticTile WHERE id = '63e46df5-44a7-494f-a9ca-b4303186a511'",
        )
        .await;
        assert_eq!(knowledge_size, 1);
        let knowledge_shape = scalar_string(
            &db,
            "SELECT shape AS v FROM magneticTile WHERE id = '63e46df5-44a7-494f-a9ca-b4303186a511'",
        )
        .await;
        assert_eq!(knowledge_shape, "rectangle");
        let knowledge_direction = scalar_string(
            &db,
            "SELECT direction AS v FROM magneticTile WHERE id = '63e46df5-44a7-494f-a9ca-b4303186a511'",
        )
        .await;
        assert_eq!(knowledge_direction, "horizontal");
        let knowledge_index = scalar_i64(
            &db,
            "SELECT \"index\" AS v FROM magneticTile WHERE id = '63e46df5-44a7-494f-a9ca-b4303186a511'",
        )
        .await;
        assert_eq!(knowledge_index, 7);

        let agent_title = scalar_string(
            &db,
            "SELECT title AS v FROM magneticTile WHERE id = 'f3ed970a-b07c-44bc-b54d-4bdfb454f207'",
        )
        .await;
        assert_eq!(agent_title, "Agent");
        let calendar_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = 'a9908a07-e685-49d9-a517-0caf7ce27e75'",
        )
        .await;
        assert_eq!(calendar_bg, r##"{"color":"#FFFFFF"}"##);
        let calendar_size = scalar_i64(
            &db,
            "SELECT size AS v FROM magneticTile WHERE id = 'a9908a07-e685-49d9-a517-0caf7ce27e75'",
        )
        .await;
        assert_eq!(calendar_size, 2);
        let calendar_index = scalar_i64(
            &db,
            "SELECT \"index\" AS v FROM magneticTile WHERE id = 'a9908a07-e685-49d9-a517-0caf7ce27e75'",
        )
        .await;
        assert_eq!(calendar_index, 0);
        let calendar_shape = scalar_string(
            &db,
            "SELECT shape AS v FROM magneticTile WHERE id = 'a9908a07-e685-49d9-a517-0caf7ce27e75'",
        )
        .await;
        assert_eq!(calendar_shape, "rectangle");
        let countdown_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = '0dac7ddf-c4ee-46cd-88cf-802d0f32ee08'",
        )
        .await;
        assert_eq!(countdown_bg, r##"{"color":"#FFFFFF"}"##);
        let countdown_size = scalar_i64(
            &db,
            "SELECT size AS v FROM magneticTile WHERE id = '0dac7ddf-c4ee-46cd-88cf-802d0f32ee08'",
        )
        .await;
        assert_eq!(countdown_size, 2);
        let clock_size = scalar_i64(
            &db,
            "SELECT size AS v FROM magneticTile WHERE id = 'b0ed3c9e-9bec-409f-9303-e4b51f361d0d'",
        )
        .await;
        assert_eq!(clock_size, 2);
        let bookmark_index = scalar_i64(
            &db,
            "SELECT \"index\" AS v FROM magneticTile WHERE id = 'd50246f5-1a28-4659-b002-a31448c1382d'",
        )
        .await;
        assert_eq!(bookmark_index, 3);
        let capture_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = 'f4e10078-03d0-45b8-86f9-4f7cab94abf9'",
        )
        .await;
        assert_eq!(capture_bg, r##"{"color":"#44403C"}"##);
        let developer_count = scalar_i64(
            &db,
            "SELECT COUNT(*) AS v FROM magneticTile WHERE component = 'developer'",
        )
        .await;
        assert_eq!(developer_count, 0);
    }

    #[tokio::test]
    async fn navigation_seed_has_brand_mark() {
        let db = fresh().await;
        let background = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = '6f7714eb-bfa1-4b15-b56f-d095ff9100a3'",
        )
        .await;
        assert_eq!(background, r##"{"color":"#2932E1"}"##);
        let mark = scalar_string(
            &db,
            "SELECT mark AS v FROM magneticTile WHERE id = '6f7714eb-bfa1-4b15-b56f-d095ff9100a3'",
        )
        .await;
        assert_eq!(mark, "https://cdn.simpleicons.org/baidu/ffffff");
        let text = scalar_string(
            &db,
            "SELECT textColor AS v FROM magneticTile WHERE id = '6f7714eb-bfa1-4b15-b56f-d095ff9100a3'",
        )
        .await;
        assert_eq!(text, "FFFFFF");

        let sogou_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = '03e9bb30-3691-4a07-8c74-80efd5c853b8'",
        )
        .await;
        assert_eq!(sogou_bg, r##"{"color":"#FF6200"}"##);

        // 知乎：品牌蓝底 + 白标，避免蓝标糊蓝底
        let zhihu_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = '24c0121d-bd8a-487c-89c5-361a9b09bf00'",
        )
        .await;
        assert_eq!(zhihu_bg, r##"{"color":"#0084FF"}"##);
        let zhihu_mark = scalar_string(
            &db,
            "SELECT mark AS v FROM magneticTile WHERE id = '24c0121d-bd8a-487c-89c5-361a9b09bf00'",
        )
        .await;
        assert_eq!(zhihu_mark, "https://cdn.simpleicons.org/zhihu/ffffff");

        // 淘宝：品牌橙底 + 白矢量标
        let taobao_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = '17431d5f-1c90-45e5-bf5e-e9ffa4adea1d'",
        )
        .await;
        assert_eq!(taobao_bg, r##"{"color":"#FF5000"}"##);
        let taobao_mark = scalar_string(
            &db,
            "SELECT mark AS v FROM magneticTile WHERE id = '17431d5f-1c90-45e5-bf5e-e9ffa4adea1d'",
        )
        .await;
        assert_eq!(taobao_mark, "https://cdn.simpleicons.org/taobao/ffffff");

        // 天猫：白底 + Google s2（Clearbit 已下线），归入购物集合
        let tmall_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = '23b6ab4b-a8fd-4ce1-86b7-27026b72b255'",
        )
        .await;
        assert_eq!(tmall_bg, r##"{"color":"#FFFFFF"}"##);
        let tmall_mark = scalar_string(
            &db,
            "SELECT mark AS v FROM magneticTile WHERE id = '23b6ab4b-a8fd-4ce1-86b7-27026b72b255'",
        )
        .await;
        assert_eq!(
            tmall_mark,
            "https://www.google.com/s2/favicons?domain=tmall.com&sz=256"
        );
        let tmall_collection = scalar_string(
            &db,
            "SELECT collectionID AS v FROM magneticTile WHERE id = '23b6ab4b-a8fd-4ce1-86b7-27026b72b255'",
        )
        .await;
        assert_eq!(tmall_collection, "e2ae5afe-d42e-4539-b942-3ab2a0771c82");

        // 思否 / 什么值得买：Google s2；分类集合白底
        let segmentfault_mark = scalar_string(
            &db,
            "SELECT mark AS v FROM magneticTile WHERE id = '66e368ae-5e33-49fb-a36a-431b543c2e42'",
        )
        .await;
        assert_eq!(
            segmentfault_mark,
            "https://www.google.com/s2/favicons?domain=segmentfault.com&sz=256"
        );
        let smzdm_mark = scalar_string(
            &db,
            "SELECT mark AS v FROM magneticTile WHERE id = '3aa9d82c-8d67-4f13-a902-d75ef3633794'",
        )
        .await;
        assert_eq!(
            smzdm_mark,
            "https://www.google.com/s2/favicons?domain=smzdm.com&sz=256"
        );
        let shopping_bg = scalar_string(
            &db,
            "SELECT background AS v FROM magneticTile WHERE id = 'e2ae5afe-d42e-4539-b942-3ab2a0771c82'",
        )
        .await;
        assert_eq!(shopping_bg, r##"{"color":"#FFFFFF"}"##);
        let search_title = scalar_string(
            &db,
            "SELECT title AS v FROM magneticTile WHERE id = '9ba4c4a7-ccd7-4965-b447-5d74a9f96b56'",
        )
        .await;
        assert_eq!(search_title, "搜索");
    }

    #[tokio::test]
    async fn signboard_and_album_tables_exist() {
        let db = fresh().await;
        for table in ["album", "bookmark", "signboard_entry_asset"] {
            let count = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM sqlite_master WHERE type='table' AND name='{table}'"
                ),
            )
            .await;
            assert_eq!(count, 1, "{table} 应该存在");
        }
        let progress = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('signboard_entry') WHERE name = 'progress'",
        )
        .await;
        assert_eq!(progress, 1);
        let role = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('signboard_column') WHERE name = 'role'",
        )
        .await;
        assert_eq!(role, 1);
    }

    #[tokio::test]
    async fn knowledge_tables_and_fts_work() {
        let db = fresh().await;
        for table in [
            "knowledge_space",
            "knowledge_doc",
            "knowledge_index_state",
            "automation",
            "automation_run",
            "directive_draft",
        ] {
            let count = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM sqlite_master WHERE type='table' AND name='{table}'"
                ),
            )
            .await;
            assert_eq!(count, 1, "{table} 应该存在");
        }

        // 团队（tenant）场景与自动化身份/失败态所需的列：缺了会在 Phase 5/7 再改一次迁移
        for (table, column) in [
            ("knowledge_space", "scope"),
            ("knowledge_space", "tenantID"),
            ("knowledge_doc", "revision"),
            ("knowledge_doc", "error"),
            ("automation", "runAsKind"),
            ("automation", "runAsUserID"),
            ("automation", "tenantID"),
            // 执行配置：在哪个目录跑、能不能不问就动手（老库靠 ensure_automation 补）
            ("automation", "workspaceID"),
            ("automation", "approval"),
            ("automation", "providerID"),
            ("automation", "modelID"),
            ("automation", "mode"),
            ("automation", "goalBudget"),
            ("automation", "planThenGoal"),
            ("automation", "planFilePath"),
            ("automation", "remoteID"),
            ("automation", "lastStatus"),
            ("automation", "lastError"),
            ("automation_run", "triggerKind"),
            ("automation_run", "runAsKind"),
            ("automation_run", "runAsUserID"),
            ("automation_run", "sessionID"),
            ("automation_run", "phase"),
        ] {
            let found = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM pragma_table_info('{table}') WHERE name = '{column}'"
                ),
            )
            .await;
            assert_eq!(found, 1, "{table}.{column} 应该存在");
        }

        for statement in [
            "INSERT INTO knowledge_space (id,name,slug,\"rootPath\",\"createdAt\",\"updatedAt\") VALUES ('b1','默认','default','/tmp/kb',1,1)",
            "INSERT INTO knowledge_doc (id,\"spaceID\",title,\"relPath\",hash,content,\"createdAt\",\"updatedAt\") VALUES ('d1','b1','知识库设计','a.md','h1','这是知识库正文内容',1,1)",
        ] {
            db.execute(Statement::from_string(
                DatabaseBackend::Sqlite,
                statement.to_string(),
            ))
            .await
            .expect("insert should succeed");
        }

        let hits = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM knowledge_doc_fts WHERE knowledge_doc_fts MATCH '知识库'",
        )
        .await;
        assert_eq!(hits, 1);

        db.execute(Statement::from_string(
            DatabaseBackend::Sqlite,
            "DELETE FROM knowledge_doc WHERE id = 'd1'".to_string(),
        ))
        .await
        .expect("delete should succeed");
        let after = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM knowledge_doc_fts WHERE knowledge_doc_fts MATCH '知识库'",
        )
        .await;
        assert_eq!(after, 0);
    }

    /// 老库改名：`knowledge_base` / `baseID` 由启动兜底就地改成 `knowledge_space` / `spaceID`，
    /// 已有行必须保留；再跑一次不报错（幂等）。
    #[tokio::test]
    async fn knowledge_rename_patch_keeps_rows() {
        let db = Database::connect("sqlite::memory:")
            .await
            .expect("connect in-memory sqlite");
        let db: Connection = std::sync::Arc::new(db);
        for statement in [
            "CREATE TABLE knowledge_base (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, slug TEXT NOT NULL, \"rootPath\" TEXT NOT NULL)",
            "CREATE TABLE knowledge_doc (id TEXT PRIMARY KEY NOT NULL, \"baseID\" TEXT NOT NULL, title TEXT NOT NULL)",
            "CREATE TABLE knowledge_index_state (id TEXT PRIMARY KEY NOT NULL, \"baseID\" TEXT NOT NULL)",
            "CREATE TABLE automation (id TEXT PRIMARY KEY NOT NULL, \"knowledgeBaseID\" TEXT)",
            "INSERT INTO knowledge_base (id,name,slug,\"rootPath\") VALUES ('b1','默认','default','/tmp/kb')",
            "INSERT INTO knowledge_doc (id,\"baseID\",title) VALUES ('d1','b1','设计')",
        ] {
            db.execute_unprepared(statement)
                .await
                .expect("prepare old schema");
        }

        ensure_knowledge(&db).await.expect("rename should succeed");

        let old_table = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM sqlite_master WHERE type='table' AND name='knowledge_base'",
        )
        .await;
        assert_eq!(old_table, 0, "旧表应已改名");
        let space_column = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('knowledge_doc') WHERE name = 'spaceID'",
        )
        .await;
        assert_eq!(space_column, 1, "knowledge_doc 应改出 spaceID");
        let rows = scalar_i64(&db, "SELECT count(*) AS v FROM knowledge_doc")
            .await;
        assert_eq!(rows, 1, "改名不该丢行");
        let automation_column = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('automation') WHERE name = 'knowledgeSpaceID'",
        )
        .await;
        assert_eq!(automation_column, 1, "automation 应改出 knowledgeSpaceID");

        ensure_knowledge(&db)
            .await
            .expect("rename should be idempotent");
    }

    /// 老库补列：`CREATE TABLE IF NOT EXISTS` 不改既有表结构，只能走 pragma + ALTER。
    #[tokio::test]
    async fn automation_columns_are_patched_on_old_db() {
        let db = fresh().await;
        // 模拟「0001 基线之后新增两列之前」的老库：把列删掉再让启动兜底补回来
        for statement in [
            "ALTER TABLE automation DROP COLUMN \"workspaceID\"",
            "ALTER TABLE automation DROP COLUMN approval",
        ] {
            db.execute(Statement::from_string(
                DatabaseBackend::Sqlite,
                statement.to_string(),
            ))
            .await
            .expect("drop column should succeed");
        }
        for column in ["workspaceID", "approval"] {
            let found = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM pragma_table_info('automation') WHERE name = '{column}'"
                ),
            )
            .await;
            assert_eq!(found, 0, "先确认列真的被删掉了：{column}");
        }

        ensure_automation(&db).await.expect("补列应成功");

        for column in ["workspaceID", "approval"] {
            let found = scalar_i64(
                &db,
                &format!(
                    "SELECT count(*) AS v FROM pragma_table_info('automation') WHERE name = '{column}'"
                ),
            )
            .await;
            assert_eq!(found, 1, "ensure_automation 应补回 {column}");
        }
        // 幂等：每次启动都会跑，重复执行不能报错
        ensure_automation(&db).await.expect("重复执行应幂等");
        // 老任务升级后默认只读：不能因为补列把写权限放开
        let default = scalar_string(
            &db,
            "SELECT dflt_value AS v FROM pragma_table_info('automation') WHERE name = 'approval'",
        )
        .await;
        assert!(
            default.contains("readonly"),
            "approval 的默认值必须是 readonly，实际是 {default}"
        );
    }

    /// 老库补列：`agent_session.unread`（已读 / 未读）同样的处境 —— 0001 基线不重跑，
    /// 只能在启动兜底里按 pragma 判缺再 ALTER；既有会话一律回填成已读。
    #[tokio::test]
    async fn agent_session_unread_is_patched_on_old_db() {
        let db = fresh().await;
        db.execute(Statement::from_string(
            DatabaseBackend::Sqlite,
            "ALTER TABLE agent_session DROP COLUMN unread".to_string(),
        ))
        .await
        .expect("drop column should succeed");
        let found = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('agent_session') WHERE name = 'unread'",
        )
        .await;
        assert_eq!(found, 0, "先确认列真的被删掉了");

        ensure_agent_session(&db).await.expect("补列应成功");

        let found = scalar_i64(
            &db,
            "SELECT count(*) AS v FROM pragma_table_info('agent_session') WHERE name = 'unread'",
        )
        .await;
        assert_eq!(found, 1, "ensure_agent_session 应补回 unread");
        // 幂等：每次启动都会跑，重复执行不能报错
        ensure_agent_session(&db).await.expect("重复执行应幂等");
        // 老会话升级后必须落在「已读」：默认值只能是 0
        let default = scalar_string(
            &db,
            "SELECT dflt_value AS v FROM pragma_table_info('agent_session') WHERE name = 'unread'",
        )
        .await;
        assert_eq!(default, "0", "unread 的默认值必须是 0（已读）");
    }

    /// 老库补列：`origin` / `parentID`。既有会话一律回填 `main`
    /// —— 补列不能让历史会话突然从左栏消失，也不能把子会话的来源猜错。
    #[tokio::test]
    async fn agent_session_origin_is_patched_on_old_db() {
        let db = fresh().await;
        for column in ["origin", "parentID"] {
            db.execute(Statement::from_string(
                DatabaseBackend::Sqlite,
                format!("ALTER TABLE agent_session DROP COLUMN \"{column}\""),
            ))
            .await
            .expect("drop column should succeed");
        }
        db.execute(Statement::from_string(
            DatabaseBackend::Sqlite,
            "INSERT INTO agent_session (id, title, pinned, createdAt, updatedAt) \
             VALUES ('legacy', 't', 0, 1, 1)"
                .to_string(),
        ))
        .await
        .expect("seed legacy session");

        ensure_agent_session(&db).await.expect("补列应成功");

        let origin = scalar_string(
            &db,
            "SELECT origin AS v FROM agent_session WHERE id = 'legacy'",
        )
        .await;
        assert_eq!(
            origin, "main",
            "老会话必须回填 main（回填成 subagent 会让它从列表里消失）"
        );
        let parent = scalar_string(
            &db,
            "SELECT COALESCE(\"parentID\", '') AS v FROM agent_session WHERE id = 'legacy'",
        )
        .await;
        assert_eq!(parent, "", "老会话没有父会话");
        // 幂等：每次启动都会跑，重复执行不能报错
        ensure_agent_session(&db).await.expect("重复执行应幂等");
    }

    /// DDL 里某张表的列名（`pragma_table_info`，按定义顺序）。
    async fn ddl_columns(db: &Connection, table: &str) -> Vec<String> {
        let rows = db
            .query_all(Statement::from_string(
                DatabaseBackend::Sqlite,
                format!("SELECT name AS v FROM pragma_table_info('{table}')"),
            ))
            .await
            .expect("pragma_table_info should succeed");
        rows.iter()
            .map(|row| row.try_get::<String>("", "v").expect("column name"))
            .collect()
    }

    /// 列名：camelCase，且标识列以 `ID` 结尾（主键单词 `id` 除外）。
    fn assert_column_style(table: &str, column: &str) {
        let camel = column
            .chars()
            .next()
            .is_some_and(|ch| ch.is_ascii_lowercase())
            && column.chars().all(|ch| ch.is_ascii_alphanumeric())
            && !column.contains('_');
        assert!(
            camel && !column.ends_with("Id"),
            "{table}.{column} 必须是 camelCase，标识列写成 xxxID"
        );
    }

    /// entity 声明的列名（`Column` 枚举 + `#[sea_orm(column_name = ...)]`）。
    fn entity_columns<E>() -> Vec<String>
    where
        E: EntityTrait,
        E::Column: Iterable + ColumnTrait + IdenStatic,
    {
        E::Column::iter()
            .map(|column| column.as_str().to_string())
            .collect()
    }

    /// 运行期唯一真相是 entity：DDL 只允许与之对齐，多一列/少一列都算漂移。
    ///
    /// 新增表时把 entity 与表名追加到下面的清单即可（未建 entity 的表不在此列）。
    #[tokio::test]
    async fn entity_columns_match_ddl() {
        let db = fresh().await;
        let entities: Vec<(&str, Vec<String>)> = vec![
            ("album", entity_columns::<AlbumEntity>()),
            ("asset", entity_columns::<AssetEntity>()),
            ("automation", entity_columns::<AutomationEntity>()),
            ("automation_run", entity_columns::<AutomationRunEntity>()),
            ("bookmark", entity_columns::<BookmarkEntity>()),
            ("calendar", entity_columns::<CalendarEntity>()),
            ("countdown", entity_columns::<CountdownEntity>()),
            ("dict_item", entity_columns::<DictItemEntity>()),
            ("dict_type", entity_columns::<DictTypeEntity>()),
            ("dict_type_item", entity_columns::<DictTypeItemEntity>()),
            ("dict_tenant_item", entity_columns::<DictTenantItemEntity>()),
            ("directive_draft", entity_columns::<DirectiveDraftEntity>()),
            (
                "galleryAsset",
                entity_columns::<GalleryAssetEntity>(),
            ),
            (
                "galleryAlbumAsset",
                entity_columns::<GalleryAlbumAssetEntity>(),
            ),
            ("galleryKeyword", entity_columns::<GalleryKeywordEntity>()),
            (
                "gallerySmartAlbum",
                entity_columns::<GallerySmartAlbumEntity>(),
            ),
            ("galleryRoot", entity_columns::<GalleryRootEntity>()),
            ("knowledge_space", entity_columns::<KnowledgeSpaceEntity>()),
            ("knowledge_doc", entity_columns::<KnowledgeDocEntity>()),
            (
                "knowledge_index_state",
                entity_columns::<KnowledgeIndexStateEntity>(),
            ),
            ("magneticTile", entity_columns::<MagneticTileEntity>()),
            ("mirror", entity_columns::<MirrorEntity>()),
            ("overlay", entity_columns::<OverlayEntity>()),
            ("reminder", entity_columns::<ReminderEntity>()),
            ("signboard", entity_columns::<SignboardEntity>()),
            (
                "signboard_automation",
                entity_columns::<SignboardAutomationEntity>(),
            ),
            ("signboard_check", entity_columns::<SignboardCheckEntity>()),
            (
                "signboard_column",
                entity_columns::<SignboardColumnEntity>(),
            ),
            ("signboard_entry", entity_columns::<SignboardEntryEntity>()),
            (
                "signboard_entry_asset",
                entity_columns::<SignboardEntryAssetEntity>(),
            ),
            ("signboard_tag", entity_columns::<SignboardTagEntity>()),
            (
                "signboard_tagged",
                entity_columns::<SignboardTaggedEntity>(),
            ),
            ("agent_message", entity_columns::<AgentMessageEntity>()),
            ("agent_run_cost", entity_columns::<AgentRunCostEntity>()),
            ("agent_tool_audit", entity_columns::<AgentToolAuditEntity>()),
            (
                "agent_composer_queue",
                entity_columns::<AgentComposerQueueEntity>(),
            ),
            ("agent_goal", entity_columns::<AgentGoalEntity>()),
            ("agent_plan", entity_columns::<AgentPlanEntity>()),
            ("agent_provider", entity_columns::<AgentProviderEntity>()),
            ("agent_session", entity_columns::<AgentSessionEntity>()),
            ("agent_usage", entity_columns::<AgentUsageEntity>()),
            ("agent_workspace", entity_columns::<AgentWorkspaceEntity>()),
            (
                "agent_workspace_folder",
                entity_columns::<AgentWorkspaceFolderEntity>(),
            ),
        ];

        let mut problems = Vec::new();
        for (table, expected) in entities {
            let actual = ddl_columns(&db, table).await;
            for column in &expected {
                assert_column_style(table, column);
                if !actual.contains(column) {
                    problems.push(format!("{table}.{column}：entity 有，DDL 缺"));
                }
            }
            for column in &actual {
                if !expected.contains(column) {
                    problems.push(format!("{table}.{column}：DDL 有，entity 缺"));
                }
            }
        }
        assert!(
            problems.is_empty(),
            "entity 与 DDL 列不一致：\n{}",
            problems.join("\n")
        );
    }
}
