use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use sha2::Digest;
use std::cell::OnceCell;
use std::collections::HashMap;
use std::fs;
use std::fs::OpenOptions;
use std::io::{BufRead, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use crate::current_timestamp_ms;

pub(crate) const KNOWLEDGE_EMBEDDING_CONFIG_KEY: &str = "omni_knowledge_embedding_profile";
pub(crate) const KNOWLEDGE_MULTIMODAL_CONFIG_KEY: &str = "omni_knowledge_multimodal_profile";

/// 整包快照在 app_kv 表中的固定 key（快照 = 前端序列化后的整包 JSON）。
/// 统一 omni_snapshot_ 前缀，与前端 localStorage key（omni_*）及结构化 key 区分。
const SNAPSHOT_PROJECT_PRESETS_KEY: &str = "omni_snapshot_project_presets";
const SNAPSHOT_TOOL_MANIFESTS_KEY: &str = "omni_snapshot_tool_manifests";
const SNAPSHOT_SKILL_MANIFESTS_KEY: &str = "omni_snapshot_skill_manifests";
const SNAPSHOT_PROJECT_MEMORIES_KEY: &str = "omni_snapshot_project_memories";
const SNAPSHOT_USER_PREFERENCES_KEY: &str = "omni_snapshot_user_preferences";
const SNAPSHOT_SESSION_SUMMARIES_KEY: &str = "omni_snapshot_session_summaries";
const SNAPSHOT_SCHEDULED_TASKS_KEY: &str = "omni_snapshot_scheduled_tasks";

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DbProviderConfigRecord {
    api_key: String,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    protocol: Option<String>,
    #[serde(default)]
    custom_headers: Option<JsonValue>,
    #[serde(default)]
    custom_models: Option<JsonValue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatStoragePayload {
    pub(crate) projects_json: Option<String>,
    pub(crate) sessions_json: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestStoragePayload {
    pub(crate) project_presets_json: Option<String>,
    pub(crate) tool_manifests_json: Option<String>,
    pub(crate) skill_manifests_json: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryStoragePayload {
    pub(crate) project_memories_json: Option<String>,
    pub(crate) user_preferences_json: Option<String>,
    pub(crate) session_summaries_json: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutomationStoragePayload {
    pub(crate) scheduled_tasks_json: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DbProject {
    id: String,
    kind: String,
    #[serde(default)]
    source_preset_id: Option<String>,
    title: String,
    description: String,
    #[serde(default)]
    workspace_path: String,
    #[serde(default)]
    system_prompt: Option<String>,
    #[serde(default)]
    default_model_id: Option<String>,
    allowed_tool_ids: Vec<String>,
    allowed_skill_ids: Vec<String>,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DbChatUsageStats {
    request_count: i64,
    prompt_tokens: i64,
    completion_tokens: i64,
    total_tokens: i64,
    total_cost_usd: f64,
    last_model: Option<String>,
    last_used_at: Option<i64>,
    has_estimated_usage: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DbChatSession {
    id: String,
    project_id: String,
    title: String,
    messages: serde_json::Value,
    pinned: Option<bool>,
    favorite: Option<bool>,
    created_at: i64,
    updated_at: i64,
    usage: DbChatUsageStats,
    /// 会话固化的工作目录（effective workspace）。空字符串表示旧数据尚未能可靠恢复；
    /// 前端运行时仍可使用项目/全局兜底目录，但不能把该兜底值写回成会话的固化目录。
    #[serde(default)]
    workspace_path: String,
    /// 会话绑定的专家快照。前端首次召唤专家时写入，后续消息沿用同一版本配置。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expert_binding: Option<serde_json::Value>,
}

/// 会话消息权威源：<sessions_root>/<sessionId>/session.jsonl（JSONL 事件日志，每行一个 message）。
/// SQLite chat_sessions 表的 messages_json 列仅作一次性迁移占位（"[]"），不再承载消息实体。
///
/// 写路径先落临时文件再原子 rename，避免崩溃时留下半截文件（撕裂）；
/// 全局锁串行化所有会话文件读写，规避多窗口并发写竞争。
static SESSION_FILE_LOCK: Mutex<()> = Mutex::new(());

/// 会话 JSONL 文件格式版本。升级消息 schema 时递增，并在 read 侧做版本校验/迁移。
const SESSION_FORMAT_VERSION: u32 = 1;
/// 会话文件头魔数键：首行 JSON 含此键即视为格式头（而非消息）。
const SESSION_HEADER_MAGIC: &str = "_omni_session_format";
/// 跨进程写锁文件路径（在 sessions_root 下），通过 OS 文件锁实现互斥。
/// 锁文件保持存在；进程退出时由操作系统自动释放锁。
const SESSION_LEASE_FILE: &str = ".omni_sessions.lock";
/// 获取跨进程写锁的最长等待时间。
const SESSION_LEASE_TIMEOUT: Duration = Duration::from_secs(10);

/// 目录名清洗：去路径分隔符与 Windows 非法字符，压缩空白，限长 40，去尾部点/空格。
/// 与前端 `sanitizeDirName` 同一规则（中文保留）。
fn sanitize_dir_name(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n' | '\t' => ' ',
            other => other,
        })
        .collect();
    let collapsed = replaced.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = collapsed.chars().take(40).collect();
    truncated.trim_end_matches(['.', ' ']).to_string()
}

/// 会话目录分桶名：`<项目标题>_<项目id前8位>`；无项目（project_id 为空）归入 `_no-project`。
///
/// 与前端产物目录的 `sessionDirName(标题, id)` 同风格：可读前缀 + 短 id 保唯一。
/// 目的：同一项目的会话聚进一个可辨识的桶，而不是在 chat-sessions 下平铺成一堆 UUID。
fn session_bucket_name(project_id: &str, project_title: Option<&str>) -> String {
    let pid = project_id.trim();
    if pid.is_empty() {
        return "_no-project".to_string();
    }
    let slug = sanitize_dir_name(project_title.unwrap_or(""));
    let slug = if slug.is_empty() {
        "project".to_string()
    } else {
        slug
    };
    let short: String = pid.chars().take(8).collect();
    format!("{}_{}", slug, short)
}

/// 定位某会话的实际目录：优先目标分桶，其次兼容历史位置
/// （旧版扁平结构 `root/<id>`、以及项目改名后遗留的旧桶）。
/// 这个兜底同时承担了「存量迁移」与「项目改名」的自愈，无需单独的一次性迁移脚本。
fn find_existing_session_dir(root: &Path, bucket: &str, id: &str) -> Option<PathBuf> {
    let preferred = root.join(bucket).join(id);
    if preferred.is_dir() {
        return Some(preferred);
    }
    let flat = root.join(id);
    if flat.is_dir() {
        return Some(flat);
    }
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let candidate = path.join(id);
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 会话 JSONL 文件路径。已存在于别处时返回其真实位置，否则返回目标分桶下的预期位置。
fn session_file_path(root: &Path, bucket: &str, id: &str) -> PathBuf {
    find_existing_session_dir(root, bucket, id)
        .unwrap_or_else(|| root.join(bucket).join(id))
        .join("session.jsonl")
}

/// 清理该会话在「非目标分桶」下的历史残留目录（旧扁平结构 / 改名前的旧桶）。
/// 仅在目标目录原本不存在时调用，保证快路径零扫描开销、且不会误删刚写入的内容。
fn cleanup_legacy_session_dirs(root: &Path, bucket: &str, id: &str) {
    let preferred = root.join(bucket).join(id);
    let flat = root.join(id);
    if flat.is_dir() {
        let _ = fs::remove_dir_all(&flat);
    }
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let candidate = path.join(id);
            if candidate.is_dir() && candidate != preferred {
                let _ = fs::remove_dir_all(&candidate);
            }
        }
    }
}

/// 构造会话文件头行（JSONL 首行），记录格式版本与压缩方式，供后续迁移识别。
fn build_session_header() -> String {
    let mut header = serde_json::Map::new();
    header.insert(
        SESSION_HEADER_MAGIC.to_string(),
        JsonValue::from(SESSION_FORMAT_VERSION),
    );
    header.insert("compression".to_string(), JsonValue::from("none"));
    JsonValue::Object(header).to_string()
}

/// 跨进程写锁：锁定 sessions_root 下持久存在的 .omni_sessions.lock。
/// 进程异常退出时由操作系统释放文件锁，不会遗留阻止后续写入的锁状态。
fn acquire_cross_process_lease(root: &Path) -> Result<fs::File, String> {
    let lock_path = root.join(SESSION_LEASE_FILE);
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(&lock_path)
        .map_err(|err| format!("打开会话写锁失败 {}: {}", lock_path.display(), err))?;
    let deadline = Instant::now() + SESSION_LEASE_TIMEOUT;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return Err(format!("获取会话写锁超时: {}", lock_path.display()));
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(std::fs::TryLockError::Error(err)) => {
                return Err(format!("获取会话写锁失败 {}: {}", lock_path.display(), err));
            }
        }
    }
}

fn write_session_messages(
    root: &Path,
    bucket: &str,
    id: &str,
    messages: &JsonValue,
) -> Result<(), String> {
    let _guard = SESSION_FILE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // 进程间互斥：多实例并发写时串行化，避免文件撕裂。
    let _lease = acquire_cross_process_lease(root)?;
    let dir = root.join(bucket).join(id);
    let was_absent = !dir.exists();
    fs::create_dir_all(&dir)
        .map_err(|err| format!("创建会话目录失败 {}: {}", dir.display(), err))?;
    let target = dir.join("session.jsonl");
    let tmp = dir.join("session.jsonl.tmp");

    let array: Vec<&JsonValue> = match messages {
        JsonValue::Array(items) => items.iter().collect(),
        other => vec![other],
    };
    let mut content = String::new();
    // 首行为格式头，便于后续版本迁移识别；其余每行一个消息。
    content.push_str(&build_session_header());
    content.push('\n');
    for item in array {
        let line = serde_json::to_string(item).map_err(|err| err.to_string())?;
        content.push_str(&line);
        content.push('\n');
    }
    fs::write(&tmp, content.as_bytes())
        .map_err(|err| format!("写入会话临时文件失败 {}: {}", tmp.display(), err))?;
    fs::rename(&tmp, &target)
        .map_err(|err| format!("重命名会话文件失败 {}: {}", target.display(), err))?;
    drop(_lease);
    // 首次落到该位置时，顺手清掉历史残留（旧扁平结构 / 项目改名前的旧桶），
    // 避免同一会话留下两份副本。仅在目标原本不存在时执行，快路径零扫描开销。
    if was_absent {
        cleanup_legacy_session_dirs(root, bucket, id);
    }
    Ok(())
}

fn read_session_messages(
    root: &Path,
    bucket: &str,
    id: &str,
) -> Result<Option<Vec<JsonValue>>, String> {
    let _guard = SESSION_FILE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let file = session_file_path(root, bucket, id);
    if !file.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&file)
        .map_err(|err| format!("读取会话文件失败 {}: {}", file.display(), err))?;
    let mut out: Vec<JsonValue> = Vec::new();
    let mut first_line = true;
    for (index, line) in raw.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if first_line {
            first_line = false;
            // 首行可能是格式头：含魔数键则校验版本后跳过；否则视为无头旧文件，按消息解析。
            if let Ok(JsonValue::Object(map)) = serde_json::from_str::<JsonValue>(line) {
                if let Some(JsonValue::Number(version)) = map.get(SESSION_HEADER_MAGIC) {
                    let v = version.as_u64().unwrap_or(0) as u32;
                    if v > SESSION_FORMAT_VERSION {
                        return Err(format!(
                            "会话 {} 的文件格式版本 {} 高于当前支持的 {}，需迁移",
                            id, v, SESSION_FORMAT_VERSION
                        ));
                    }
                    continue; // 跳过头行，不计入消息
                }
            }
            // 无头旧文件：首行即消息，落到下方解析
        }
        match serde_json::from_str::<JsonValue>(line) {
            Ok(value) => out.push(value),
            Err(err) => {
                eprintln!("跳过会话 {} 中损坏的消息行 {}: {}", id, index + 1, err);
            }
        }
    }
    Ok(Some(out))
}

/// 删除会话目录。除目标分桶外，一并清理旧扁平结构与改名前的旧桶，保证删干净、不留孤儿。
fn delete_session_dir(root: &Path, bucket: &str, id: &str) {
    let _guard = SESSION_FILE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = root.join(bucket).join(id);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    cleanup_legacy_session_dirs(root, bucket, id);
}

pub(crate) fn read_kv(connection: &Connection, key: &str) -> Result<Option<String>, String> {
    connection
        .query_row(
            "SELECT value FROM app_kv WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| err.to_string())
}

pub(crate) fn write_kv(connection: &Connection, key: &str, value: &str) -> Result<(), String> {
    connection
        .execute(
            r#"
            INSERT INTO app_kv (key, value, updated_at)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(key) DO UPDATE SET
              value = excluded.value,
              updated_at = excluded.updated_at
            "#,
            params![key, value, current_timestamp_ms()],
        )
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn remove_kv(connection: &Connection, key: &str) -> Result<(), String> {
    connection
        .execute("DELETE FROM app_kv WHERE key = ?1", params![key])
        .map_err(|err| err.to_string())?;
    Ok(())
}

pub(crate) fn compare_and_swap_schedule_kv(
    connection: &mut Connection,
    key: &str,
    expected: Option<&str>,
    value: Option<&str>,
) -> Result<bool, String> {
    if key != "omni_schedule_history_v1" && !key.starts_with("omni_schedule_delivery_v1:") {
        return Err("Not a schedule storage key".into());
    }
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    if read_structured_app_value(&transaction, key)?.as_deref() != expected {
        return Ok(false);
    }
    match value {
        Some(value) => write_structured_app_value(&transaction, key, value)?,
        None => remove_structured_app_value(&transaction, key)?,
    }
    transaction.commit().map_err(|error| error.to_string())?;
    Ok(true)
}

pub(crate) fn claim_schedule_delivery_kv(
    connection: &mut Connection,
    task_id: &str,
    scheduled_at: i64,
    slot_key: &str,
    task_fingerprint: &str,
    task_snapshot: &JsonValue,
    claimed_at: i64,
    claim_id: &str,
) -> Result<Option<String>, String> {
    if task_id.trim().is_empty()
        || claim_id.trim().is_empty()
        || task_fingerprint.trim().is_empty()
        || task_snapshot.get("id").and_then(JsonValue::as_str) != Some(task_id)
        || task_snapshot.get("enabled").and_then(JsonValue::as_bool) != Some(true)
        || scheduled_at <= 0
        || claimed_at < scheduled_at
        || !is_schedule_slot_key(slot_key)
    {
        return Err("Invalid schedule delivery claim".into());
    }
    let key = format!(
        "omni_schedule_delivery_v1:{}",
        encode_schedule_task_id(task_id)
    );
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|error| error.to_string())?;
    // The Host may have restored a catalog snapshot before the renderer is
    // present. The same transaction must check the authoritative task and
    // reserve the slot, so an already-persisted edit/delete cannot be missed.
    let Some(catalog) = read_kv(&transaction, SNAPSHOT_SCHEDULED_TASKS_KEY)? else {
        return Ok(None);
    };
    let tasks: Vec<JsonValue> =
        serde_json::from_str(&catalog).map_err(|error| format!("定时任务配置快照损坏：{error}"))?;
    let Some(task) = tasks
        .iter()
        .find(|task| task.get("id").and_then(JsonValue::as_str) == Some(task_id))
    else {
        return Ok(None);
    };
    if !same_schedule_definition(task, task_snapshot) {
        return Ok(None);
    }
    let previous = read_structured_app_value(&transaction, &key)?;
    let mut replace_stale_reservation = false;
    if let Some(raw) = previous.as_deref() {
        let parsed: serde_json::Value =
            serde_json::from_str(raw).map_err(|error| format!("定时任务认领记录损坏：{error}"))?;
        let previous_slot = parsed
            .get("slotKey")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "定时任务认领记录缺少 slotKey".to_string())?;
        if parsed.get("status").and_then(serde_json::Value::as_str) == Some("claimed") {
            let is_host_reserved = parsed
                .get("hostReserved")
                .and_then(serde_json::Value::as_bool)
                == Some(true);
            let same_task = parsed
                .get("taskFingerprint")
                .and_then(serde_json::Value::as_str)
                == Some(task_fingerprint);
            if previous_slot == slot_key && same_task && is_host_reserved {
                if parsed.get("taskSnapshot").is_some() {
                    return Ok(Some(raw.to_string()));
                }
                let mut upgraded = parsed;
                upgraded["taskSnapshot"] = task_snapshot.clone();
                let encoded =
                    serde_json::to_string(&upgraded).map_err(|error| error.to_string())?;
                write_structured_app_value(&transaction, &key, &encoded)?;
                transaction.commit().map_err(|error| error.to_string())?;
                return Ok(Some(encoded));
            }
            if is_host_reserved && !same_task {
                replace_stale_reservation = true;
            } else {
                return Ok(None);
            }
        }
        if previous_slot > slot_key || (previous_slot == slot_key && !replace_stale_reservation) {
            return Ok(None);
        }
    }

    if task
        .get("lastRunAt")
        .and_then(JsonValue::as_i64)
        .is_some_and(|last| last >= scheduled_at)
    {
        return Ok(None);
    }

    let claim = serde_json::json!({
        "version": 1,
        "taskId": task_id,
        "scheduledAt": scheduled_at,
        "slotKey": slot_key,
        "taskFingerprint": task_fingerprint,
        "taskSnapshot": task_snapshot,
        "hostReserved": true,
        "claimId": claim_id,
        "claimedAt": claimed_at,
        "status": "claimed",
    });
    let encoded = serde_json::to_string(&claim).map_err(|error| error.to_string())?;
    write_structured_app_value(&transaction, &key, &encoded)?;
    transaction.commit().map_err(|error| error.to_string())?;
    Ok(Some(encoded))
}

fn same_schedule_definition(current: &JsonValue, wake: &JsonValue) -> bool {
    fn definition(value: &JsonValue) -> Option<serde_json::Map<String, JsonValue>> {
        let mut fields = value.as_object()?.clone();
        // These are bookkeeping only. Old tasks may omit optional fields which
        // the client now supplies as null (for example expiresAt).
        fields.retain(|name, value| name != "lastRunAt" && name != "updatedAt" && !value.is_null());
        Some(fields)
    }
    definition(current)
        .zip(definition(wake))
        .is_some_and(|(current, wake)| current == wake)
}

fn is_schedule_slot_key(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 16
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| matches!(index, 4 | 7 | 10 | 13) || byte.is_ascii_digit())
}

fn encode_schedule_task_id(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push(
                char::from_digit((byte >> 4) as u32, 16)
                    .unwrap()
                    .to_ascii_uppercase(),
            );
            encoded.push(
                char::from_digit((byte & 0x0f) as u32, 16)
                    .unwrap()
                    .to_ascii_uppercase(),
            );
        }
    }
    encoded
}

#[cfg(test)]
mod schedule_storage_tests {
    use super::*;

    fn schedule_database() -> (std::path::PathBuf, Connection) {
        let path =
            std::env::temp_dir().join(format!("omni-schedule-{}.sqlite", uuid::Uuid::new_v4()));
        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
        ).unwrap();
        (path, connection)
    }

    fn set_schedule_catalog(connection: &Connection, tasks: serde_json::Value) {
        write_kv(connection, SNAPSHOT_SCHEDULED_TASKS_KEY, &tasks.to_string()).unwrap();
    }

    #[test]
    fn schedule_claim_cas_has_one_winner_across_connections() {
        let (path, connection) = schedule_database();
        let key = "omni_schedule_delivery_v1:example";
        write_structured_app_value(&connection, key, "previous").unwrap();
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let workers = ["first", "second"].map(|claim| {
                let path = &path;
                let barrier = &barrier;
                scope.spawn(move || {
                    let mut connection = Connection::open(path).unwrap();
                    connection.busy_timeout(Duration::from_secs(5)).unwrap();
                    let previous = read_structured_app_value(&connection, key).unwrap();
                    barrier.wait();
                    compare_and_swap_schedule_kv(
                        &mut connection,
                        key,
                        previous.as_deref(),
                        Some(claim),
                    )
                    .unwrap()
                })
            });
            workers.map(|worker| worker.join().unwrap())
        });
        assert_ne!(results[0], results[1]);
        let winner = if results[0] { "first" } else { "second" };
        assert_eq!(
            read_structured_app_value(&connection, key)
                .unwrap()
                .as_deref(),
            Some(winner)
        );
        drop(connection);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn due_slot_claim_is_idempotent_and_advances_only_to_a_newer_slot() {
        let (path, mut connection) = schedule_database();
        set_schedule_catalog(
            &connection,
            serde_json::json!([{"id":"task/one","enabled":true}]),
        );
        let first = claim_schedule_delivery_kv(
            &mut connection,
            "task/one",
            1_800_000_000_000,
            "2027-01-15T09:00",
            "task-fp",
            &serde_json::json!({"id": "task/one", "enabled": true}),
            1_800_000_000_100,
            "claim-1",
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            claim_schedule_delivery_kv(
                &mut connection,
                "task/one",
                1_800_000_000_000,
                "2027-01-15T09:00",
                "task-fp",
                &serde_json::json!({"id": "task/one", "enabled": true}),
                1_800_000_000_200,
                "claim-2",
            )
            .unwrap(),
            Some(first.clone())
        );
        let encoded_key = "omni_schedule_delivery_v1:task%2Fone";
        let persisted_claim: JsonValue = serde_json::from_str(
            read_structured_app_value(&connection, encoded_key)
                .unwrap()
                .as_deref()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(persisted_claim["taskSnapshot"]["id"], "task/one");
        let changed_reserved = claim_schedule_delivery_kv(
            &mut connection,
            "task/one",
            1_800_000_000_000,
            "2027-01-15T09:00",
            "new-task-fp",
            &serde_json::json!({"id": "task/one", "enabled": true}),
            1_800_000_000_300,
            "claim-replaced",
        )
        .unwrap()
        .unwrap();
        assert!(changed_reserved.contains("claim-replaced"));
        let settled_claim = serde_json::json!({
            "version": 1, "taskId": "task/one", "scheduledAt": 1_800_000_000_000_i64,
            "slotKey": "2027-01-15T09:00", "taskFingerprint": "new-task-fp",
            "claimId": "claim-replaced", "claimedAt": 1_800_000_000_300_i64, "status": "delivered",
        });
        write_structured_app_value(&connection, encoded_key, &settled_claim.to_string()).unwrap();
        assert_eq!(
            claim_schedule_delivery_kv(
                &mut connection,
                "task/one",
                1_800_086_400_000,
                "2027-01-16T09:00",
                "task-fp",
                &serde_json::json!({"id": "task/one", "enabled": true}),
                1_800_086_400_100,
                "claim-3",
            )
            .unwrap()
            .unwrap()
            .contains("claim-3"),
            true
        );
        assert_eq!(
            claim_schedule_delivery_kv(
                &mut connection,
                "task/one",
                1_800_000_000_000,
                "2027-01-15T09:00",
                "task-fp",
                &serde_json::json!({"id": "task/one", "enabled": true}),
                1_800_086_400_200,
                "claim-old",
            )
            .unwrap(),
            None
        );
        drop(connection);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn due_slot_claim_rejects_malformed_identity_and_slot() {
        let (path, mut connection) = schedule_database();
        let enabled_task = serde_json::json!({"id": "task", "enabled": true});
        assert!(claim_schedule_delivery_kv(
            &mut connection,
            "task",
            1,
            "2027-01-15",
            "task-fp",
            &enabled_task,
            2,
            "claim",
        )
        .is_err());
        assert!(claim_schedule_delivery_kv(
            &mut connection,
            "task",
            1_800_000_000_000,
            "2027-01-15T09:00",
            "task-fp",
            &serde_json::json!({"id": "another-task", "enabled": true}),
            2,
            "claim-wrong-id",
        )
        .is_err());
        assert!(claim_schedule_delivery_kv(
            &mut connection,
            "task",
            1_800_000_000_000,
            "2027-01-15T09:00",
            "task-fp",
            &serde_json::json!({"id": "task", "enabled": false}),
            2,
            "claim-disabled",
        )
        .is_err());
        drop(connection);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn concurrent_host_wakes_resolve_to_one_stable_claim_id() {
        let (path, connection) = schedule_database();
        set_schedule_catalog(
            &connection,
            serde_json::json!([{"id":"concurrent-task","enabled":true}]),
        );
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let workers = ["claim-a", "claim-b"].map(|claim_id| {
                let path = &path;
                let barrier = &barrier;
                scope.spawn(move || {
                    let mut connection = Connection::open(path).unwrap();
                    connection.busy_timeout(Duration::from_secs(5)).unwrap();
                    barrier.wait();
                    claim_schedule_delivery_kv(
                        &mut connection,
                        "concurrent-task",
                        1_800_000_000_000,
                        "2027-01-15T09:00",
                        "same-fingerprint",
                        &serde_json::json!({"id": "concurrent-task", "enabled": true}),
                        1_800_000_000_100,
                        claim_id,
                    )
                    .unwrap()
                    .unwrap()
                })
            });
            workers.map(|worker| worker.join().unwrap())
        });
        assert_eq!(results[0], results[1]);
        let claim: serde_json::Value = serde_json::from_str(&results[0]).unwrap();
        assert!(matches!(
            claim["claimId"].as_str(),
            Some("claim-a" | "claim-b")
        ));
        drop(connection);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn host_reservation_rejects_stale_task_definition_and_completed_slot() {
        let (path, mut connection) = schedule_database();
        let wake =
            serde_json::json!({"id":"task","enabled":true,"prompt":"old","cron":"0 9 * * *"});
        let edited =
            serde_json::json!({"id":"task","enabled":true,"prompt":"new","cron":"0 9 * * *"});
        set_schedule_catalog(&connection, serde_json::json!([edited]));
        assert!(claim_schedule_delivery_kv(
            &mut connection,
            "task",
            1_800_000_000_000,
            "2027-01-15T09:00",
            "task-fp",
            &wake,
            1_800_000_000_100,
            "stale-claim",
        )
        .unwrap()
        .is_none());

        let completed = serde_json::json!({"id":"task","enabled":true,"prompt":"old","cron":"0 9 * * *","lastRunAt":1_800_000_000_000_i64});
        set_schedule_catalog(&connection, serde_json::json!([completed]));
        assert!(claim_schedule_delivery_kv(
            &mut connection,
            "task",
            1_800_000_000_000,
            "2027-01-15T09:00",
            "task-fp",
            &wake,
            1_800_000_000_100,
            "completed-claim",
        )
        .unwrap()
        .is_none());
        assert!(
            read_structured_app_value(&connection, "omni_schedule_delivery_v1:task")
                .unwrap()
                .is_none()
        );
        drop(connection);
        fs::remove_file(path).unwrap();
    }
}

fn is_window_state_key(key: &str) -> bool {
    matches!(
        key,
        "omni_main_view" | "omni_compact_position" | "omni_main_position"
    )
}

fn is_provider_config_key(key: &str) -> bool {
    key == "omni_provider_configs"
}

fn is_model_connection_status_key(key: &str) -> bool {
    key == "omni_model_connection_status"
}

fn is_knowledge_embedding_config_key(key: &str) -> bool {
    key == KNOWLEDGE_EMBEDDING_CONFIG_KEY
}

fn is_knowledge_multimodal_config_key(key: &str) -> bool {
    key == KNOWLEDGE_MULTIMODAL_CONFIG_KEY
}

pub(crate) fn read_simple_table_value(
    connection: &Connection,
    table: &str,
    key: &str,
) -> Result<Option<String>, String> {
    let sql = format!("SELECT value FROM {table} WHERE key = ?1");
    connection
        .query_row(&sql, params![key], |row| row.get(0))
        .optional()
        .map_err(|err| err.to_string())
}

pub(crate) fn write_simple_table_value(
    connection: &Connection,
    table: &str,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let sql = format!(
        r#"
        INSERT INTO {table} (key, value, updated_at)
        VALUES (?1, ?2, ?3)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
        "#
    );

    connection
        .execute(&sql, params![key, value, current_timestamp_ms()])
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn remove_simple_table_value(
    connection: &Connection,
    table: &str,
    key: &str,
) -> Result<(), String> {
    let sql = format!("DELETE FROM {table} WHERE key = ?1");
    connection
        .execute(&sql, params![key])
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn read_provider_configs_value(connection: &Connection) -> Result<Option<String>, String> {
    let mut stmt = connection
        .prepare(
            r#"
            SELECT provider, api_key, base_url, name, protocol, custom_headers_json, custom_models_json
            FROM provider_configs
            ORDER BY provider ASC
            "#,
        )
        .map_err(|err| err.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    if rows.is_empty() {
        return Ok(None);
    }

    let mut result = JsonMap::new();
    for (provider, api_key, base_url, name, protocol, custom_headers_json, custom_models_json) in
        rows
    {
        let mut item = JsonMap::new();
        item.insert("apiKey".into(), JsonValue::String(api_key));
        if let Some(base_url) = base_url {
            item.insert("baseUrl".into(), JsonValue::String(base_url));
        }
        if let Some(name) = name {
            item.insert("name".into(), JsonValue::String(name));
        }
        if let Some(protocol) = protocol {
            item.insert("protocol".into(), JsonValue::String(protocol));
        }
        if let Some(custom_headers_json) = custom_headers_json {
            let parsed = serde_json::from_str::<JsonValue>(&custom_headers_json)
                .unwrap_or(JsonValue::Object(JsonMap::new()));
            if parsed.is_object() {
                item.insert("customHeaders".into(), parsed);
            }
        }
        if let Some(custom_models_json) = custom_models_json {
            let parsed = serde_json::from_str::<JsonValue>(&custom_models_json)
                .unwrap_or(JsonValue::Array(Vec::new()));
            item.insert("customModels".into(), parsed);
        }
        result.insert(provider, JsonValue::Object(item));
    }

    Ok(Some(
        serde_json::to_string(&JsonValue::Object(result)).map_err(|err| err.to_string())?,
    ))
}

fn write_provider_configs_value(connection: &Connection, value: &str) -> Result<(), String> {
    let parsed: JsonMap<String, JsonValue> =
        serde_json::from_str(value).map_err(|err| err.to_string())?;
    let tx = connection
        .unchecked_transaction()
        .map_err(|err| err.to_string())?;
    tx.execute("DELETE FROM provider_configs", [])
        .map_err(|err| err.to_string())?;

    {
        let mut stmt = tx
            .prepare(
                r#"
                INSERT INTO provider_configs (provider, api_key, base_url, name, protocol, custom_headers_json, custom_models_json, updated_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                "#,
            )
            .map_err(|err| err.to_string())?;

        for (provider, item) in parsed {
            let record: DbProviderConfigRecord =
                serde_json::from_value(item).map_err(|err| err.to_string())?;
            stmt.execute(params![
                provider,
                record.api_key,
                record.base_url,
                record.name,
                record.protocol,
                record
                    .custom_headers
                    .filter(JsonValue::is_object)
                    .map(|value| serde_json::to_string(&value))
                    .transpose()
                    .map_err(|err| err.to_string())?,
                record
                    .custom_models
                    .map(|value| serde_json::to_string(&value))
                    .transpose()
                    .map_err(|err| err.to_string())?,
                current_timestamp_ms(),
            ])
            .map_err(|err| err.to_string())?;
        }
    }

    tx.commit().map_err(|err| err.to_string())?;
    Ok(())
}

fn remove_provider_configs_value(connection: &Connection) -> Result<(), String> {
    connection
        .execute("DELETE FROM provider_configs", [])
        .map_err(|err| err.to_string())?;
    Ok(())
}

fn read_model_connection_status_value(connection: &Connection) -> Result<Option<String>, String> {
    let mut stmt = connection
        .prepare("SELECT model_id, connected FROM model_connection_status ORDER BY model_id ASC")
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    if rows.is_empty() {
        return Ok(None);
    }

    let mut result = JsonMap::new();
    for (model_id, connected) in rows {
        result.insert(model_id, JsonValue::Bool(connected));
    }

    Ok(Some(
        serde_json::to_string(&JsonValue::Object(result)).map_err(|err| err.to_string())?,
    ))
}

fn write_model_connection_status_value(connection: &Connection, value: &str) -> Result<(), String> {
    let parsed: HashMap<String, bool> =
        serde_json::from_str(value).map_err(|err| err.to_string())?;
    let tx = connection
        .unchecked_transaction()
        .map_err(|err| err.to_string())?;
    tx.execute("DELETE FROM model_connection_status", [])
        .map_err(|err| err.to_string())?;

    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO model_connection_status (model_id, connected, updated_at) VALUES (?1, ?2, ?3)",
            )
            .map_err(|err| err.to_string())?;

        for (model_id, connected) in parsed {
            stmt.execute(params![
                model_id,
                if connected { 1_i64 } else { 0_i64 },
                current_timestamp_ms()
            ])
            .map_err(|err| err.to_string())?;
        }
    }

    tx.commit().map_err(|err| err.to_string())?;
    Ok(())
}

fn remove_model_connection_status_value(connection: &Connection) -> Result<(), String> {
    connection
        .execute("DELETE FROM model_connection_status", [])
        .map_err(|err| err.to_string())?;
    Ok(())
}

pub(crate) fn read_structured_app_value(
    connection: &Connection,
    key: &str,
) -> Result<Option<String>, String> {
    if is_provider_config_key(key) {
        return read_provider_configs_value(connection);
    }
    if is_model_connection_status_key(key) {
        return read_model_connection_status_value(connection);
    }
    if is_knowledge_embedding_config_key(key) {
        return read_kv(connection, key);
    }
    if is_knowledge_multimodal_config_key(key) {
        return read_kv(connection, key);
    }
    if is_window_state_key(key) {
        return read_simple_table_value(connection, "window_state", key);
    }
    read_simple_table_value(connection, "app_settings", key)
}

pub(crate) fn write_structured_app_value(
    connection: &Connection,
    key: &str,
    value: &str,
) -> Result<(), String> {
    if is_provider_config_key(key) {
        return write_provider_configs_value(connection, value);
    }
    if is_model_connection_status_key(key) {
        return write_model_connection_status_value(connection, value);
    }
    if is_knowledge_embedding_config_key(key) {
        return write_kv(connection, key, value);
    }
    if is_knowledge_multimodal_config_key(key) {
        return write_kv(connection, key, value);
    }
    if is_window_state_key(key) {
        return write_simple_table_value(connection, "window_state", key, value);
    }
    write_simple_table_value(connection, "app_settings", key, value)
}

pub(crate) fn remove_structured_app_value(
    connection: &Connection,
    key: &str,
) -> Result<(), String> {
    if is_provider_config_key(key) {
        return remove_provider_configs_value(connection);
    }
    if is_model_connection_status_key(key) {
        return remove_model_connection_status_value(connection);
    }
    if is_knowledge_embedding_config_key(key) {
        return remove_kv(connection, key);
    }
    if is_knowledge_multimodal_config_key(key) {
        return remove_kv(connection, key);
    }
    if is_window_state_key(key) {
        return remove_simple_table_value(connection, "window_state", key);
    }
    remove_simple_table_value(connection, "app_settings", key)
}

pub(crate) fn has_structured_chat_storage(connection: &Connection) -> Result<bool, String> {
    let project_count: i64 = connection
        .query_row("SELECT COUNT(1) FROM projects", [], |row| row.get(0))
        .map_err(|err| err.to_string())?;
    let session_count: i64 = connection
        .query_row("SELECT COUNT(1) FROM chat_sessions", [], |row| row.get(0))
        .map_err(|err| err.to_string())?;
    Ok(project_count > 0 || session_count > 0)
}

pub(crate) fn load_structured_chat_storage(
    connection: &Connection,
    sessions_root: &Path,
    recovery: &SessionWorkspaceRecovery,
) -> Result<ChatStoragePayload, String> {
    let mut project_stmt = connection
        .prepare(
            r#"
            SELECT id, kind, source_preset_id, title, description, system_prompt, default_model_id, allowed_tool_ids_json, allowed_skill_ids_json, created_at, updated_at, workspace_path
            FROM projects
            ORDER BY created_at ASC, id ASC
            "#,
        )
        .map_err(|err| err.to_string())?;

    let projects = project_stmt
        .query_map([], |row| {
            let allowed_tool_ids_json: String = row.get(7)?;
            let allowed_skill_ids_json: String = row.get(8)?;

            Ok(DbProject {
                id: row.get(0)?,
                kind: row.get(1)?,
                source_preset_id: row.get(2)?,
                title: row.get(3)?,
                description: row.get(4)?,
                workspace_path: row.get(11).unwrap_or_default(),
                system_prompt: row.get(5)?,
                default_model_id: row.get(6)?,
                allowed_tool_ids: serde_json::from_str(&allowed_tool_ids_json).unwrap_or_default(),
                allowed_skill_ids: serde_json::from_str(&allowed_skill_ids_json)
                    .unwrap_or_default(),
                created_at: row.get(9)?,
                updated_at: row.get(10)?,
            })
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    // 项目 id → 会话目录分桶名。读会话文件前据此定位其所在桶（查不到则按无项目兜底）。
    let bucket_by_project: HashMap<String, String> = projects
        .iter()
        .map(|project| {
            (
                project.id.clone(),
                session_bucket_name(&project.id, Some(&project.title)),
            )
        })
        .collect();

    let mut session_stmt = connection
        .prepare(
            r#"
            SELECT id, project_id, title, messages_json, pinned, favorite, created_at, updated_at, usage_json, workspace_path, expert_binding_json
            FROM chat_sessions
            ORDER BY updated_at DESC, created_at DESC, id DESC
            "#,
        )
        .map_err(|err| err.to_string())?;

    let raw_sessions: Vec<(
        String,
        String,
        String,
        String,
        Option<bool>,
        Option<bool>,
        i64,
        i64,
        String,
        String,
        String,
    )> = session_stmt
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get::<_, i64>(4).ok().map(|value| value != 0),
                row.get::<_, i64>(5).ok().map(|value| value != 0),
                row.get(6)?,
                row.get(7)?,
                row.get(8)?,
                row.get::<_, String>(9).unwrap_or_default(),
                row.get::<_, String>(10)
                    .unwrap_or_else(|_| "null".to_string()),
            ))
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())?;

    drop(session_stmt);
    let sessions: Vec<DbChatSession> = raw_sessions
        .into_iter()
        .map(
            |(
                id,
                project_id,
                title,
                messages_json,
                pinned,
                favorite,
                created_at,
                updated_at,
                usage_json,
                workspace_path,
                expert_binding_json,
            )| {
                // 会话目录按项目分桶；项目已删等查不到归属时退化为无项目桶。
                let bucket = bucket_by_project
                    .get(&project_id)
                    .cloned()
                    .unwrap_or_else(|| session_bucket_name(&project_id, None));
                // 消息优先从 JSONL 文件读取；文件缺失时回退旧 messages_json 列
                // （首次从旧版本升级时的迁移路径），并写回文件，之后文件成为权威源。
                let messages = match read_session_messages(sessions_root, &bucket, &id)? {
                    Some(items) => JsonValue::Array(items),
                    None => {
                        let parsed: JsonValue = serde_json::from_str(&messages_json)
                            .unwrap_or(JsonValue::Array(Vec::new()));
                        let _ = write_session_messages(sessions_root, &bucket, &id, &parsed);
                        parsed
                    }
                };
                let usage = serde_json::from_str(&usage_json).unwrap_or(DbChatUsageStats {
                    request_count: 0,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    total_tokens: 0,
                    total_cost_usd: 0.0,
                    last_model: None,
                    last_used_at: None,
                    has_estimated_usage: false,
                });
                let expert_binding =
                    serde_json::from_str::<serde_json::Value>(&expert_binding_json)
                        .ok()
                        .filter(|value| !value.is_null());
                let workspace_path = recovery.restore_existing(connection, &id, workspace_path)?;
                Ok(DbChatSession {
                    id,
                    project_id,
                    title,
                    messages,
                    pinned,
                    favorite,
                    created_at,
                    updated_at,
                    usage,
                    workspace_path,
                    expert_binding,
                })
            },
        )
        .collect::<Result<Vec<_>, String>>()?;

    Ok(ChatStoragePayload {
        projects_json: Some(serde_json::to_string(&projects).map_err(|err| err.to_string())?),
        sessions_json: Some(serde_json::to_string(&sessions).map_err(|err| err.to_string())?),
    })
}

pub(crate) const AGENT_HOST_SESSION_MAP_KEY: &str = "omni_agent_host_sessions_v1";
// session/created can contain imported history. Limit the first record without reading the full transcript.
const MAX_AGENT_HOST_SESSION_CREATED_EVENT_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Deserialize)]
struct AgentHostSessionCreatedEvent {
    seq: u64,
    #[serde(rename = "sessionId")]
    session_id: String,
    #[serde(rename = "type")]
    event_type: String,
    payload: AgentHostSessionCreatedPayload,
}

#[derive(Deserialize)]
struct AgentHostSessionCreatedPayload {
    cwd: String,
}

/// 从只读 Agent Host 首事件恢复旧 Omni 会话的工作目录。
/// 映射值兼容旧版字符串和当前 `{hostSessionId}` 对象格式。
fn read_host_session_workspace(mapped: &JsonValue, agent_host_root: &Path) -> Option<String> {
    let host_session_id = match mapped {
        JsonValue::String(value) => value,
        JsonValue::Object(_) => mapped.get("hostSessionId")?.as_str()?,
        _ => return None,
    };
    if host_session_id.trim().is_empty() {
        return None;
    }

    let digest = sha2::Sha256::digest(host_session_id.as_bytes());
    let path = agent_host_root.join(format!("{digest:x}.jsonl"));
    if !path.is_file() {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let mut first_line = Vec::new();
    let read = std::io::BufReader::new(file)
        .take(MAX_AGENT_HOST_SESSION_CREATED_EVENT_BYTES + 1)
        .read_until(b'\n', &mut first_line)
        .ok()?;
    if read == 0
        || read as u64 > MAX_AGENT_HOST_SESSION_CREATED_EVENT_BYTES
        || first_line.last() != Some(&b'\n')
    {
        return None;
    }

    let event: AgentHostSessionCreatedEvent = serde_json::from_slice(&first_line).ok()?;
    if event.seq != 1
        || event.session_id != host_session_id
        || event.event_type != "session/created"
    {
        return None;
    }
    let cwd = event.payload.cwd.trim();
    let path = Path::new(cwd);
    if cwd.contains('\0') || !path.is_absolute() {
        return None;
    }
    Some(cwd.to_string())
}

/// 只回填空目录字段；已固化的用户路径（包括旧版兜底目录）不会被覆盖。
pub(crate) struct SessionWorkspaceRecovery<'a> {
    agent_host_root: Option<PathBuf>,
    legacy_session_map_json: Option<&'a str>,
    default_workspace_path: Option<String>,
    session_map: OnceCell<JsonMap<String, JsonValue>>,
}

impl<'a> SessionWorkspaceRecovery<'a> {
    #[cfg(test)]
    fn new(agent_host_root: Option<PathBuf>, legacy_session_map_json: Option<&'a str>) -> Self {
        Self::with_default_workspace(agent_host_root, legacy_session_map_json, None)
    }

    pub(crate) fn with_default_workspace(
        agent_host_root: Option<PathBuf>,
        legacy_session_map_json: Option<&'a str>,
        default_workspace_path: Option<String>,
    ) -> Self {
        Self {
            agent_host_root,
            legacy_session_map_json,
            default_workspace_path: default_workspace_path.filter(|path| !path.trim().is_empty()),
            session_map: OnceCell::new(),
        }
    }

    fn historical_path(&self, connection: &Connection, id: &str) -> Result<Option<String>, String> {
        let Some(root) = self.agent_host_root.as_deref() else {
            return Ok(None);
        };
        if self.session_map.get().is_none() {
            let persisted = match read_structured_app_value(connection, AGENT_HOST_SESSION_MAP_KEY)?
            {
                Some(value) => Some(value),
                None => read_kv(connection, AGENT_HOST_SESSION_MAP_KEY)?,
            };
            let parsed = persisted
                .as_deref()
                .or(self.legacy_session_map_json)
                .and_then(|value| serde_json::from_str(value).ok())
                .unwrap_or_default();
            self.session_map.get_or_init(|| parsed);
        }
        Ok(self
            .session_map
            .get()
            .and_then(|map| map.get(id))
            .and_then(|mapped| read_host_session_workspace(mapped, root)))
    }

    fn stored_path(connection: &Connection, id: &str) -> Result<Option<String>, String> {
        connection
            .query_row(
                "SELECT workspace_path FROM chat_sessions WHERE id = ?1",
                [id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map(Option::flatten)
            .map_err(|error| error.to_string())
    }

    fn restore_existing(
        &self,
        connection: &Connection,
        id: &str,
        observed: String,
    ) -> Result<String, String> {
        if !observed.trim().is_empty() {
            return Ok(observed);
        }
        let path = self
            .historical_path(connection, id)?
            .or_else(|| self.default_workspace_path.clone());
        if path.is_none() {
            return Ok(observed);
        }
        let path = path.unwrap();
        let updated = connection.execute(
            "UPDATE chat_sessions SET workspace_path = ?1 WHERE id = ?2 AND COALESCE(workspace_path, '') = ?3",
            params![path, id, observed],
        ).map_err(|error| error.to_string())?;
        if updated == 0 {
            return Ok(Self::stored_path(connection, id)?.unwrap_or(observed));
        }
        Ok(path)
    }

    fn path_for_write(
        &self,
        connection: &Connection,
        session: &DbChatSession,
    ) -> Result<String, String> {
        if !session.workspace_path.trim().is_empty() {
            return Ok(session.workspace_path.clone());
        }
        if let Some(stored) =
            Self::stored_path(connection, &session.id)?.filter(|path| !path.trim().is_empty())
        {
            return Ok(stored);
        }
        Ok(self
            .historical_path(connection, &session.id)?
            .or_else(|| self.default_workspace_path.clone())
            .unwrap_or_default())
    }
}

pub(crate) fn save_structured_chat_storage(
    connection: &Connection,
    projects_json: &str,
    sessions_json: &str,
    sessions_root: &Path,
    recovery: &SessionWorkspaceRecovery,
) -> Result<(), String> {
    let projects: Vec<DbProject> =
        serde_json::from_str(projects_json).map_err(|err| err.to_string())?;
    let sessions: Vec<DbChatSession> =
        serde_json::from_str(sessions_json).map_err(|err| err.to_string())?;

    // 项目 id → 会话目录分桶名。写会话文件与清理幽灵目录都要用它定位所在桶。
    let bucket_by_project: HashMap<String, String> = projects
        .iter()
        .map(|project| {
            (
                project.id.clone(),
                session_bucket_name(&project.id, Some(&project.title)),
            )
        })
        .collect();

    let tx = connection
        .unchecked_transaction()
        .map_err(|err| err.to_string())?;

    // 前端以整个快照为真相源，保存前清理不在快照中的旧记录，
    // 避免 delete_project/delete_chat_session 异步失败或窗口提前关闭导致"幽灵"记录复活。
    tx.execute("DELETE FROM projects WHERE kind != 'basic'", [])
        .map_err(|err| err.to_string())?;

    {
        let mut stmt = tx
            .prepare(
                r#"
                INSERT OR REPLACE INTO projects (
                  id, kind, source_preset_id, title, description, workspace_path, system_prompt, default_model_id,
                  allowed_tool_ids_json, allowed_skill_ids_json, created_at, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                "#,
            )
            .map_err(|err| err.to_string())?;

        for project in projects {
            stmt.execute(params![
                project.id,
                project.kind,
                project.source_preset_id,
                project.title,
                project.description,
                project.workspace_path,
                project.system_prompt,
                project.default_model_id,
                serde_json::to_string(&project.allowed_tool_ids).map_err(|err| err.to_string())?,
                serde_json::to_string(&project.allowed_skill_ids).map_err(|err| err.to_string())?,
                project.created_at,
                project.updated_at,
            ])
            .map_err(|err| err.to_string())?;
        }
    }

    {
        let mut stmt = tx
            .prepare(
                r#"
                INSERT OR REPLACE INTO chat_sessions (
                  id, project_id, title, messages_json, pinned, favorite, created_at, updated_at, usage_json, workspace_path, expert_binding_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                "#,
            )
            .map_err(|err| err.to_string())?;

        for session in &sessions {
            let workspace_path = recovery.path_for_write(&tx, session)?;
            stmt.execute(params![
                session.id,
                session.project_id,
                session.title,
                // 消息实体已迁出到 JSONL 文件，这里仅留占位，避免破坏 NOT NULL 约束。
                "[]",
                if session.pinned.unwrap_or(false) {
                    1_i64
                } else {
                    0_i64
                },
                if session.favorite.unwrap_or(false) {
                    1_i64
                } else {
                    0_i64
                },
                session.created_at,
                session.updated_at,
                serde_json::to_string(&session.usage).map_err(|err| err.to_string())?,
                workspace_path,
                serde_json::to_string(&session.expert_binding).map_err(|err| err.to_string())?,
            ])
            .map_err(|err| err.to_string())?;
        }
    }

    tx.commit().map_err(|err| err.to_string())?;

    // 元数据入库后落会话消息文件（JSONL 事件日志，原子 rename 写入）。
    // helper 内部已持全局锁，这里无需额外加锁。
    let mut incoming: std::collections::HashSet<String> = std::collections::HashSet::new();
    for session in &sessions {
        let bucket = bucket_by_project
            .get(&session.project_id)
            .cloned()
            .unwrap_or_else(|| session_bucket_name(&session.project_id, None));
        write_session_messages(sessions_root, &bucket, &session.id, &session.messages)?;
        incoming.insert(session.id.clone());
    }

    // 清理快照之外的"幽灵"会话：删 SQL 行 + 删其目录。
    // 一并取出 project_id 用于定位分桶（delete_session_dir 内部还会兜底扫描所有桶）。
    let existing: Vec<(String, String)> = {
        let mut stmt = connection
            .prepare("SELECT id, project_id FROM chat_sessions")
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|err| err.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| err.to_string())?;
        rows
    };
    for (id, project_id) in existing {
        if !incoming.contains(&id) {
            connection
                .execute("DELETE FROM chat_sessions WHERE id = ?1", params![id])
                .map_err(|err| err.to_string())?;
            let bucket = bucket_by_project
                .get(&project_id)
                .cloned()
                .unwrap_or_else(|| session_bucket_name(&project_id, None));
            delete_session_dir(sessions_root, &bucket, &id);
        }
    }

    Ok(())
}

/// **窄写**：只 upsert 传入的会话（行 + JSONL），**绝不删除**其他会话。
///
/// 供「非整快照写者」（紧凑窗 follower）使用。它的内存快照不完整：可能缺少另一窗口
/// 新建的会话、也可能残留已被删除的会话 —— 整快照覆盖会把这两类错误原样写进数据库
/// （幽灵复活 / 幽灵清理），所以它只能写自己确实拥有的会话。
pub(crate) fn upsert_chat_sessions(
    connection: &Connection,
    sessions_json: &str,
    sessions_root: &Path,
    recovery: &SessionWorkspaceRecovery,
) -> Result<(), String> {
    let sessions: Vec<DbChatSession> =
        serde_json::from_str(sessions_json).map_err(|err| err.to_string())?;
    if sessions.is_empty() {
        return Ok(());
    }

    let tx = rusqlite::Transaction::new_unchecked(connection, TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;

    {
        let mut stmt = tx
            .prepare(
                r#"
                INSERT OR REPLACE INTO chat_sessions (
                  id, project_id, title, messages_json, pinned, favorite, created_at, updated_at, usage_json, workspace_path, expert_binding_json
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                "#,
            )
            .map_err(|err| err.to_string())?;

        for session in &sessions {
            let workspace_path = recovery.path_for_write(&tx, session)?;
            stmt.execute(params![
                session.id,
                session.project_id,
                session.title,
                // 消息实体已迁出到 JSONL 文件，这里仅留占位，避免破坏 NOT NULL 约束。
                "[]",
                if session.pinned.unwrap_or(false) {
                    1_i64
                } else {
                    0_i64
                },
                if session.favorite.unwrap_or(false) {
                    1_i64
                } else {
                    0_i64
                },
                session.created_at,
                session.updated_at,
                serde_json::to_string(&session.usage).map_err(|err| err.to_string())?,
                workspace_path,
                serde_json::to_string(&session.expert_binding).map_err(|err| err.to_string())?,
            ])
            .map_err(|err| err.to_string())?;
        }
    }

    tx.commit().map_err(|err| err.to_string())?;

    for session in &sessions {
        let bucket = session_bucket_for_project(connection, &session.project_id);
        write_session_messages(sessions_root, &bucket, &session.id, &session.messages)?;
    }

    Ok(())
}

/// 查某项目对应的会话分桶名（项目已删时按 id 兜底）。
fn session_bucket_for_project(connection: &Connection, project_id: &str) -> String {
    if project_id.trim().is_empty() {
        return "_no-project".to_string();
    }
    let title: Option<String> = connection
        .query_row(
            "SELECT title FROM projects WHERE id = ?1",
            params![project_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    session_bucket_name(project_id, title.as_deref())
}

/// 查某会话对应的分桶名（会话不存在时按无项目兜底）。
fn session_bucket_for_id(connection: &Connection, id: &str) -> String {
    let project_id: Option<String> = connection
        .query_row(
            "SELECT project_id FROM chat_sessions WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    match project_id {
        Some(pid) => session_bucket_for_project(connection, &pid),
        None => "_no-project".to_string(),
    }
}

/// 解析某会话的实际目录绝对路径（兼容历史位置）。供前端定位附件快照目录等用途，
/// 使「会话目录长什么样」这一知识只留在 Rust 一侧，前端不自行拼接。
pub(crate) fn resolve_session_dir_for_id(
    connection: &Connection,
    id: &str,
    sessions_root: &Path,
) -> String {
    if id.trim().is_empty() {
        return String::new();
    }
    let bucket = session_bucket_for_id(connection, id);
    find_existing_session_dir(sessions_root, &bucket, id)
        .unwrap_or_else(|| sessions_root.join(&bucket).join(id))
        .to_string_lossy()
        .into_owned()
}

pub(crate) fn delete_chat_session_by_id(
    connection: &Connection,
    id: &str,
    sessions_root: &Path,
) -> Result<(), String> {
    // 先取归属再删行——删行之后就查不到它属于哪个分桶了。
    let bucket = session_bucket_for_id(connection, id);
    connection
        .execute("DELETE FROM chat_sessions WHERE id = ?1", params![id])
        .map_err(|err| err.to_string())?;
    delete_session_dir(sessions_root, &bucket, id);
    Ok(())
}

pub(crate) fn delete_project_by_id(
    connection: &Connection,
    id: &str,
    sessions_root: &Path,
) -> Result<(), String> {
    // 先取分桶名——项目行删除后标题就查不到了（分桶名含标题 slug）。
    let bucket = session_bucket_for_project(connection, id);
    // 默认助手不允许删除；同时清理其所属会话，避免孤儿记录。
    connection
        .execute(
            "DELETE FROM projects WHERE id = ?1 AND kind != 'basic'",
            params![id],
        )
        .map_err(|err| err.to_string())?;
    let orphan_ids: Vec<String> = {
        let mut stmt = connection
            .prepare("SELECT id FROM chat_sessions WHERE project_id = ?1")
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map(params![id], |row| row.get::<_, String>(0))
            .map_err(|err| err.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| err.to_string())?;
        rows
    };
    for orphan_id in orphan_ids {
        connection
            .execute(
                "DELETE FROM chat_sessions WHERE id = ?1",
                params![orphan_id],
            )
            .map_err(|err| err.to_string())?;
        delete_session_dir(sessions_root, &bucket, &orphan_id);
    }
    Ok(())
}

pub(crate) fn load_manifest_storage(
    connection: &Connection,
) -> Result<ManifestStoragePayload, String> {
    let project_presets_json = read_kv(connection, SNAPSHOT_PROJECT_PRESETS_KEY)?;
    let tool_manifests_json = read_kv(connection, SNAPSHOT_TOOL_MANIFESTS_KEY)?;
    let skill_manifests_json = read_kv(connection, SNAPSHOT_SKILL_MANIFESTS_KEY)?;

    Ok(ManifestStoragePayload {
        project_presets_json,
        tool_manifests_json,
        skill_manifests_json,
    })
}

pub(crate) fn save_manifest_storage(
    connection: &Connection,
    project_presets_json: Option<&str>,
    tool_manifests_json: Option<&str>,
    skill_manifests_json: Option<&str>,
) -> Result<(), String> {
    if let Some(value) = project_presets_json {
        write_kv(connection, SNAPSHOT_PROJECT_PRESETS_KEY, value)?;
    }
    if let Some(value) = tool_manifests_json {
        write_kv(connection, SNAPSHOT_TOOL_MANIFESTS_KEY, value)?;
    }
    if let Some(value) = skill_manifests_json {
        write_kv(connection, SNAPSHOT_SKILL_MANIFESTS_KEY, value)?;
    }
    Ok(())
}

pub(crate) fn load_memory_storage(connection: &Connection) -> Result<MemoryStoragePayload, String> {
    let project_memories_json = read_kv(connection, SNAPSHOT_PROJECT_MEMORIES_KEY)?;
    let user_preferences_json = read_kv(connection, SNAPSHOT_USER_PREFERENCES_KEY)?;
    let session_summaries_json = read_kv(connection, SNAPSHOT_SESSION_SUMMARIES_KEY)?;

    Ok(MemoryStoragePayload {
        project_memories_json,
        user_preferences_json,
        session_summaries_json,
    })
}

pub(crate) fn save_memory_storage(
    connection: &Connection,
    project_memories_json: Option<&str>,
    user_preferences_json: Option<&str>,
    session_summaries_json: Option<&str>,
) -> Result<(), String> {
    if let Some(value) = project_memories_json {
        write_kv(connection, SNAPSHOT_PROJECT_MEMORIES_KEY, value)?;
    }
    if let Some(value) = user_preferences_json {
        write_kv(connection, SNAPSHOT_USER_PREFERENCES_KEY, value)?;
    }
    if let Some(value) = session_summaries_json {
        write_kv(connection, SNAPSHOT_SESSION_SUMMARIES_KEY, value)?;
    }
    Ok(())
}

pub(crate) fn load_automation_storage(
    connection: &Connection,
) -> Result<AutomationStoragePayload, String> {
    let scheduled_tasks_json = read_kv(connection, SNAPSHOT_SCHEDULED_TASKS_KEY)?;
    Ok(AutomationStoragePayload {
        scheduled_tasks_json,
    })
}

pub(crate) fn save_automation_storage(
    connection: &Connection,
    scheduled_tasks_json: Option<&str>,
) -> Result<(), String> {
    if let Some(value) = scheduled_tasks_json {
        write_kv(connection, SNAPSHOT_SCHEDULED_TASKS_KEY, value)?;
    }
    Ok(())
}

#[cfg(test)]
mod session_file_tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_root() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir =
            std::env::temp_dir().join(format!("omni_session_test_{}_{}", std::process::id(), n));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建临时目录");
        dir
    }

    fn write_host_created_event(root: &Path, host_session_id: &str, cwd: &str, suffix: &str) {
        fs::create_dir_all(root).expect("创建 Host 临时目录");
        let digest = sha2::Sha256::digest(host_session_id.as_bytes());
        let path = root.join(format!("{digest:x}.jsonl"));
        let event = serde_json::json!({
            "seq": 1,
            "sessionId": host_session_id,
            "type": "session/created",
            "at": 100,
            "payload": { "cwd": cwd, "history": [{"content": "ignored"}] }
        });
        fs::write(path, format!("{event}{suffix}")).expect("写入 Host 首事件");
    }

    #[test]
    fn host_workspace_recovery_supports_legacy_and_current_session_maps() {
        let root = temp_root();
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        write_host_created_event(&root, "host-session", &cwd, "\n{\"later\":true}\n");

        for map in [
            serde_json::json!({ "omni-session": "host-session" }),
            serde_json::json!({ "omni-session": { "hostSessionId": "host-session" } }),
        ] {
            assert_eq!(
                read_host_session_workspace(&map["omni-session"], &root).as_deref(),
                Some(cwd.as_str()),
            );
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn host_workspace_recovery_rejects_unverified_or_incomplete_events() {
        let root = temp_root();
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        write_host_created_event(&root, "host-session", &cwd, "\n");
        let map = serde_json::json!({ "hostSessionId": "host-session" });
        let mismatch_root = temp_root();
        write_host_created_event(&mismatch_root, "different-host-session", &cwd, "\n");
        let mapped_digest = sha2::Sha256::digest(b"host-session");
        let wrong_digest = sha2::Sha256::digest(b"different-host-session");
        fs::copy(
            mismatch_root.join(format!("{wrong_digest:x}.jsonl")),
            root.join(format!("{mapped_digest:x}.jsonl")),
        )
        .expect("覆盖为身份不符的首事件");
        assert_eq!(read_host_session_workspace(&map, &root), None);

        write_host_created_event(&root, "host-session", &cwd, "");
        assert_eq!(read_host_session_workspace(&map, &root), None);

        let relative_root = temp_root();
        write_host_created_event(&relative_root, "host-session", "relative/project", "\n");
        assert_eq!(read_host_session_workspace(&map, &relative_root), None);

        let event_path = root.join(format!("{mapped_digest:x}.jsonl"));
        for event in [
            serde_json::json!({"seq":2,"sessionId":"host-session","type":"session/created","payload":{"cwd":cwd}}),
            serde_json::json!({"seq":1,"sessionId":"host-session","type":"tool/result","payload":{"cwd":cwd}}),
            serde_json::json!({"seq":1,"sessionId":"host-session","type":"session/created","payload":{"cwd":12}}),
        ] {
            fs::write(&event_path, format!("{event}\n")).unwrap();
            assert_eq!(read_host_session_workspace(&map, &root), None);
        }
        fs::write(&event_path, b"{broken-json}\n").unwrap();
        assert_eq!(read_host_session_workspace(&map, &root), None);
        assert_eq!(
            read_host_session_workspace(&serde_json::json!({"hostSessionId":true}), &root),
            None
        );
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&mismatch_root);
        let _ = fs::remove_dir_all(&relative_root);
    }

    #[test]
    fn host_workspace_recovery_bounds_first_record_and_ignores_later_records() {
        let root = temp_root();
        let cwd = root.to_string_lossy().into_owned();
        let digest = sha2::Sha256::digest(b"host-session");
        let path = root.join(format!("{digest:x}.jsonl"));
        let map = serde_json::json!("host-session");
        // Even valid JSON is not accepted once the bounded first record has been exceeded.
        let event = serde_json::json!({"seq":1,"sessionId":"host-session","type":"session/created","payload":{"cwd":cwd,"history":"x".repeat(MAX_AGENT_HOST_SESSION_CREATED_EVENT_BYTES as usize)}});
        fs::write(&path, format!("{event}\n")).unwrap();
        assert_eq!(read_host_session_workspace(&map, &root), None);
        write_host_created_event(&root, "host-session", &cwd, "\n{damaged-tail");
        assert_eq!(read_host_session_workspace(&map, &root), Some(cwd));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn workspace_recovery_uses_durable_mapping_before_browser_mirror() {
        let root = temp_root();
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);"
        ).unwrap();
        let correct_cwd = root.join("correct").to_string_lossy().into_owned();
        let stale_cwd = root.join("stale").to_string_lossy().into_owned();
        write_host_created_event(&root, "correct-host", &correct_cwd, "\n");
        write_host_created_event(&root, "stale-host", &stale_cwd, "\n");
        let browser = r#"{"omni":"stale-host"}"#;
        let correct = r#"{"omni":{"hostSessionId":"correct-host"}}"#;
        write_kv(&connection, AGENT_HOST_SESSION_MAP_KEY, correct).unwrap();
        let recovery = SessionWorkspaceRecovery::new(Some(root.clone()), Some(browser));
        assert_eq!(
            recovery.historical_path(&connection, "omni").unwrap(),
            Some(correct_cwd.clone())
        );
        write_structured_app_value(&connection, AGENT_HOST_SESSION_MAP_KEY, correct).unwrap();
        write_kv(&connection, AGENT_HOST_SESSION_MAP_KEY, browser).unwrap();
        let recovery = SessionWorkspaceRecovery::new(Some(root.clone()), Some(browser));
        assert_eq!(
            recovery.historical_path(&connection, "omni").unwrap(),
            Some(correct_cwd)
        );
        // An explicitly cleared map must not fall through to stale browser state.
        write_structured_app_value(&connection, AGENT_HOST_SESSION_MAP_KEY, "{}").unwrap();
        let recovery = SessionWorkspaceRecovery::new(Some(root.clone()), Some(browser));
        assert_eq!(recovery.historical_path(&connection, "omni").unwrap(), None);
        for invalid in ["not-json", "[]", "null"] {
            write_structured_app_value(&connection, AGENT_HOST_SESSION_MAP_KEY, invalid).unwrap();
            let recovery = SessionWorkspaceRecovery::new(Some(root.clone()), Some(browser));
            assert_eq!(recovery.historical_path(&connection, "omni").unwrap(), None);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn restoring_empty_session_workspace_preserves_user_paths_and_updates_only_empty_rows() {
        let root = temp_root();
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        write_host_created_event(&root, "host-session", &cwd, "\n");
        let connection = Connection::open_in_memory().expect("打开测试数据库");
        connection
            .execute_batch(
                "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);\
                 CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);\
                 CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, workspace_path TEXT NOT NULL);\
                 INSERT INTO chat_sessions (id, workspace_path) VALUES ('empty-session', ''), ('user-session', 'C:/chosen');",
            )
            .expect("创建测试表");
        let map = serde_json::json!({
            "empty-session": { "hostSessionId": "host-session" },
            "user-session": "host-session",
        });
        let map_json = map.to_string();
        let recovery = SessionWorkspaceRecovery::new(Some(root.clone()), Some(&map_json));

        assert_eq!(
            recovery
                .restore_existing(&connection, "empty-session", String::new())
                .expect("回填空目录"),
            cwd,
        );
        assert_eq!(
            recovery
                .restore_existing(&connection, "user-session", String::new())
                .expect("保留用户目录"),
            "C:/chosen",
        );
        let stored: String = connection
            .query_row(
                "SELECT workspace_path FROM chat_sessions WHERE id = 'empty-session'",
                [],
                |row| row.get(0),
            )
            .expect("读取回填目录");
        assert_eq!(stored, cwd);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn empty_workspace_falls_back_to_default_when_no_history_exists() {
        let connection = Connection::open_in_memory().expect("打开测试数据库");
        connection
            .execute_batch(
                "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);\
                 CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);\
                 CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, workspace_path TEXT NOT NULL);\
                 INSERT INTO chat_sessions (id, workspace_path) VALUES ('empty-session', '');",
            )
            .expect("创建测试表");
        let recovery = SessionWorkspaceRecovery::with_default_workspace(
            None,
            None,
            Some("C:/OmniData/default-workspace".into()),
        );

        assert_eq!(
            recovery
                .restore_existing(&connection, "empty-session", String::new())
                .expect("回填默认目录"),
            "C:/OmniData/default-workspace",
        );
        assert_eq!(
            recovery
                .path_for_write(
                    &connection,
                    &DbChatSession {
                        id: "empty-session".into(),
                        project_id: "project".into(),
                        title: "title".into(),
                        messages: serde_json::json!([]),
                        pinned: None,
                        favorite: None,
                        created_at: 1,
                        updated_at: 1,
                        usage: DbChatUsageStats {
                            request_count: 0,
                            prompt_tokens: 0,
                            completion_tokens: 0,
                            total_tokens: 0,
                            total_cost_usd: 0.0,
                            last_model: None,
                            last_used_at: None,
                            has_estimated_usage: false,
                        },
                        workspace_path: String::new(),
                        expert_binding: None,
                    },
                )
                .expect("写入口回填默认目录"),
            "C:/OmniData/default-workspace",
        );
    }

    #[test]
    fn snapshot_import_and_narrow_writes_keep_workspace_recoverable() {
        let root = temp_root();
        let host_root = root.join("agent-host");
        let sessions_root = root.join("chat-sessions");
        fs::create_dir_all(&sessions_root).unwrap();
        let cwd = root.join("历史项目").to_string_lossy().into_owned();
        let explicit = root.join("用户指定").to_string_lossy().into_owned();
        write_host_created_event(&host_root, "initial-host", &cwd, "\n");
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE projects (id TEXT PRIMARY KEY, kind TEXT, source_preset_id TEXT, title TEXT, description TEXT, workspace_path TEXT, system_prompt TEXT, default_model_id TEXT, allowed_tool_ids_json TEXT, allowed_skill_ids_json TEXT, created_at INTEGER, updated_at INTEGER);
             CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, messages_json TEXT NOT NULL, pinned INTEGER NOT NULL, favorite INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, usage_json TEXT NOT NULL, workspace_path TEXT NOT NULL, expert_binding_json TEXT NOT NULL);",
        ).unwrap();
        let snapshot = |id: &str| {
            serde_json::json!({
                "id": id, "projectId": "project", "title": "title", "messages": [{ "role": "user", "content": "unchanged" }],
                "createdAt": 1, "updatedAt": 1,
                "usage": { "requestCount": 0, "promptTokens": 0, "completionTokens": 0, "totalTokens": 0, "totalCostUsd": 0, "hasEstimatedUsage": false }
            })
        };
        let mut user = snapshot("explicit");
        user["workspacePath"] = JsonValue::String(explicit.clone());
        write_kv(&connection, AGENT_HOST_SESSION_MAP_KEY,
            r#"{"initial":"initial-host","late":{"hostSessionId":"late-host"},"explicit":"initial-host"}"#,
        ).unwrap();
        let recovery = SessionWorkspaceRecovery::new(Some(host_root.clone()), None);
        let input = serde_json::json!([snapshot("initial"), snapshot("late"), user]).to_string();

        save_structured_chat_storage(&connection, "[]", &input, &sessions_root, &recovery).unwrap();
        let stored = |id| {
            SessionWorkspaceRecovery::stored_path(&connection, id)
                .unwrap()
                .unwrap()
        };
        assert_eq!(stored("initial"), cwd);
        assert_eq!(stored("explicit"), explicit);
        assert_eq!(stored("late"), "");

        let late_log = host_root.join(format!("{:x}.jsonl", sha2::Sha256::digest(b"late-host")));
        write_host_created_event(&host_root, "late-host", &cwd, "\n");
        let original_log = fs::read(&late_log).unwrap();
        let loaded = load_structured_chat_storage(&connection, &sessions_root, &recovery).unwrap();
        let rows: Vec<DbChatSession> =
            serde_json::from_str(&loaded.sessions_json.unwrap()).unwrap();
        let late = rows.iter().find(|row| row.id == "late").unwrap();
        assert_eq!(late.workspace_path, cwd);
        assert_eq!(late.messages[0]["content"], "unchanged");
        assert_eq!(stored("late"), cwd);
        assert_eq!(fs::read(&late_log).unwrap(), original_log);

        // Simulate reloading an old window's snapshot after the row has been restored.
        let stale = serde_json::json!([snapshot("late"), snapshot("explicit")]).to_string();
        let without_host = SessionWorkspaceRecovery::new(None, None);
        upsert_chat_sessions(&connection, &stale, &sessions_root, &without_host).unwrap();
        assert_eq!(stored("late"), cwd);
        assert_eq!(stored("explicit"), explicit);
        save_structured_chat_storage(&connection, "[]", &input, &sessions_root, &without_host)
            .unwrap();
        assert_eq!(stored("late"), cwd);
        let _ = fs::remove_dir_all(&root);
    }

    /// 测试统一使用的会话分桶名。
    const TB: &str = "test_bucket";

    fn sample_messages() -> JsonValue {
        JsonValue::Array(vec![
            serde_json::json!({"role":"user","content":"你好"}),
            serde_json::json!({"role":"assistant","content":"你好，有什么可以帮你？","reasoning":"我先看看用户想问什么"}),
        ])
    }

    #[test]
    fn write_then_read_roundtrip_preserves_order_and_content() {
        let root = temp_root();
        let msgs = sample_messages();
        write_session_messages(&root, TB, "s1", &msgs).expect("写入应成功");
        let loaded = read_session_messages(&root, TB, "s1")
            .expect("读取应成功")
            .expect("应读到消息");
        assert_eq!(&loaded, msgs.as_array().unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_recovers_from_a_stale_lease_file() {
        let root = temp_root();
        let lock_path = root.join(SESSION_LEASE_FILE);
        fs::write(&lock_path, []).expect("创建遗留锁文件");

        write_session_messages(&root, TB, "stale-lock", &sample_messages())
            .expect("旧版本遗留的空锁文件不应阻止写入");

        assert!(lock_path.exists(), "持久锁文件不应在写入后删除");
        let lease = acquire_cross_process_lease(&root).expect("写入结束后应自动释放文件锁");
        drop(lease);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn failed_session_write_releases_the_file_lock() {
        let root = temp_root();
        let blocked_tmp = root.join(TB).join("failed-write").join("session.jsonl.tmp");
        fs::create_dir_all(&blocked_tmp).expect("创建冲突路径");

        assert!(write_session_messages(&root, TB, "failed-write", &sample_messages()).is_err());
        let lease = acquire_cross_process_lease(&root).expect("写入失败后也应自动释放文件锁");
        drop(lease);

        fs::remove_dir_all(&blocked_tmp).expect("清理冲突路径");
        write_session_messages(&root, TB, "failed-write", &sample_messages())
            .expect("清除冲突后应能重试写入");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_missing_session_returns_none() {
        let root = temp_root();
        assert_eq!(read_session_messages(&root, TB, "nope").unwrap(), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_tolerates_corrupt_lines_and_keeps_valid_ones() {
        let root = temp_root();
        write_session_messages(&root, TB, "s2", &sample_messages()).expect("写入应成功");
        // 模拟崩溃撕裂：追加一行半截/损坏数据 + 一行有效数据
        let path = root.join(TB).join("s2").join("session.jsonl");
        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("打开文件");
        writeln!(f, "{{this is not valid json").expect("追加损坏行");
        writeln!(f, "{{\"role\":\"user\",\"content\":\"追加的有效行\"}}").expect("追加有效行");
        drop(f);

        let loaded = read_session_messages(&root, TB, "s2")
            .expect("读取应成功")
            .expect("应读到");
        // 原始 2 行 + 1 行有效追加 = 3；损坏行被跳过
        assert_eq!(loaded.len(), 3);
        assert_eq!(loaded[2]["content"], "追加的有效行");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn overwrite_replaces_content_not_append() {
        let root = temp_root();
        write_session_messages(&root, TB, "s3", &sample_messages()).expect("写入应成功");
        let replacement = JsonValue::Array(vec![
            serde_json::json!({"role":"system","content":"只有一条"}),
        ]);
        write_session_messages(&root, TB, "s3", &replacement).expect("重写应成功");
        let loaded = read_session_messages(&root, TB, "s3")
            .expect("读取应成功")
            .expect("应读到");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0]["role"], "system");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_includes_format_header_and_read_skips_it() {
        let root = temp_root();
        let msgs = sample_messages();
        write_session_messages(&root, TB, "s5", &msgs).expect("写入应成功");

        // 首行应为格式头，含魔数键与版本号
        let raw =
            fs::read_to_string(root.join(TB).join("s5").join("session.jsonl")).expect("读原文件");
        let first_line = raw.lines().next().expect("应有首行");
        let header: serde_json::Map<String, JsonValue> =
            serde_json::from_str(first_line).expect("头行应为合法 JSON");
        assert_eq!(
            header.get("_omni_session_format").and_then(|v| v.as_u64()),
            Some(1)
        );

        // 读取结果只含消息、不含头行
        let loaded = read_session_messages(&root, TB, "s5")
            .expect("读取应成功")
            .expect("应读到消息");
        assert_eq!(&loaded, msgs.as_array().unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_rejects_header_with_future_format_version() {
        let root = temp_root();
        let dir = root.join(TB).join("s6");
        fs::create_dir_all(&dir).expect("创建目录");
        let mut f = fs::File::create(dir.join("session.jsonl")).expect("创建文件");
        writeln!(
            f,
            "{{\"_omni_session_format\":999,\"compression\":\"none\"}}"
        )
        .expect("写头行");
        writeln!(f, "{{\"role\":\"user\",\"content\":\"x\"}}").expect("写消息行");
        drop(f);

        let result = read_session_messages(&root, TB, "s6");
        assert!(result.is_err(), "未来版本号应被拒绝");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_removes_session_dir() {
        let root = temp_root();
        write_session_messages(&root, TB, "s4", &sample_messages()).expect("写入应成功");
        assert!(read_session_messages(&root, TB, "s4").unwrap().is_some());
        delete_session_dir(&root, TB, "s4");
        assert_eq!(read_session_messages(&root, TB, "s4").unwrap(), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bucket_name_uses_project_title_and_short_id() {
        // 无项目（默认助手/任务会话）归入统一桶
        assert_eq!(session_bucket_name("", None), "_no-project");
        assert_eq!(session_bucket_name("   ", Some("x")), "_no-project");
        // 有项目：标题 slug + id 前 8 位
        assert_eq!(
            session_bucket_name("abc12345-rest-of-id", Some("我的项目")),
            "我的项目_abc12345"
        );
        // 标题为空或含非法字符时退化，且结果不含路径分隔符
        assert_eq!(
            session_bucket_name("abcdefgh", Some("")),
            "project_abcdefgh"
        );
        assert_eq!(
            session_bucket_name("abcdefgh", Some("a/b:c")),
            "a b c_abcdefgh"
        );
    }

    #[test]
    fn legacy_flat_session_dir_is_still_readable() {
        let root = temp_root();
        // 模拟旧版扁平结构：chat-sessions/<id>/session.jsonl
        let legacy = root.join("old1");
        fs::create_dir_all(&legacy).expect("创建旧目录");
        fs::write(
            legacy.join("session.jsonl"),
            "{\"role\":\"user\",\"content\":\"旧\"}\n",
        )
        .expect("写旧文件");

        let loaded = read_session_messages(&root, "proj_abcdefgh", "old1")
            .expect("读取应成功")
            .expect("旧扁平结构应仍可读到");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0]["content"], "旧");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_migrates_legacy_flat_dir_into_bucket() {
        let root = temp_root();
        let legacy = root.join("old2");
        fs::create_dir_all(&legacy).expect("创建旧目录");
        fs::write(legacy.join("session.jsonl"), "{}\n").expect("写旧文件");

        write_session_messages(&root, "proj_abcdefgh", "old2", &sample_messages())
            .expect("写入应成功");

        // 内容落到分桶目录，旧扁平位置被清理，不留两份副本
        assert!(root
            .join("proj_abcdefgh")
            .join("old2")
            .join("session.jsonl")
            .exists());
        assert!(!legacy.exists(), "旧扁平目录应被清理");
        let _ = fs::remove_dir_all(&root);
    }
}
