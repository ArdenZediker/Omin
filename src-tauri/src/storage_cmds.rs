use rusqlite::params;
use std::collections::HashMap;

use crate::storage::SessionWorkspaceRecovery;

use crate::{
    backup, delete_chat_session_by_id, delete_project_by_id, has_structured_chat_storage,
    load_automation_storage, load_manifest_storage, load_memory_storage,
    load_structured_chat_storage, open_sqlite_connection, read_structured_app_value,
    remove_structured_app_value, resolve_session_dir_for_id, save_automation_storage,
    save_manifest_storage, save_memory_storage, save_structured_chat_storage, storage_paths,
    upsert_chat_sessions, write_structured_app_value, AppStoragePayload, AutomationStoragePayload,
    ChatStoragePayload, ManifestStoragePayload, MemoryStoragePayload,
};

#[tauri::command]
pub(crate) fn load_chat_storage(
    app: tauri::AppHandle,
    legacy_projects_json: Option<String>,
    legacy_sessions_json: Option<String>,
    legacy_session_map_json: Option<String>,
) -> Result<ChatStoragePayload, String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    let sessions_root = storage_paths::chat_sessions_root(&app)?;
    // Keep the runtime default workspace available without claiming it was an old session's cwd.
    storage_paths::default_workspace_root(&app)?;
    let recovery = SessionWorkspaceRecovery::with_default_workspace(
        crate::agent_host::session_log_root(&app).ok(),
        legacy_session_map_json.as_deref(),
        Some(
            storage_paths::default_workspace_root(&app)?
                .to_string_lossy()
                .into_owned(),
        ),
    );

    if has_structured_chat_storage(&connection)? {
        return load_structured_chat_storage(&connection, &sessions_root, &recovery);
    }

    let payload = ChatStoragePayload {
        projects_json: legacy_projects_json.filter(|value| !value.trim().is_empty()),
        sessions_json: legacy_sessions_json.filter(|value| !value.trim().is_empty()),
    };

    if payload.projects_json.is_some() || payload.sessions_json.is_some() {
        save_structured_chat_storage(
            &connection,
            payload.projects_json.as_deref().unwrap_or("[]"),
            payload.sessions_json.as_deref().unwrap_or("[]"),
            &sessions_root,
            &recovery,
        )?;
        return load_structured_chat_storage(&connection, &sessions_root, &recovery);
    }

    Ok(payload)
}

#[tauri::command]
pub(crate) fn save_chat_storage(
    app: tauri::AppHandle,
    projects_json: String,
    sessions_json: String,
) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    let recovery = SessionWorkspaceRecovery::with_default_workspace(
        crate::agent_host::session_log_root(&app).ok(),
        None,
        Some(
            storage_paths::default_workspace_root(&app)?
                .to_string_lossy()
                .into_owned(),
        ),
    );
    save_structured_chat_storage(
        &connection,
        &projects_json,
        &sessions_json,
        &storage_paths::chat_sessions_root(&app)?,
        &recovery,
    )?;
    Ok(())
}

/// 窄写会话：只 upsert 传入的会话，不触碰其他行（供紧凑窗 follower，见
/// `chat/crossWindowSync.ts` 的角色说明）。⚠️ 不要用它替代 `save_chat_storage` ——
/// 它不做幽灵清理，整快照的真相源必须走后者。
#[tauri::command]
pub(crate) fn save_chat_sessions(
    app: tauri::AppHandle,
    sessions_json: String,
) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    let recovery = SessionWorkspaceRecovery::with_default_workspace(
        crate::agent_host::session_log_root(&app).ok(),
        None,
        Some(
            storage_paths::default_workspace_root(&app)?
                .to_string_lossy()
                .into_owned(),
        ),
    );
    upsert_chat_sessions(
        &connection,
        &sessions_json,
        &storage_paths::chat_sessions_root(&app)?,
        &recovery,
    )
}

#[tauri::command]
pub(crate) fn delete_chat_session(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    delete_chat_session_by_id(&connection, &id, &storage_paths::chat_sessions_root(&app)?)
}

#[tauri::command]
pub(crate) fn delete_project(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    delete_project_by_id(&connection, &id, &storage_paths::chat_sessions_root(&app)?)
}

/// 解析某会话的实际目录（兼容历史位置）。前端据此定位附件快照目录，
/// 避免在 TS 侧复制「会话目录如何分桶」这条规则。
#[tauri::command]
pub(crate) fn resolve_session_dir(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<String, String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    Ok(resolve_session_dir_for_id(
        &connection,
        &session_id,
        &storage_paths::chat_sessions_root(&app)?,
    ))
}

#[tauri::command]
pub(crate) fn load_manifest_storage_command(
    app: tauri::AppHandle,
) -> Result<ManifestStoragePayload, String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    load_manifest_storage(&connection)
}

#[tauri::command]
pub(crate) fn save_manifest_storage_command(
    app: tauri::AppHandle,
    project_presets_json: Option<String>,
    tool_manifests_json: Option<String>,
    skill_manifests_json: Option<String>,
) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    save_manifest_storage(
        &connection,
        project_presets_json.as_deref(),
        tool_manifests_json.as_deref(),
        skill_manifests_json.as_deref(),
    )
}

#[tauri::command]
pub(crate) fn load_memory_storage_command(
    app: tauri::AppHandle,
) -> Result<MemoryStoragePayload, String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    load_memory_storage(&connection)
}

#[tauri::command]
pub(crate) fn save_memory_storage_command(
    app: tauri::AppHandle,
    project_memories_json: Option<String>,
    user_preferences_json: Option<String>,
    session_summaries_json: Option<String>,
) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    save_memory_storage(
        &connection,
        project_memories_json.as_deref(),
        user_preferences_json.as_deref(),
        session_summaries_json.as_deref(),
    )
}

#[tauri::command]
pub(crate) fn load_automation_storage_command(
    app: tauri::AppHandle,
) -> Result<AutomationStoragePayload, String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    load_automation_storage(&connection)
}

#[tauri::command]
pub(crate) fn save_automation_storage_command(
    app: tauri::AppHandle,
    scheduled_tasks_json: Option<String>,
) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    save_automation_storage(&connection, scheduled_tasks_json.as_deref())
}

#[tauri::command]
pub(crate) fn load_app_kv(
    app: tauri::AppHandle,
    keys: Vec<String>,
    legacy_entries: Option<HashMap<String, String>>,
) -> Result<AppStoragePayload, String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    let mut entries = HashMap::new();
    let legacy_entries = legacy_entries.unwrap_or_default();

    for key in keys {
        let mut value = read_structured_app_value(&connection, &key)?;
        if value.is_none() {
            if let Some(legacy_value) = legacy_entries
                .get(&key)
                .filter(|value| !value.trim().is_empty())
            {
                write_structured_app_value(&connection, &key, legacy_value)?;
                value = Some(legacy_value.clone());
            }
        }

        if let Some(value) = value {
            entries.insert(key, value);
        }
    }

    Ok(AppStoragePayload { entries })
}

#[tauri::command]
pub(crate) fn save_app_kv(app: tauri::AppHandle, key: String, value: String) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    write_structured_app_value(&connection, &key, &value)
}

#[tauri::command]
pub(crate) fn compare_and_swap_schedule_storage(
    app: tauri::AppHandle,
    key: String,
    expected: Option<String>,
    value: Option<String>,
) -> Result<bool, String> {
    let _operation = crate::database::maintenance::operation()?;
    let mut connection = open_sqlite_connection(&app)?;
    crate::storage::compare_and_swap_schedule_kv(
        &mut connection,
        &key,
        expected.as_deref(),
        value.as_deref(),
    )
}

#[tauri::command]
pub(crate) fn remove_app_kv(app: tauri::AppHandle, key: String) -> Result<(), String> {
    let _operation = crate::database::maintenance::operation()?;
    let connection = open_sqlite_connection(&app)?;
    remove_structured_app_value(&connection, &key)?;
    connection
        .execute("DELETE FROM app_kv WHERE key = ?1", params![key])
        .map_err(|err| err.to_string())?;
    Ok(())
}

#[tauri::command]
pub(crate) fn get_data_root_info(
    app: tauri::AppHandle,
) -> Result<storage_paths::DataRootInfo, String> {
    storage_paths::data_root_info(&app)
}

#[tauri::command]
pub(crate) fn set_data_root(
    app: tauri::AppHandle,
    new_path: String,
) -> Result<storage_paths::DataRootInfo, String> {
    let _maintenance = crate::database::maintenance::maintenance()?;
    storage_paths::require_no_pending_root_change()?;
    storage_paths::set_custom_root(&app, &new_path)
}

#[tauri::command]
pub(crate) fn reset_data_root(
    app: tauri::AppHandle,
) -> Result<storage_paths::DataRootInfo, String> {
    let _maintenance = crate::database::maintenance::maintenance()?;
    storage_paths::require_no_pending_root_change()?;
    storage_paths::clear_custom_root(&app)
}

#[tauri::command]
pub(crate) fn open_data_dir(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let info = storage_paths::data_root_info(&app)?;
    app.opener()
        .open_path(info.path.clone(), None::<&str>)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub(crate) fn open_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path.clone(), None::<&str>)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub(crate) fn reveal_item_in_dir(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .reveal_item_in_dir(path.clone())
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub(crate) fn export_data_backup(
    app: tauri::AppHandle,
    target_path: String,
    secret: Option<String>,
) -> Result<backup::BackupManifest, String> {
    let _maintenance = crate::database::maintenance::maintenance()?;
    let root = storage_paths::resolve_data_root(&app)?;
    if let Some(reason) = storage_paths::path_risk(&root) {
        return Err(format!("当前数据目录存在风险，无法备份：{}", reason));
    }
    backup::build_backup(&root, std::path::Path::new(&target_path), secret.as_deref())
}

#[tauri::command]
pub(crate) fn import_data_backup(
    app: tauri::AppHandle,
    source_path: String,
    target_dir: String,
    secret: Option<String>,
) -> Result<backup::BackupManifest, String> {
    let _maintenance = crate::database::maintenance::maintenance()?;
    storage_paths::require_no_pending_root_change()?;
    let target = std::path::Path::new(&target_dir);
    if let Some(reason) = storage_paths::path_risk(target) {
        return Err(reason);
    }
    let current_root = storage_paths::resolve_data_root(&app)?;
    let target = backup::validate_new_target(&current_root, target)
        .map_err(|err| format!("恢复目标校验失败：{err}"))?;
    storage_paths::ensure_writable(target.parent().ok_or("恢复目标缺少父目录")?)
        .map_err(|err| format!("恢复目标父目录不可写：{err}"))?;
    let manifest = backup::restore_backup(
        std::path::Path::new(&source_path),
        &target,
        secret.as_deref(),
    )
    .map_err(|err| format!("恢复备份失败：{err}"))?;
    storage_paths::commit_custom_root_config(&app, &target)
        .map_err(|err| format!("提交恢复后的数据根失败：{err}"))?;
    // Only pin after the new root is durably configured. If the atomic config
    // replacement fails, the restore must leave both process behavior and the
    // previous configured root untouched.
    storage_paths::pin_current_root_for_restore(current_root);
    Ok(manifest)
}

/// 重启应用：交由 Tauri 先释放单实例锁和插件状态，再启动新进程。
/// 恢复备份后数据根已切换，但运行中的进程仍持有旧数据库句柄，必须重启才能加载新数据。
#[tauri::command]
pub(crate) fn restart_app(app: tauri::AppHandle) -> Result<(), String> {
    // 不要手动先 spawn 再 app.exit：单实例插件仍由旧进程持锁时，新进程会被
    // 判定为第二次启动并立即退出，随后旧进程也退出，表现为“重启后应用消失”。
    // AppHandle::restart 会先 cleanup_before_exit，再启动替身进程。
    app.restart()
}
