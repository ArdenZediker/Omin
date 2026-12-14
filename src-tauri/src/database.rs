use rusqlite::{params, Connection};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

#[path = "storage_maintenance.rs"]
pub(crate) mod maintenance;

/// SQLite itself produces the consistent standalone image, including committed WAL
/// pages. The caller holds maintenance across this snapshot AND associated files.
pub(crate) fn snapshot_database(
    source: &std::path::Path,
    target: &std::path::Path,
) -> Result<(), String> {
    if target.exists() {
        return Err("快照目标已存在".into());
    }
    let connection =
        Connection::open_with_flags(source, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|err| format!("无法打开源数据库：{err}"))?;
    connection
        .busy_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    connection
        .execute("VACUUM INTO ?1", [target.to_string_lossy().as_ref()])
        .map_err(|err| format!("SQLite 快照失败：{err}"))?;
    std::fs::OpenOptions::new()
        .write(true)
        .open(target)
        .and_then(|file| file.sync_all())
        .map_err(|e| format!("同步 SQLite 快照失败：{e}"))
}

use crate::knowledge_schema::{
    ensure_knowledge_defaults, ensure_knowledge_schema, table_has_column,
};
use crate::storage::{
    has_structured_chat_storage, read_kv, read_structured_app_value, save_structured_chat_storage,
    write_structured_app_value, SessionWorkspaceRecovery, AGENT_HOST_SESSION_MAP_KEY,
    KNOWLEDGE_MULTIMODAL_CONFIG_KEY,
};
use crate::storage_paths;

/// 判断表/视图是否存在（表名来自代码常量，非用户输入，直接拼接安全）。
fn table_exists(connection: &Connection, name: &str) -> bool {
    let sql =
        format!("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = '{name}'");
    connection.query_row(&sql, [], |_| Ok(())).is_ok()
}

/// 把旧版以“助手”命名的表与列迁移到“项目”命名，避免已有数据丢失。
/// 所有语句都做了容错：表/列不存在或已存在时静默跳过。
/// 关键点：改名前先确认「源表存在且目标表不存在」，否则 `assistants RENAME TO projects`
/// 会因 projects 已存在而反复打印 harmless 警告（每次打开连接都跑一次，刷屏）。
pub(crate) fn migrate_legacy_project_data(connection: &Connection) -> Result<(), String> {
    let guarded = |sql: &str| {
        if let Err(err) = connection.execute_batch(sql) {
            let msg = err.to_string();
            let ignorable = msg.contains("no such table")
                || msg.contains("no such column")
                || msg.contains("already exists")
                || msg.contains("duplicate column");
            if !ignorable {
                eprintln!("[omni] project migration warning: {msg}");
            }
        }
    };

    if table_exists(connection, "assistants") && !table_exists(connection, "projects") {
        guarded("ALTER TABLE assistants RENAME TO projects");
    }
    if table_exists(connection, "assistant_presets") && !table_exists(connection, "project_presets")
    {
        guarded("ALTER TABLE assistant_presets RENAME TO project_presets");
    }
    if table_exists(connection, "assistant_memories")
        && !table_exists(connection, "project_memories")
    {
        guarded("ALTER TABLE assistant_memories RENAME TO project_memories");
    }
    guarded("ALTER TABLE project_memories RENAME COLUMN assistant_id TO project_id");
    guarded("ALTER TABLE session_summaries RENAME COLUMN assistant_id TO project_id");
    guarded("ALTER TABLE chat_sessions RENAME COLUMN assistant_id TO project_id");
    if table_exists(connection, "projects")
        && !table_has_column(connection, "projects", "workspace_path").unwrap_or(false)
    {
        guarded("ALTER TABLE projects ADD COLUMN workspace_path TEXT NOT NULL DEFAULT ''");
    }
    if table_exists(connection, "chat_sessions")
        && !table_has_column(connection, "chat_sessions", "workspace_path").unwrap_or(false)
    {
        guarded("ALTER TABLE chat_sessions ADD COLUMN workspace_path TEXT NOT NULL DEFAULT ''");
    }
    if table_exists(connection, "chat_sessions")
        && !table_has_column(connection, "chat_sessions", "expert_binding_json").unwrap_or(false)
    {
        guarded(
            "ALTER TABLE chat_sessions ADD COLUMN expert_binding_json TEXT NOT NULL DEFAULT 'null'",
        );
    }

    Ok(())
}

/// 首次打开连接时执行一次：建表 + 旧数据迁移 + 列补齐。幂等，可安全重复调用，
/// 但用 `Once` 包一层避免 worker 线程每 750ms 重开连接时反复空跑。
fn init_schema_once(connection: &Connection, app: &tauri::AppHandle) -> Result<(), String> {
    migrate_legacy_project_data(connection)?;
    connection
        .execute_batch(
            r#"
        CREATE TABLE IF NOT EXISTS app_kv (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS window_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS provider_configs (
          provider TEXT PRIMARY KEY,
          api_key TEXT NOT NULL,
          base_url TEXT,
          name TEXT,
          protocol TEXT,
          custom_headers_json TEXT,
          custom_models_json TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS model_connection_status (
          model_id TEXT PRIMARY KEY,
          connected INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          source_preset_id TEXT,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          workspace_path TEXT NOT NULL DEFAULT '',
          system_prompt TEXT,
          default_model_id TEXT,
          allowed_tool_ids_json TEXT NOT NULL,
          allowed_skill_ids_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS project_presets (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          avatar_code TEXT,
          system_prompt TEXT,
          default_model_id TEXT,
          allowed_tool_ids_json TEXT NOT NULL,
          allowed_skill_ids_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tool_manifests (
          id TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS skill_manifests (
          id TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS project_memories (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          content TEXT NOT NULL,
          source_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS user_preferences (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS session_summaries (
          session_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          id TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS agent_client_tool_deliveries (
          id TEXT PRIMARY KEY,
          tool TEXT NOT NULL,
          arguments TEXT,
          arguments_sha256 TEXT NOT NULL,
          session_id TEXT NOT NULL,
          turn INTEGER NOT NULL,
          step INTEGER NOT NULL,
          claim_token TEXT,
          model_call_id TEXT,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chat_sessions (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          messages_json TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          favorite INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          usage_json TEXT NOT NULL,
          workspace_path TEXT NOT NULL DEFAULT '',
          expert_binding_json TEXT NOT NULL DEFAULT 'null'
        );

        CREATE TABLE IF NOT EXISTS knowledge_collections (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          retrieval_mode TEXT NOT NULL DEFAULT 'hybrid',
          embedding_profile_id TEXT,
          multimodal_config_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS knowledge_documents (
          id TEXT PRIMARY KEY,
          collection_id TEXT NOT NULL,
          source_name TEXT NOT NULL,
          source_path TEXT,
          stored_file_path TEXT,
          mime_type TEXT,
          file_extension TEXT,
          preview_type TEXT,
          content TEXT,
          content_preview TEXT NOT NULL,
          chunk_count INTEGER NOT NULL,
          tags_json TEXT NOT NULL,
          favorite INTEGER NOT NULL DEFAULT 0,
          access_count INTEGER NOT NULL DEFAULT 0,
          last_accessed_at INTEGER,
          title_hierarchy TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS knowledge_chunks (
          id TEXT PRIMARY KEY,
          document_id TEXT NOT NULL,
          collection_id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          title TEXT,
          content TEXT NOT NULL,
          embedding_json TEXT,
          embedding_model_key TEXT,
          created_at INTEGER NOT NULL,
          UNIQUE(document_id, chunk_index)
        );
        "#,
        )
        .map_err(|err| err.to_string())?;
    run_database_migrations(connection)?;
    ensure_storage_migrations(connection, app)?;
    ensure_knowledge_schema(connection)?;
    ensure_knowledge_defaults(connection)?;
    Ok(())
}

pub(crate) fn open_sqlite_connection(app: &tauri::AppHandle) -> Result<Connection, String> {
    let connection = Connection::open(sqlite_db_path(app)?).map_err(|err| err.to_string())?;
    connection
        .execute_batch(
            r#"
        PRAGMA busy_timeout = 2000;
        PRAGMA journal_mode = WAL;
        "#,
        )
        .map_err(|err| err.to_string())?;

    // 进程内只成功执行一次建表与迁移：worker 线程每 750ms 重开连接，
    // 若每次都重跑会持续刷屏 harmless 警告并做无用功。
    //
    // 这里不能用 `Once`：`call_once` 只要闭包跑完就会永久标记为已完成，
    // 即使建表失败也一样。那样只有第一个调用方能看到错误，
    // 之后所有调用都会拿到「Ok(connection) + 未初始化的库」，
    // 故障被静默吞掉、表现为后续查询各种莫名报错。
    // 改为「只有成功才置位」：失败时不置位，下次调用会重试并继续把错误抛出去。
    static SCHEMA_READY: OnceLock<Mutex<bool>> = OnceLock::new();
    let schema_ready = SCHEMA_READY.get_or_init(|| Mutex::new(false));
    let mut ready = schema_ready
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !*ready {
        init_schema_once(&connection, app)?;
        *ready = true;
    }
    drop(ready);

    Ok(connection)
}

fn sqlite_db_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // 统一走 storage_paths：自定义目录 > 便携模式（exe 同级 data）> 默认 AppData。
    crate::storage_paths::database_path(app)
}

fn run_database_migrations(connection: &Connection) -> Result<(), String> {
    let version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|err| err.to_string())?;

    if version < 1 {
        connection
            .execute_batch("PRAGMA user_version = 1;")
            .map_err(|err| err.to_string())?;
    }

    if version < 2 {
        connection
            .execute_batch("PRAGMA user_version = 2;")
            .map_err(|err| err.to_string())?;
    }

    if version < 3 {
        connection
            .execute_batch("PRAGMA user_version = 3;")
            .map_err(|err| err.to_string())?;
    }

    if version < 4 {
        connection
            .execute_batch("PRAGMA user_version = 4;")
            .map_err(|err| err.to_string())?;
    }

    Ok(())
}

fn migrate_legacy_chat_kv_to_structured(
    connection: &Connection,
    app: &tauri::AppHandle,
) -> Result<(), String> {
    if has_structured_chat_storage(connection)? {
        return Ok(());
    }

    let projects_json = read_kv(connection, "chat_assistants")?;
    let sessions_json = read_kv(connection, "chat_sessions")?;

    if projects_json.is_none() && sessions_json.is_none() {
        return Ok(());
    }

    let recovery = SessionWorkspaceRecovery::with_default_workspace(
        crate::agent_host::session_log_root(app).ok(),
        None,
        Some(
            storage_paths::default_workspace_root(app)?
                .to_string_lossy()
                .into_owned(),
        ),
    );
    save_structured_chat_storage(
        connection,
        projects_json.as_deref().unwrap_or("[]"),
        sessions_json.as_deref().unwrap_or("[]"),
        &crate::storage_paths::chat_sessions_root(app)?,
        &recovery,
    )
}

fn migrate_legacy_app_kv_to_structured(connection: &Connection) -> Result<(), String> {
    let known_keys = [
        "omni_theme_mode",
        "omni_basic_settings",
        "omni_main_view",
        "omni_compact_position",
        "omni_main_position",
        "omni_provider_configs",
        "omni_current_model",
        "omni_model_connection_status",
        "omni_compact_appearance",
        "omni_character_scale",
        "omni_character_model",
        "omni_installed_plugins",
        AGENT_HOST_SESSION_MAP_KEY,
        "omni_expert_drafts_v1",
        "omni_expert_library_v1",
        "omni_workbuddy_expert_catalog_v1",
        "omni_expert_teams_v1",
        KNOWLEDGE_MULTIMODAL_CONFIG_KEY,
    ];

    for key in known_keys {
        if read_structured_app_value(connection, key)?.is_some() {
            continue;
        }
        if let Some(value) = read_kv(connection, key)? {
            write_structured_app_value(connection, key, &value)?;
        }
    }

    Ok(())
}

fn ensure_storage_migrations(
    connection: &Connection,
    app: &tauri::AppHandle,
) -> Result<(), String> {
    ensure_provider_config_columns(connection)?;
    ensure_agent_delivery_columns(connection)?;
    migrate_legacy_chat_kv_to_structured(connection, app)?;
    migrate_legacy_app_kv_to_structured(connection)?;
    migrate_default_workspace_paths(connection, app)?;
    Ok(())
}

fn migrate_default_workspace_paths(
    connection: &Connection,
    app: &tauri::AppHandle,
) -> Result<(), String> {
    let default_root = storage_paths::default_workspace_root(app)?;
    rewrite_workspace_path_references(
        connection,
        &[storage_paths::LEGACY_DEFAULT_WORKSPACE_DIR_NAME],
        &default_root.to_string_lossy(),
    )
}

fn rewrite_workspace_path_references(
    connection: &Connection,
    legacy_names: &[&str],
    current: &str,
) -> Result<(), String> {
    let current = current.replace('\\', "/");
    let mut migrated = 0usize;
    for legacy_name in legacy_names {
        let legacy = current
            .rsplit_once('/')
            .map(|(parent, _)| format!("{parent}/{legacy_name}"))
            .unwrap_or_else(|| (*legacy_name).to_string());
        let legacy = legacy.replace('\\', "/").replace('/', "\\");
        for table in ["chat_sessions", "projects"] {
            if !table_exists(connection, table)
                || !table_has_column(connection, table, "workspace_path").unwrap_or(false)
            {
                continue;
            }
            let sql = format!(
                "UPDATE {table} SET workspace_path = ?1 WHERE replace(replace(workspace_path, char(92), '/'), '/', char(92)) = ?2"
            );
            migrated += connection
                .execute(&sql, params![current, legacy])
                .map_err(|error| error.to_string())?;
        }
    }
    if migrated > 0 {
        eprintln!("[omni] migrated {migrated} workspace path references to {current}");
    }
    Ok(())
}

fn ensure_agent_delivery_columns(connection: &Connection) -> Result<(), String> {
    for (column, sql) in [
        (
            "claim_token",
            "ALTER TABLE agent_client_tool_deliveries ADD COLUMN claim_token TEXT",
        ),
        (
            "model_call_id",
            "ALTER TABLE agent_client_tool_deliveries ADD COLUMN model_call_id TEXT",
        ),
    ] {
        if !table_has_column(connection, "agent_client_tool_deliveries", column)? {
            connection
                .execute(sql, [])
                .map_err(|error| error.to_string())?;
        }
    }
    connection
        .execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_agent_tool_delivery_model_call
             ON agent_client_tool_deliveries(session_id, turn, step, model_call_id, tool)
             WHERE model_call_id IS NOT NULL;",
        )
        .map_err(|error| error.to_string())
}

fn ensure_provider_config_columns(connection: &Connection) -> Result<(), String> {
    if !table_has_column(connection, "provider_configs", "protocol")? {
        connection
            .execute("ALTER TABLE provider_configs ADD COLUMN protocol TEXT", [])
            .map_err(|error| error.to_string())?;
    }
    if !table_has_column(connection, "provider_configs", "custom_headers_json")? {
        connection
            .execute(
                "ALTER TABLE provider_configs ADD COLUMN custom_headers_json TEXT",
                [],
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod provider_config_migration_tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::{Map, Value};

    const PROVIDER_CONFIG_KEY: &str = "omni_provider_configs";

    fn legacy_provider_database() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE provider_configs (
                  provider TEXT PRIMARY KEY,
                  api_key TEXT NOT NULL,
                  base_url TEXT,
                  name TEXT,
                  custom_models_json TEXT,
                  updated_at INTEGER NOT NULL
                );
                CREATE TABLE app_settings (
                  key TEXT PRIMARY KEY,
                  value TEXT NOT NULL,
                  updated_at INTEGER NOT NULL
                );
                "#,
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO provider_configs VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                rusqlite::params![
                    "legacy-openai",
                    "legacy-key",
                    "https://legacy.example.com/v1",
                    "Legacy OpenAI",
                    r#"["legacy-model"]"#,
                    123,
                ],
            )
            .unwrap();
        connection
    }

    #[test]
    fn legacy_provider_schema_gains_columns_and_keeps_rows() {
        let connection = legacy_provider_database();
        ensure_provider_config_columns(&connection).unwrap();

        let protocol = connection
            .query_row(
                "SELECT protocol FROM provider_configs WHERE provider = 'legacy-openai'",
                [],
                |row| row.get::<_, Option<String>>(0),
            )
            .unwrap();
        let custom_headers = connection
            .query_row(
                "SELECT custom_headers_json FROM provider_configs WHERE provider = 'legacy-openai'",
                [],
                |row| row.get::<_, Option<String>>(0),
            )
            .unwrap();
        assert_eq!(protocol, None);
        assert_eq!(custom_headers, None);

        // 幂等：第二次调用不应重建表或改写已有行。
        ensure_provider_config_columns(&connection).unwrap();
        let count = connection
            .query_row("SELECT count(*) FROM provider_configs", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn legacy_agent_delivery_schema_gains_claim_and_model_call_columns_idempotently() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE agent_client_tool_deliveries (
                  id TEXT PRIMARY KEY,
                  tool TEXT NOT NULL,
                  arguments TEXT,
                  arguments_sha256 TEXT NOT NULL,
                  session_id TEXT NOT NULL,
                  turn INTEGER NOT NULL,
                  step INTEGER NOT NULL,
                  status TEXT NOT NULL,
                  created_at INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL
                );
                INSERT INTO agent_client_tool_deliveries
                  (id, tool, arguments, arguments_sha256, session_id, turn, step, status, created_at, updated_at)
                VALUES ('legacy-delivery', 'todo_write', '{}', 'hash', 'session', 1, 1, 'dispatching', 1, 1);
                "#,
            )
            .unwrap();

        ensure_agent_delivery_columns(&connection).unwrap();
        ensure_agent_delivery_columns(&connection).unwrap();

        assert!(
            table_has_column(&connection, "agent_client_tool_deliveries", "claim_token").unwrap()
        );
        assert!(
            table_has_column(&connection, "agent_client_tool_deliveries", "model_call_id").unwrap()
        );
        let row = connection
            .query_row(
                "SELECT id, status FROM agent_client_tool_deliveries",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap();
        assert_eq!(row, ("legacy-delivery".into(), "dispatching".into()));
    }

    #[test]
    fn structured_provider_configs_round_trip_preserves_extension_fields() {
        let connection = legacy_provider_database();
        ensure_provider_config_columns(&connection).unwrap();

        let mut headers = Map::new();
        headers.insert("X-Omni-Test".into(), Value::String("enabled".into()));
        let mut item = Map::new();
        item.insert("apiKey".into(), Value::String("restored-key".into()));
        item.insert(
            "baseUrl".into(),
            Value::String("https://restored.example.com/v1".into()),
        );
        item.insert("name".into(), Value::String("Restored OpenAI".into()));
        item.insert("protocol".into(), Value::String("openai-compatible".into()));
        item.insert("customHeaders".into(), Value::Object(headers.clone()));
        item.insert(
            "customModels".into(),
            Value::Array(vec![Value::String("restored-model".into())]),
        );
        let mut configs = Map::new();
        configs.insert("legacy-openai".into(), Value::Object(item));

        crate::storage::write_structured_app_value(
            &connection,
            PROVIDER_CONFIG_KEY,
            &Value::Object(configs).to_string(),
        )
        .unwrap();
        let restored = crate::storage::read_structured_app_value(&connection, PROVIDER_CONFIG_KEY)
            .unwrap()
            .unwrap();
        let restored: Map<String, Value> = serde_json::from_str(&restored).unwrap();
        let item = restored.get("legacy-openai").unwrap();

        assert_eq!(
            item.get("protocol"),
            Some(&Value::String("openai-compatible".into()))
        );
        assert_eq!(item.get("customHeaders"), Some(&Value::Object(headers)));
        assert_eq!(
            item.get("customModels"),
            Some(&Value::Array(vec![Value::String("restored-model".into())]))
        );
    }

    #[test]
    fn legacy_app_kv_migrates_plugin_registry_before_host_restore() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
                CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
                CREATE TABLE window_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
                CREATE TABLE provider_configs (provider TEXT PRIMARY KEY, api_key TEXT NOT NULL, base_url TEXT, name TEXT, protocol TEXT, custom_headers_json TEXT, custom_models_json TEXT);
                CREATE TABLE model_connection_status (model_id TEXT PRIMARY KEY, connected INTEGER NOT NULL);
                "#,
            )
            .unwrap();
        let registry = r#"{"legacy-connector":{"enabled":true,"manifest":{"kind":"connector"},"config":{"trusted":true,"url":"http://127.0.0.1:9"}}}"#;
        crate::storage::write_kv(&connection, "omni_installed_plugins", registry).unwrap();

        migrate_legacy_app_kv_to_structured(&connection).unwrap();

        let restored =
            crate::storage::read_structured_app_value(&connection, "omni_installed_plugins")
                .unwrap();
        assert_eq!(restored.as_deref(), Some(registry));
        assert!(
            crate::storage::read_kv(&connection, "omni_installed_plugins")
                .unwrap()
                .is_some()
        );
    }
}

#[cfg(test)]
mod default_workspace_migration_tests {
    use super::*;

    #[test]
    fn rewrites_legacy_default_workspace_paths_and_keeps_custom_paths() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                r#"
                CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, workspace_path TEXT NOT NULL);
                CREATE TABLE projects (id TEXT PRIMARY KEY, workspace_path TEXT NOT NULL);
                INSERT INTO chat_sessions VALUES
                  ('old-backslash', 'C:\OmniData\fallback-workspace'),
                  ('old-slash', 'C:\OmniData/fallback-workspace'),
                  ('custom', 'C:\OmniData\workspace'),
                  ('current', 'C:/OmniData/default-workspace');
                INSERT INTO projects VALUES
                  ('old-project', 'C:\OmniData\fallback-workspace'),
                  ('custom-project', 'D:\Projects\demo');
                "#,
            )
            .unwrap();

        rewrite_workspace_path_references(
            &connection,
            &[storage_paths::LEGACY_DEFAULT_WORKSPACE_DIR_NAME],
            "C:\\OmniData\\default-workspace",
        )
        .unwrap();

        let paths: Vec<(String, String)> = connection
            .prepare("SELECT id, workspace_path FROM chat_sessions ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            paths,
            vec![
                ("current".into(), "C:/OmniData/default-workspace".into()),
                ("custom".into(), "C:\\OmniData\\workspace".into()),
                (
                    "old-backslash".into(),
                    "C:/OmniData/default-workspace".into()
                ),
                ("old-slash".into(), "C:/OmniData/default-workspace".into()),
            ]
        );
        let project_paths: Vec<(String, String)> = connection
            .prepare("SELECT id, workspace_path FROM projects ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            project_paths,
            vec![
                ("custom-project".into(), "D:\\Projects\\demo".into()),
                ("old-project".into(), "C:/OmniData/default-workspace".into()),
            ]
        );
    }
}
