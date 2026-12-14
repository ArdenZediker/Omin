use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, RunEvent, WindowEvent,
};

mod agent_host;
mod backup;
mod clipboard_files;
mod codex_pets;
mod connectorhub;
mod database;
mod filemod;
mod gittools;
mod global_shortcut;
mod knowledge;
mod knowledge_chunker;
mod knowledge_embedded_images;
mod knowledge_embedding_batch;
mod knowledge_embedding_config;
mod knowledge_files;
mod knowledge_pipeline;
mod knowledge_schema;
mod knowledge_search;
mod loopback_http;
mod mcp;
mod office_export;
mod persona;
mod sandbox;
mod shell_jobs;
mod shell_session;
mod shellcmd;
mod skillhub;
mod storage;
mod storage_paths;
/// 工具结果超长输出的通用 spill 管道（shell / git / MCP 共用）。
mod tool_output_spill;
mod webtools;
mod workbuddy_expert_import;
mod workspace_changes;
mod workspace_files;
mod workspace_launcher;

// 从 lib.rs 拆分出去的四个模块，用私有 glob 取回其中的函数与类型。
// 这些模块内部**不要**写 `use super::*`：那会把 crate 根的 `__cmd__*` 宏吸进模块，
// 再通过下面的 glob 拉回 lib.rs，与本地定义撞成 E0255。各模块改为显式 `use crate::...`。
use clipboard_files::*;
use connectorhub::*;
use filemod::*;
use gittools::*;
use knowledge_embedding_batch::*;
use knowledge_embedding_config::*;
use knowledge_search::*;
use mcp::*;
use office_export::*;
use shell_session::*;
use shellcmd::*;
use skillhub::*;
use webtools::*;
use workspace_changes::*;

// 需要被其它模块以 `crate::X` 引用的条目，改为显式重导出（显式重导出不会牵扯宏命名空间）。
pub(crate) use knowledge_embedding_config::{
    find_exact_usable_knowledge_multimodal_model, load_knowledge_collection_multimodal_config,
    load_knowledge_multimodal_config, validate_knowledge_multimodal_upload,
};

pub(crate) use database::open_sqlite_connection;
pub(crate) use knowledge_files::{
    delete_stored_document_file, delete_stored_document_files, infer_preview_type,
    normalize_file_extension, store_knowledge_document_bytes,
};
pub(crate) use knowledge_schema::ensure_knowledge_defaults;
#[cfg(test)]
pub(crate) use knowledge_schema::ensure_knowledge_schema;
#[cfg(test)]
pub(crate) use knowledge_schema::table_has_column;
pub(crate) use storage::{
    claim_schedule_delivery_kv, delete_chat_session_by_id, delete_project_by_id,
    has_structured_chat_storage, load_automation_storage, load_manifest_storage,
    load_memory_storage, load_structured_chat_storage, read_kv, read_structured_app_value,
    remove_structured_app_value, resolve_session_dir_for_id, save_automation_storage,
    save_manifest_storage, save_memory_storage, save_structured_chat_storage, upsert_chat_sessions,
    write_kv, write_structured_app_value, AutomationStoragePayload, ChatStoragePayload,
    ManifestStoragePayload, MemoryStoragePayload, KNOWLEDGE_EMBEDDING_CONFIG_KEY,
    KNOWLEDGE_MULTIMODAL_CONFIG_KEY,
};

// 从 lib.rs 拆分出的命令模块（私有 fn + 显式 `use crate::...`），沿用私有 glob 模式避免 E0255。
mod codex_pet_cmds;
mod knowledge_cmds;
mod persona_cmds;
mod storage_cmds;
mod theme_cmds;
mod workspace_cmds;

use codex_pet_cmds::*;
use knowledge_cmds::*;
use persona_cmds::*;
use storage_cmds::*;
use workspace_cmds::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppStoragePayload {
    pub(crate) entries: HashMap<String, String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeCollectionRecord {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) retrieval_mode: String,
    pub(crate) embedding_profile_id: Option<String>,
    pub(crate) multimodal_config_json: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeDocumentRecord {
    pub(crate) id: String,
    pub(crate) collection_id: String,
    pub(crate) source_name: String,
    pub(crate) source_path: Option<String>,
    pub(crate) stored_file_path: Option<String>,
    pub(crate) mime_type: Option<String>,
    pub(crate) file_extension: Option<String>,
    pub(crate) preview_type: Option<String>,
    pub(crate) content: Option<String>,
    pub(crate) content_preview: String,
    pub(crate) thumbnail_data_url: Option<String>,
    pub(crate) file_hash: Option<String>,
    pub(crate) file_size: Option<i64>,
    pub(crate) processing_status: Option<String>,
    pub(crate) error_message: Option<String>,
    pub(crate) active_job_id: Option<String>,
    pub(crate) content_version: Option<i64>,
    pub(crate) parser_profile_id: Option<String>,
    pub(crate) last_processed_at: Option<i64>,
    pub(crate) chunk_count: i64,
    pub(crate) vectorized_chunk_count: i64,
    pub(crate) vectorization_state: String,
    pub(crate) tags: Vec<String>,
    pub(crate) favorite: bool,
    pub(crate) access_count: i64,
    pub(crate) last_accessed_at: Option<i64>,
    pub(crate) title_hierarchy: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeDocumentAssetRecord {
    pub(crate) id: String,
    pub(crate) document_id: String,
    pub(crate) collection_id: String,
    pub(crate) asset_kind: String,
    pub(crate) source_name: String,
    pub(crate) stored_file_path: String,
    pub(crate) mime_type: Option<String>,
    pub(crate) file_extension: Option<String>,
    pub(crate) preview_type: String,
    pub(crate) thumbnail_data_url: Option<String>,
    pub(crate) ocr_text: Option<String>,
    pub(crate) caption_text: Option<String>,
    pub(crate) content_preview: String,
    pub(crate) page_index: Option<i64>,
    pub(crate) asset_index: i64,
    pub(crate) metadata_json: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeChunkImageInfoRecord {
    pub(crate) asset_id: String,
    pub(crate) source_name: String,
    pub(crate) page_index: Option<i64>,
    pub(crate) asset_index: i64,
    pub(crate) original_markdown: Option<String>,
    pub(crate) thumbnail_data_url: Option<String>,
    pub(crate) ocr_text: Option<String>,
    pub(crate) caption_text: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeChunkRecord {
    pub(crate) id: String,
    pub(crate) document_id: String,
    pub(crate) collection_id: String,
    pub(crate) chunk_index: i64,
    pub(crate) title: Option<String>,
    pub(crate) content: String,
    pub(crate) chunk_type: Option<String>,
    pub(crate) parent_chunk_id: Option<String>,
    pub(crate) asset_id: Option<String>,
    pub(crate) image_info: Option<String>,
    pub(crate) embedding_json: Option<String>,
    pub(crate) embedding_model_key: Option<String>,
    pub(crate) created_at: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeLibraryPayload {
    pub(crate) collections: Vec<KnowledgeCollectionRecord>,
    pub(crate) documents: Vec<KnowledgeDocumentRecord>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeDocumentDetailPayload {
    pub(crate) document: KnowledgeDocumentRecord,
    pub(crate) assets: Vec<KnowledgeDocumentAssetRecord>,
    pub(crate) chunks: Vec<KnowledgeChunkRecord>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportKnowledgeDocumentInput {
    pub(crate) collection_id: Option<String>,
    pub(crate) source_name: String,
    pub(crate) source_path: Option<String>,
    pub(crate) content: String,
    pub(crate) content_bytes: Option<Vec<u8>>,
    pub(crate) mime_type: Option<String>,
    pub(crate) file_extension: Option<String>,
    pub(crate) preview_type: Option<String>,
    pub(crate) thumbnail_data_url: Option<String>,
    pub(crate) tags: Option<Vec<String>>,
    pub(crate) title_hierarchy: Option<String>,
    pub(crate) favorite: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateKnowledgeCollectionInput {
    pub(crate) collection_id: String,
    pub(crate) name: Option<String>,
    pub(crate) description: Option<String>,
    pub(crate) retrieval_mode: Option<String>,
    pub(crate) multimodal_config_json: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeEmbeddingModelConfigRecord {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) provider: String,
    pub(crate) base_url: String,
    pub(crate) model: String,
    pub(crate) api_key: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeEmbeddingConfigRecord {
    pub(crate) enabled: bool,
    pub(crate) active_model_id: String,
    pub(crate) models: Vec<KnowledgeEmbeddingModelConfigRecord>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeMultimodalModelConfigRecord {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) capability: String,
    pub(crate) provider: String,
    pub(crate) base_url: String,
    pub(crate) model: String,
    pub(crate) api_key: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeMultimodalConfigRecord {
    pub(crate) enabled: bool,
    pub(crate) active_image_model_id: Option<String>,
    pub(crate) active_audio_model_id: Option<String>,
    pub(crate) models: Vec<KnowledgeMultimodalModelConfigRecord>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct KnowledgeCollectionImageMultimodalConfigRecord {
    pub(crate) enabled: bool,
    pub(crate) model_id: Option<String>,
    pub(crate) extract_text: bool,
    pub(crate) generate_summary: bool,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct KnowledgeCollectionAudioMultimodalConfigRecord {
    pub(crate) enabled: bool,
    pub(crate) model_id: Option<String>,
    pub(crate) keep_transcript: bool,
    pub(crate) generate_summary: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeCollectionMultimodalConfigRecord {
    pub(crate) enabled: bool,
    pub(crate) merge_mode: String,
    pub(crate) image: KnowledgeCollectionImageMultimodalConfigRecord,
    pub(crate) audio: KnowledgeCollectionAudioMultimodalConfigRecord,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchKnowledgeChunksInput {
    pub(crate) query: String,
    pub(crate) limit: Option<usize>,
    pub(crate) collection_id: Option<String>,
    pub(crate) query_embedding: Option<Vec<f64>>,
    pub(crate) query_embedding_model_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RevectorizeKnowledgeDocumentInput {
    pub(crate) document_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoadKnowledgeDocumentInput {
    pub(crate) document_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoadKnowledgeDocumentFileInput {
    pub(crate) document_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeDocumentBinaryPayload {
    pub(crate) bytes: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SearchKnowledgeChunkResult {
    pub(crate) chunk: KnowledgeChunkRecord,
    pub(crate) matched_chunk: Option<KnowledgeChunkRecord>,
    pub(crate) display_chunk: Option<KnowledgeChunkRecord>,
    pub(crate) matched_chunk_type: Option<String>,
    pub(crate) parent_chunk_id: Option<String>,
    pub(crate) image_info: Option<String>,
    pub(crate) matched_asset: Option<KnowledgeDocumentAssetRecord>,
    pub(crate) score: f64,
    pub(crate) source_name: String,
    pub(crate) source_path: Option<String>,
    pub(crate) collection_name: String,
    pub(crate) tags: Vec<String>,
    pub(crate) favorite: bool,
    pub(crate) access_count: i64,
    pub(crate) last_accessed_at: Option<i64>,
    pub(crate) title_hierarchy: Option<String>,
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("你好，{}！欢迎使用 Omni AI 助手！", name)
}

pub(crate) fn workspace_root() -> Result<PathBuf, String> {
    let current_dir = std::env::current_dir().map_err(|err| err.to_string())?;
    if current_dir.file_name().and_then(|name| name.to_str()) == Some("src-tauri") {
        return current_dir
            .parent()
            .map(PathBuf::from)
            .ok_or_else(|| "Unable to resolve workspace root".to_string());
    }
    Ok(current_dir)
}

pub(crate) fn current_timestamp_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn normalize_knowledge_collection_id(value: Option<String>) -> String {
    value
        .unwrap_or_default()
        .trim()
        .to_string()
        .if_empty_then("")
}

pub(crate) fn derive_vectorization_state(chunk_count: i64, vectorized_chunk_count: i64) -> String {
    if chunk_count <= 0 {
        "empty".to_string()
    } else if vectorized_chunk_count <= 0 {
        "unvectorized".to_string()
    } else if vectorized_chunk_count >= chunk_count {
        "vectorized".to_string()
    } else {
        "partial".to_string()
    }
}

pub(crate) fn count_vectorized_chunks(chunks: &[Option<String>]) -> i64 {
    chunks.iter().filter(|value| value.is_some()).count() as i64
}

pub(crate) fn normalize_knowledge_retrieval_mode(_value: &str) -> String {
    "hybrid".to_string()
}

pub(crate) trait EmptyFallback {
    fn if_empty_then(self, fallback: &str) -> String;
}

impl EmptyFallback for String {
    fn if_empty_then(self, fallback: &str) -> String {
        if self.trim().is_empty() {
            fallback.to_string()
        } else {
            self
        }
    }
}

pub(crate) fn normalize_text_for_search(value: &str) -> String {
    value
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .to_lowercase()
}

pub(crate) fn tokenize_search_query(value: &str) -> Vec<String> {
    normalize_text_for_search(value)
        .split(|character: char| !character.is_alphanumeric())
        .map(str::trim)
        .filter(|term| !term.is_empty())
        .map(ToString::to_string)
        .collect()
}

pub(crate) fn preview_text(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        return trimmed.to_string();
    }
    let clipped: String = trimmed.chars().take(max_chars.saturating_sub(3)).collect();
    format!("{clipped}...")
}

pub(crate) fn parse_tags_json(value: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(value).unwrap_or_default()
}

pub(crate) fn collection_exists(
    connection: &Connection,
    collection_id: &str,
) -> Result<bool, String> {
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(1) FROM knowledge_collections WHERE id = ?1",
            params![collection_id],
            |row| row.get(0),
        )
        .map_err(|err| err.to_string())?;
    Ok(count > 0)
}

pub(crate) fn show_main_window(app: &tauri::AppHandle) {
    let main_window = app.get_webview_window("main");
    let compact_window = app.get_webview_window("compact");

    if let Some(window) = main_window.as_ref() {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("omni-focus-input", ());
        return;
    }

    if let Some(window) = compact_window.as_ref() {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]

pub fn run() {
    let app = tauri::Builder::default()
        .manage(agent_host::AgentHostState::default())
        .manage(loopback_http::LoopbackProxyState::default())
        // ⚠️ 单实例必须是**第一个**注册的 plugin：它要在其它插件初始化之前就判定
        // 「本次进程是不是已有实例的第二次启动」。是新实例就在这里直接退出，
        // 回调转而在**已有实例**里执行——所以这里只做「把主窗唤到前台」。
        //
        // 没有它时的实际后果（实测/审计）：连续点 exe 会开出多个完整进程，
        // 每个进程各注册一个托盘图标（TrayIconBuilder::with_id 的 id 只在进程内唯一）、
        // 各起一个知识库轮询线程，并且并发读写同一份 session.jsonl / SQLite kv。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    // 全局热键在应用未聚焦时同样触发——这正是它相对 DOM keydown 的唯一价值。
                    // 由 Rust 直接唤起窗口，再广播事件让前端切回聊天视图
                    // （窗口尺寸随视图切换由前端自行调整）。
                    show_main_window(app);
                    let _ = app.emit("omni-open-main-shortcut", ());
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            greet,
            loopback_http::loopback_http_request,
            loopback_http::cancel_loopback_http_request,
            load_workspace_pet_dir_command,
            load_codex_pet_packages,
            import_codex_pet_package,
            list_workspace_files,
            read_workspace_file,
            read_file_bytes,
            copy_file_to_store,
            write_pasted_attachment,
            search_workspace_files,
            read_project_agents_md,
            load_knowledge_library_command,
            load_knowledge_document_command,
            load_knowledge_document_file_command,
            create_knowledge_collection_command,
            ensure_default_knowledge_collection_command,
            update_knowledge_collection_command,
            delete_knowledge_collection_command,
            delete_knowledge_document_command,
            import_knowledge_document_command,
            import_knowledge_document_pipeline_command,
            load_knowledge_processing_jobs_command,
            load_knowledge_processing_job_detail_command,
            load_knowledge_processing_status_summary_command,
            load_failed_knowledge_processing_jobs_command,
            retry_failed_knowledge_processing_jobs_command,
            load_knowledge_processing_dead_letters_command,
            replay_knowledge_processing_dead_letters_command,
            pause_knowledge_processing_job_command,
            resume_knowledge_processing_job_command,
            cancel_knowledge_processing_job_command,
            retry_knowledge_processing_job_command,
            reparse_knowledge_document_command,
            rechunk_knowledge_document_command,
            revectorize_knowledge_document_command,
            load_knowledge_pipeline_settings_command,
            save_knowledge_pipeline_settings_command,
            cleanup_knowledge_processing_logs_command,
            load_knowledge_multimodal_config_command,
            save_knowledge_multimodal_config_command,
            rebuild_knowledge_document_embeddings_command,
            search_knowledge_chunks_command,
            load_chat_storage,
            save_chat_storage,
            save_chat_sessions,
            load_manifest_storage_command,
            save_manifest_storage_command,
            load_memory_storage_command,
            save_memory_storage_command,
            load_automation_storage_command,
            save_automation_storage_command,
            compare_and_swap_schedule_storage,
            load_app_kv,
            save_app_kv,
            remove_app_kv,
            theme_cmds::list_system_fonts,
            write_clipboard_with_files,
            delete_chat_session,
            delete_project,
            resolve_session_dir,
            get_data_root_info,
            set_data_root,
            reset_data_root,
            open_data_dir,
            open_path,
            list_workspace_open_apps,
            create_project_workspace,
            workspace_open_app_icon,
            open_workspace_with,
            reveal_item_in_dir,
            export_data_backup,
            import_data_backup,
            restart_app,
            global_shortcut::register_open_main_shortcut,
            read_persona_files,
            write_persona_file,
            merge_persona_fields,
            install_skillhub_skill,
            uninstall_skillhub_skill,
            list_skillhub_skills,
            list_skillhub_plugins,
            list_skillhub_skill_categories,
            list_skillhub_plugin_categories,
            list_skillhub_skillsets,
            get_skillhub_skillset,
            batch_skillhub_skills,
            install_skillhub_meta_skill,
            install_local_skill,
            web_search,
            web_fetch,
            git_info,
            git_status_files,
            git_diff_file,
            begin_workspace_changes,
            finish_workspace_changes,
            discard_workspace_changes,
            git_commit,
            git_pr,
            export_docx,
            export_xlsx,
            export_pptx,
            write_text_file,
            no_go_zone_check,
            path_exists,
            default_artifact_dir,
            list_connectorhub_skills,
            install_connectorhub_skill,
            start_mcp_server,
            stop_mcp_server,
            list_mcp_tools,
            call_mcp_tool,
            cancel_mcp_tool,
            read_mcp_stderr,
            execute_command,
            shellcmd::cancel_execute_command,
            shell_jobs::shell_job_start,
            shell_jobs::shell_job_output,
            shell_jobs::shell_job_list,
            shell_jobs::shell_job_stop,
            detect_shell,
            get_shell_status,
            shell_session_exec,
            shell_session_reset,
            terminal_shells,
            terminal_create,
            terminal_output,
            terminal_write,
            terminal_resize,
            terminal_close,
            write_file_tool,
            edit_file_tool,
            undo_file_edit,
            agent_host::agent_host_start,
            agent_host::agent_host_stop,
            agent_host::agent_host_status,
            agent_host::agent_host_request,
            agent_host::agent_host_client_tool_result,
            agent_host::agent_host_client_tool_ack,
            agent_host::agent_host_client_tool_deliveries,
            workbuddy_expert_import::inspect_workbuddy_expert_package,
            workbuddy_expert_import::fetch_workbuddy_expert_catalog,
            workbuddy_expert_import::download_workbuddy_expert_package,
            workbuddy_expert_import::store_workbuddy_expert_package
        ])
        .setup(|app| {
            let host_state = app.state::<agent_host::AgentHostState>().inner().clone();
            let host_app = app.handle().clone();
            let async_runtime = tauri::async_runtime::handle();
            std::thread::spawn(move || {
                match async_runtime.block_on(mcp::restore_trusted_mcp_connectors(&host_app)) {
                    Ok(count) => eprintln!("[Omni] MCP 可信连接器已恢复：{count}"),
                    Err(_) => eprintln!("[Omni] MCP 可信连接器恢复失败；首次调用会尝试恢复"),
                }
                if let Err(error) = host_state.start(&host_app) {
                    eprintln!("[Omni] Agent Host 自动启动失败（可稍后重试）：{error}");
                }
            });

            // 工具超长输出落盘目录：截断时完整内容写这里，提示里附路径（对齐 harness spillPath）。
            match crate::storage_paths::tool_output_spill_root(&app.handle()) {
                Ok(dir) => crate::tool_output_spill::configure_spill_dir(dir),
                Err(err) => eprintln!("[Omni] 初始化工具输出落盘目录失败: {err}"),
            }

            // 清理上一会话遗留的剪贴板图片缓存（best-effort，失败不影响启动）
            if let Err(err) = clipboard_files::cleanup_clipboard_cache(&app.handle()) {
                eprintln!("[Omni] 清理剪贴板缓存失败: {err}");
            }

            let show_hide = MenuItemBuilder::with_id("toggle", "打开主界面").build(app)?;
            let quit = MenuItemBuilder::with_id("quit", "退出 Omni").build(app)?;
            let tray_menu = MenuBuilder::new(app)
                .item(&show_hide)
                .separator()
                .item(&quit)
                .build()?;

            if let Some(tray_icon) = app.default_window_icon().cloned() {
                if let Some(main_window) = app.get_webview_window("main") {
                    let _ = main_window.set_icon(tray_icon.clone());
                }

                TrayIconBuilder::with_id("main")
                    .icon(tray_icon)
                    .tooltip("Omni 助手")
                    .menu(&tray_menu)
                    .show_menu_on_left_click(false)
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            show_main_window(&tray.app_handle());
                        }
                    })
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "toggle" => show_main_window(app),
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .build(app)?;

                // Keep the main WebView and Agent Host alive when users close
                // the desktop window (for example with Alt+F4). Hiding instead
                // of destroying the window preserves the existing permission-
                // aware client tool bridge while scheduled tasks continue in
                // the background. Full process shutdown remains available from
                // the tray's explicit "退出 Omni" item.
                if let Some(main_window) = app.get_webview_window("main") {
                    let close_target = main_window.clone();
                    main_window.on_window_event(move |event| {
                        if let WindowEvent::CloseRequested { api, .. } = event {
                            api.prevent_close();
                            let _ = close_target.hide();
                        }
                    });
                }
            } else {
                eprintln!("[Omni] 托盘图标不可用，已跳过托盘初始化");
            }

            // 知识库 pipeline worker 默认启动，debug 构建（tauri dev）下同样如此：
            // 否则导入后文档会静默停在「等待处理」，既无 error 也无 processing log，极难排查。
            // 需要临时关闭时设 OMNI_DISABLE_KNOWLEDGE_WORKER=1。
            if std::env::var_os("OMNI_DISABLE_KNOWLEDGE_WORKER").is_some() {
                eprintln!(
                    "[Omni] knowledge pipeline worker disabled by OMNI_DISABLE_KNOWLEDGE_WORKER"
                );
            } else {
                let worker_app = app.handle().clone();
                std::thread::spawn(move || loop {
                    if let Err(err) = knowledge_pipeline::run_pipeline_worker_tick(&worker_app) {
                        eprintln!("[Omni] knowledge pipeline worker error: {err}");
                    }
                    std::thread::sleep(std::time::Duration::from_millis(750));
                });
                eprintln!("[Omni] knowledge pipeline worker started");
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("构建 Omni 时发生错误");
    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            agent_host::shutdown(app_handle);
            terminal_shutdown();
        }
    });
}
