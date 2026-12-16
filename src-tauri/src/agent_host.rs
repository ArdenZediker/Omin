//! Agent Host process manager and native tool router.
//!
//! The Node SEA sidecar owns the event-sourced agent runtime. This module keeps
//! the sidecar alive, correlates typed Host RPC responses, forwards runtime
//! events to the webview, and executes native tool calls through Omni's existing
//! permission and sandbox-aware command implementations.

use crate::workspace_files;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State};

pub(crate) const EVENT_NAME: &str = "omni-agent-event";
pub(crate) const STATUS_EVENT_NAME: &str = "omni-agent-host-status";
pub(crate) const CLIENT_TOOL_EVENT_NAME: &str = "omni-agent-client-tool-call";
pub(crate) const SCHEDULE_DUE_EVENT_NAME: &str = "omni-agent-schedule-due";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const WORKSPACE_CANCEL_GRACE: Duration = Duration::from_millis(700);

pub(crate) fn session_log_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("agent-host"))
        .map_err(|error| format!("读取应用数据目录失败：{error}"))
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
const SIDECAR_FILE_NAME: &str = "omni-agent-host.exe";
#[cfg(not(windows))]
const SIDECAR_FILE_NAME: &str = "omni-agent-host";

#[derive(Clone, Default)]
pub(crate) struct AgentHostState {
    inner: Arc<AgentHostInner>,
}

impl AgentHostState {
    pub(crate) fn start(&self, app: &AppHandle) -> Result<(), String> {
        self.inner.ensure_started(app)
    }

    pub(crate) fn stop(&self, app: &AppHandle) {
        self.inner.stop(app);
    }
}

#[derive(Default)]
struct AgentHostInner {
    startup: Mutex<()>,
    process: Mutex<Option<AgentHostProcess>>,
    pending: Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>,
    native_calls: Mutex<HashMap<String, NativeCall>>,
    running: AtomicBool,
    ready: AtomicBool,
    generation: std::sync::atomic::AtomicU64,
    binary_path: Mutex<Option<PathBuf>>,
    data_dir: Mutex<Option<PathBuf>>,
}

enum NativeCall {
    Workspace(Arc<AtomicBool>),
    Mcp {
        call_id: String,
        cancelled: Arc<AtomicBool>,
    },
    Client {
        session_id: String,
        cancelling: bool,
    },
}

enum DeliveryResultRoute<'a> {
    Native,
    Client(&'a str),
}

impl NativeCall {
    fn request_cancel(&mut self, id: &str, reason: &str) -> Option<Value> {
        match self {
            Self::Workspace(signal) => {
                signal.store(true, Ordering::SeqCst);
                None
            }
            Self::Mcp { call_id, cancelled } => {
                cancelled.store(true, Ordering::SeqCst);
                let _ = crate::mcp::cancel_mcp_tool(call_id.clone());
                None
            }
            Self::Client {
                session_id,
                cancelling,
            } if !*cancelling => {
                *cancelling = true;
                Some(json!({
                    "kind": "native-tool-cancel", "id": id, "sessionId": session_id, "reason": reason,
                }))
            }
            Self::Client { .. } => None,
        }
    }
}

struct AgentHostProcess {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    #[cfg(windows)]
    _job: AgentHostJob,
}

#[cfg(windows)]
struct AgentHostJob(isize);

#[cfg(windows)]
impl Drop for AgentHostJob {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
fn bind_agent_host_job(child: &Child) -> Result<AgentHostJob, String> {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job == 0 {
            return Err(format!(
                "创建 Agent Host Job Object 失败：GetLastError={}",
                windows_sys::Win32::Foundation::GetLastError()
            ));
        }

        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set_result = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set_result == 0 {
            let error = windows_sys::Win32::Foundation::GetLastError();
            windows_sys::Win32::Foundation::CloseHandle(job);
            return Err(format!(
                "配置 Agent Host Job Object 失败：GetLastError={error}"
            ));
        }

        if AssignProcessToJobObject(job, child.as_raw_handle() as isize) == 0 {
            let error = windows_sys::Win32::Foundation::GetLastError();
            windows_sys::Win32::Foundation::CloseHandle(job);
            return Err(format!(
                "绑定 Agent Host Job Object 失败：GetLastError={error}"
            ));
        }

        Ok(AgentHostJob(job))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentHostStatus {
    running: bool,
    pid: Option<u32>,
    binary_path: Option<String>,
    data_dir: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentHostRequestInput {
    command: String,
    #[serde(default)]
    params: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentHostClientToolResultInput {
    id: String,
    claim_token: String,
    ok: bool,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: Option<Value>,
    #[serde(default)]
    receipt: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentHostClientToolSessionInput {
    session_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentHostClientToolDelivery {
    kind: &'static str,
    id: String,
    tool: String,
    arguments: String,
    session_id: String,
    turn: u32,
    step: u32,
    model_call_id: Option<String>,
}

fn persist_client_tool_delivery(
    connection: &rusqlite::Connection,
    message: &Value,
    client: bool,
) -> Result<(), String> {
    let id = message
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let tool = message
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let arguments = message
        .get("arguments")
        .and_then(Value::as_str)
        .unwrap_or("{}");
    let session_id = message
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let turn = message
        .get("turn")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let step = message
        .get("step")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let model_call_id = message.get("modelCallId").and_then(Value::as_str);
    if id.is_empty() || tool.is_empty() || session_id.is_empty() {
        return Err("客户端工具投递缺少调用身份".into());
    }
    let digest = Sha256::digest(arguments.as_bytes());
    let arguments_sha256 = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let inserted = connection.execute(
        r#"INSERT INTO agent_client_tool_deliveries
           (id, tool, arguments, arguments_sha256, session_id, turn, step, model_call_id, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'dispatching', ?9, ?9)
           ON CONFLICT(id) DO NOTHING"#,
        rusqlite::params![
            id, tool, client.then_some(arguments), arguments_sha256, session_id, turn as i64, step as i64, model_call_id,
            crate::current_timestamp_ms(),
        ],
    ).map_err(|error| error.to_string())?;
    if inserted == 1 {
        Ok(())
    } else {
        Err("工具投递身份已存在".into())
    }
}

fn pending_client_tool_deliveries(
    connection: &rusqlite::Connection,
    inner: &AgentHostInner,
    session_id: &str,
) -> Result<Vec<AgentHostClientToolDelivery>, String> {
    let active_ids = inner
        .native_calls
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .filter_map(|(id, call)| matches!(call, NativeCall::Client { session_id: active_session, cancelling: false } if active_session == session_id).then_some(id.clone()))
        .collect::<std::collections::HashSet<_>>();
    if active_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut statement = connection.prepare(
        "SELECT id, tool, arguments, session_id, turn, step, model_call_id FROM agent_client_tool_deliveries WHERE session_id = ?1 AND status = 'dispatching' AND arguments IS NOT NULL ORDER BY created_at, id",
    ).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([session_id], |row| {
            Ok(AgentHostClientToolDelivery {
                kind: "native-tool-call",
                id: row.get(0)?,
                tool: row.get(1)?,
                arguments: row.get(2)?,
                session_id: row.get(3)?,
                turn: row.get(4)?,
                step: row.get(5)?,
                model_call_id: row.get(6)?,
            })
        })
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map(|deliveries| {
            deliveries
                .into_iter()
                .filter(|delivery| active_ids.contains(&delivery.id))
                .collect()
        })
        .map_err(|error| error.to_string())
}

fn unsettled_client_tool_calls(
    connection: &rusqlite::Connection,
) -> Result<std::collections::BTreeMap<String, Vec<Value>>, String> {
    let mut statement = connection
        .prepare(
            "SELECT session_id, turn, step, model_call_id, tool FROM agent_client_tool_deliveries
             WHERE status IN ('dispatching', 'received', 'result-sent', 'receipt-unverified') AND model_call_id IS NOT NULL",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                json!({
                    "turn": row.get::<_, i64>(1)?, "step": row.get::<_, i64>(2)?,
                    "callId": row.get::<_, String>(3)?, "name": row.get::<_, String>(4)?,
                }),
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut sessions = std::collections::BTreeMap::<String, Vec<Value>>::new();
    for row in rows {
        let (session, call) = row.map_err(|error| error.to_string())?;
        sessions.entry(session).or_default().push(call);
    }
    Ok(sessions)
}

fn apply_cold_tool_receipts(
    connection: &mut rusqlite::Connection,
    session_id: &str,
    requested: &[Value],
    receipts: Option<&[Value]>,
) -> Result<(), String> {
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let missing_status = if receipts.is_some() {
        "outcome-unknown"
    } else {
        "receipt-unverified"
    };
    for call in requested {
        // Scope even the absence of a receipt to this exact request. An
        // unavailable response must not permanently discard a durable receipt.
        let matches_call = |receipt: &&Value| {
            ["turn", "step", "callId", "name"]
                .iter()
                .all(|key| receipt.get(key) == call.get(key))
                && receipt["isError"].is_boolean()
        };
        if let Some(receipt) = receipts.and_then(|rows| rows.iter().find(matches_call)) {
            record_host_tool_result_payload(&transaction, Some(session_id), receipt)?;
        } else {
            transaction.execute(
                "UPDATE agent_client_tool_deliveries SET status = ?6, arguments = NULL, claim_token = NULL, updated_at = ?7
                 WHERE session_id = ?1 AND turn = ?2 AND step = ?3 AND model_call_id = ?4 AND tool = ?5
                 AND status IN ('dispatching', 'received', 'result-sent', 'receipt-unverified')",
                rusqlite::params![session_id, call["turn"].as_i64(), call["step"].as_i64(),
                    call["callId"].as_str(), call["name"].as_str(), missing_status, crate::current_timestamp_ms()],
            ).map_err(|error| error.to_string())?;
        }
    }
    transaction.commit().map_err(|error| error.to_string())
}

fn reconcile_stale_client_tool_deliveries(
    app: &AppHandle,
    inner: &AgentHostInner,
) -> Result<(), String> {
    let sessions = {
        let (_operation, connection) = delivery_connection(app)?;
        unsettled_client_tool_calls(&connection)?
    };
    for (session_id, calls) in sessions {
        for batch in calls.chunks(256) {
            let request_id = format!("delivery-reconcile-{}", uuid::Uuid::new_v4());
            let response = inner.request(
                &request_id,
                "session.tool-receipts",
                Some(json!({ "sessionId": session_id, "calls": batch })),
            );
            let (_operation, mut connection) = delivery_connection(app)?;
            apply_cold_tool_receipts(
                &mut connection,
                &session_id,
                batch,
                response
                    .as_ref()
                    .ok()
                    .and_then(|value| value["receipts"].as_array())
                    .map(Vec::as_slice),
            )?;
            if let Err(error) = response {
                eprintln!("[Omni] 旧工具回执待核对：{error}");
                break;
            }
        }
    }
    let (_operation, connection) = delivery_connection(app)?;
    connection.execute(
        "UPDATE agent_client_tool_deliveries SET status = CASE WHEN model_call_id IS NULL THEN 'outcome-unknown' ELSE 'receipt-unverified' END,
         arguments = NULL, claim_token = NULL, updated_at = ?1 WHERE status IN ('dispatching', 'received', 'result-sent')",
        [crate::current_timestamp_ms()],
    ).map_err(|error| error.to_string())?;
    Ok(())
}

fn claim_client_tool_delivery(
    connection: &rusqlite::Connection,
    id: &str,
) -> Result<Option<String>, String> {
    let token = uuid::Uuid::new_v4().to_string();
    connection.execute(
        "UPDATE agent_client_tool_deliveries SET status = 'received', claim_token = ?2, updated_at = ?3 WHERE id = ?1 AND status = 'dispatching' AND arguments IS NOT NULL",
        rusqlite::params![id, token, crate::current_timestamp_ms()],
    ).map_err(|error| error.to_string())?;
    let claimed = connection.changes() == 1;
    Ok(claimed.then_some(token))
}

fn acknowledge_client_tool_delivery(
    app: &AppHandle,
    inner: &AgentHostInner,
    id: &str,
) -> Result<Option<String>, String> {
    let (_operation, connection) = delivery_connection(app)?;
    let calls = inner
        .native_calls
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if !matches!(
        calls.get(id),
        Some(NativeCall::Client {
            cancelling: false,
            ..
        })
    ) {
        return Ok(None);
    }
    claim_client_tool_delivery(&connection, id)
}

fn settle_client_tool_delivery(
    connection: &rusqlite::Connection,
    id: &str,
    status: &str,
) -> Result<(), String> {
    connection.execute(
        "UPDATE agent_client_tool_deliveries SET status = ?2, arguments = NULL, claim_token = NULL, updated_at = ?3
         WHERE id = ?1 AND (status IN ('dispatching', 'received') OR (status = 'result-sent' AND ?2 <> 'result-sent'))",
        rusqlite::params![id, status, crate::current_timestamp_ms()],
    ).map_err(|error| error.to_string())?;
    Ok(())
}

fn client_tool_delivery_was_claimed(
    connection: &rusqlite::Connection,
    id: &str,
    claim_token: &str,
) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_client_tool_deliveries WHERE id = ?1 AND claim_token = ?2 AND status = 'received')",
            rusqlite::params![id, claim_token],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())
}

fn delivery_connection(
    app: &AppHandle,
) -> Result<
    (
        crate::database::maintenance::OperationGuard,
        rusqlite::Connection,
    ),
    String,
> {
    let operation = crate::database::maintenance::operation()?;
    Ok((operation, crate::open_sqlite_connection(app)?))
}

fn record_delivery_status(app: &AppHandle, id: &str, status: &str) {
    let updated = delivery_connection(app)
        .and_then(|(_operation, connection)| settle_client_tool_delivery(&connection, id, status));
    if let Err(error) = updated {
        eprintln!("[Omni] 无法记录工具投递状态：{error}");
    }
}

fn record_host_tool_result(connection: &rusqlite::Connection, event: &Value) -> Result<(), String> {
    record_host_tool_result_payload(connection, event["sessionId"].as_str(), &event["payload"])
}

fn record_host_tool_result_payload(
    connection: &rusqlite::Connection,
    session_id: Option<&str>,
    payload: &Value,
) -> Result<(), String> {
    let (Some(session_id), Some(turn), Some(step), Some(call_id), Some(tool), Some(is_error)) = (
        session_id,
        payload["turn"].as_i64(),
        payload["step"].as_i64(),
        payload["callId"].as_str(),
        payload["name"].as_str(),
        payload["isError"].as_bool(),
    ) else {
        return Ok(());
    };
    let status = match payload["recovery"].as_str() {
        Some("unknown-outcome") => "outcome-unknown",
        Some("not-dispatched") => "not-dispatched",
        _ if is_error => "failed",
        _ => "completed",
    };
    connection
        .execute(
            "UPDATE agent_client_tool_deliveries SET status = ?6, arguments = NULL, claim_token = NULL, updated_at = ?7 WHERE session_id = ?1 AND turn = ?2 AND step = ?3 AND model_call_id = ?4 AND tool = ?5 AND status IN ('dispatching', 'received', 'result-sent', 'receipt-unverified')",
            rusqlite::params![session_id, turn, step, call_id, tool, status, crate::current_timestamp_ms()],
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn emit_client_tool_call(app: &AppHandle, message: &Value) -> Result<(), String> {
    app.emit(CLIENT_TOOL_EVENT_NAME, message)
        .map_err(|error| format!("发送客户端工具调用失败：{error}"))
}

impl AgentHostInner {
    fn status(&self) -> AgentHostStatus {
        let pid = self
            .process
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .map(|process| process.child.id());
        AgentHostStatus {
            running: self.running.load(Ordering::SeqCst),
            pid,
            binary_path: self
                .binary_path
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            data_dir: self
                .data_dir
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
        }
    }

    fn write(&self, value: &Value) -> Result<(), String> {
        let stdin = {
            let process = self
                .process
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            process
                .as_ref()
                .map(|process| Arc::clone(&process.stdin))
                .ok_or_else(|| "Agent Host 未启动".to_string())?
        };
        let mut writer = stdin.lock().unwrap_or_else(|error| error.into_inner());
        writer
            .write_all(format!("{}\n", value).as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|error| format!("写入 Agent Host 失败：{error}"))
    }

    fn request(&self, id: &str, command: &str, params: Option<Value>) -> Result<Value, String> {
        let (sender, receiver) = mpsc::channel();
        self.pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(id.to_string(), sender);

        let mut message = json!({
            "kind": "request",
            "id": id,
            "command": command,
        });
        if let Some(params) = params {
            message["params"] = params;
        }
        if let Err(error) = self.write(&message) {
            self.pending
                .lock()
                .unwrap_or_else(|inner| inner.into_inner())
                .remove(id);
            return Err(error);
        }

        match receiver.recv_timeout(REQUEST_TIMEOUT) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending
                    .lock()
                    .unwrap_or_else(|inner| inner.into_inner())
                    .remove(id);
                Err(format!("Agent Host 请求超时：{command}"))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(format!("Agent Host 已退出：{command}"))
            }
        }
    }

    fn send_native_result(
        &self,
        app: &AppHandle,
        id: &str,
        result: Result<Value, String>,
        route: DeliveryResultRoute<'_>,
        receipt: Option<&str>,
    ) -> bool {
        // Never hold native_calls while acquiring the database maintenance
        // gate. The MCP plan-gate path acquires them in the opposite order.
        let client_claimed = match route {
            DeliveryResultRoute::Client(token) => delivery_connection(app)
                .and_then(|(_operation, connection)| {
                    client_tool_delivery_was_claimed(&connection, id, token)
                })
                .unwrap_or(false),
            DeliveryResultRoute::Native => false,
        };
        let accepted = {
            let mut calls = self
                .native_calls
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let matches_route = match calls.get(id) {
                // UI-initiated stop can unblock its local approval before the
                // Host cancel frame reaches Rust. The call's route, not frame
                // arrival order, determines who can submit its final result.
                Some(NativeCall::Client { .. }) => client_claimed,
                Some(NativeCall::Workspace(_) | NativeCall::Mcp { .. }) => {
                    matches!(route, DeliveryResultRoute::Native)
                }
                None => false,
            };
            if matches_route {
                calls.remove(id).is_some()
            } else {
                false
            }
        };
        if !accepted {
            return false;
        }
        // A receipt about an unconfirmed outcome wins even when the executor
        // later returned a successful result outside the cancellation window.
        let result = if receipt == Some("unknown-outcome") && result.is_ok() {
            Err("工具执行结果在取消宽限期内未获确认".into())
        } else {
            result
        };
        let mut message = match result {
            Ok(result) => json!({
                "kind": "native-tool-result",
                "id": id,
                "ok": true,
                "result": result,
            }),
            Err(error) => json!({
                "kind": "native-tool-result",
                "id": id,
                "ok": false,
                "error": { "message": error, "code": "NATIVE_TOOL_ERROR" },
            }),
        };
        if let Some(receipt) = receipt.filter(|_| message["ok"] == false) {
            message["receipt"] = json!(receipt);
        }
        if let Err(error) = self.write(&message) {
            eprintln!("[Omni] 回传原生工具结果失败：{error}");
            record_delivery_status(
                app,
                id,
                if receipt == Some("not-dispatched") {
                    "not-dispatched"
                } else {
                    "receipt-unverified"
                },
            );
            return false;
        }
        // The pipe write is only a handoff. A durable Host tool/result event is
        // the trusted receipt that moves result-sent to a terminal status.
        record_delivery_status(app, id, "result-sent");
        true
    }

    fn cancel_native_call(&self, app: &AppHandle, id: &str, reason: &str, abandon: bool) {
        let notify = {
            let mut calls = self
                .native_calls
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let event = calls
                .get_mut(id)
                .and_then(|call| call.request_cancel(id, reason));
            if abandon {
                calls.remove(id);
            }
            event
        };
        if let Some(event) = notify {
            let _ = app.emit(CLIENT_TOOL_EVENT_NAME, event);
        }
        if abandon {
            record_delivery_status(app, id, "outcome-unknown");
        }
    }

    fn fail_pending(&self, app: &AppHandle, reason: &str) {
        let pending = {
            let mut guard = self
                .pending
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            std::mem::take(&mut *guard)
        };
        for sender in pending.into_values() {
            let _ = sender.send(Err(reason.to_string()));
        }
        let native_calls = std::mem::take(
            &mut *self
                .native_calls
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        );
        for (id, mut call) in native_calls {
            if let Some(event) = call.request_cancel(&id, reason) {
                let _ = app.emit(CLIENT_TOOL_EVENT_NAME, event);
            }
            // Keep the row eligible for startup reconciliation. Host may have
            // committed its receipt before the transport went away.
        }
        self.running.store(false, Ordering::SeqCst);
    }

    fn mark_exited(&self, app: &AppHandle, reason: &str, generation: u64) {
        if self.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        self.process
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        self.ready.store(false, Ordering::SeqCst);
        self.fail_pending(app, reason);
        let _ = app.emit(
            STATUS_EVENT_NAME,
            json!({ "running": false, "reason": reason }),
        );
    }

    fn ensure_started(self: &Arc<Self>, app: &AppHandle) -> Result<(), String> {
        let _startup = self
            .startup
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self.ready.load(Ordering::SeqCst) {
            return Ok(());
        }

        if !self.running.load(Ordering::SeqCst) {
            let binary = resolve_sidecar_path()?;
            let data_dir = session_log_root(app)?;
            std::fs::create_dir_all(&data_dir)
                .map_err(|error| format!("创建 Agent Host 数据目录失败：{error}"))?;

            let mut command = Command::new(&binary);
            command
                .arg("--data-dir")
                .arg(&data_dir)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(CREATE_NO_WINDOW);
            }

            let mut child = command.spawn().map_err(|error| {
                format!("启动 Agent Host 失败（{}）：{error}", binary.display())
            })?;
            #[cfg(windows)]
            let job = bind_agent_host_job(&child)?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| "Agent Host stdin 不可用".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "Agent Host stdout 不可用".to_string())?;
            let stderr = child
                .stderr
                .take()
                .ok_or_else(|| "Agent Host stderr 不可用".to_string())?;

            *self
                .binary_path
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(binary);
            *self
                .data_dir
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(data_dir);
            *self
                .process
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(AgentHostProcess {
                child,
                stdin: Arc::new(Mutex::new(stdin)),
                #[cfg(windows)]
                _job: job,
            });
            let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
            self.running.store(true, Ordering::SeqCst);

            spawn_stderr_reader(stderr);
            spawn_stdout_reader(app.clone(), Arc::clone(self), stdout, generation);
            let _ = app.emit(
                STATUS_EVENT_NAME,
                json!({ "running": true, "pid": self.status().pid }),
            );
        }

        let tools_id = format!("native-tools-{}", uuid::Uuid::new_v4());
        self.request(
            &tools_id,
            "tools.configure",
            Some(json!({ "tools": native_tool_descriptors() })),
        )?;
        // Restore credentials before schedules are armed. A due wake must never
        // race ahead of the provider registry restoration on a cold Host start.
        self.rehydrate_persisted_providers(app)?;

        // Reconcile durable receipts before arming schedules. This lookup
        // neither wakes sessions nor replays tools.
        reconcile_stale_client_tool_deliveries(app, self)?;

        let schedule_id = format!("schedule-restore-{}", uuid::Uuid::new_v4());
        self.request(&schedule_id, "schedule.restore", None)?;
        self.ready.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn rehydrate_persisted_providers(&self, app: &AppHandle) -> Result<(), String> {
        let raw = match crate::open_sqlite_connection(app).and_then(|connection| {
            crate::read_structured_app_value(&connection, "omni_provider_configs")
        }) {
            Ok(Some(raw)) => raw,
            Ok(None) => return Ok(()),
            Err(error) => {
                eprintln!("[Omni] Agent Host 无法读取已保存的模型配置：{error}");
                return Err("Agent Host 无法恢复已保存的模型配置".into());
            }
        };

        let requests = match provider_config_requests(&raw) {
            Ok(requests) => requests,
            Err(error) => {
                eprintln!("[Omni] Agent Host 已保存的模型配置格式无效：{error}");
                return Err("Agent Host 已保存的模型配置格式无效".into());
            }
        };
        for (provider, params) in requests {
            let request_id = format!("provider-restore-{}-{}", provider, uuid::Uuid::new_v4());
            if let Err(error) = self.request(&request_id, "provider.configure", Some(params)) {
                // Do not include the request body: it contains the API key.
                eprintln!("[Omni] Agent Host 恢复提供方 {provider} 失败：{error}");
                return Err(format!("Agent Host 无法恢复提供方 {provider}"));
            }
        }
        Ok(())
    }

    fn stop(&self, app: &AppHandle) {
        let _startup = self
            .startup
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        self.ready.store(false, Ordering::SeqCst);
        let shutdown_id = format!("host-shutdown-{}", uuid::Uuid::new_v4());
        let _ = self.request(&shutdown_id, "host.shutdown", None);
        let generation = self.generation.load(Ordering::SeqCst);
        let process = self
            .process
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(mut process) = process {
            let exited = (0..120).any(|_| {
                if process.child.try_wait().ok().flatten().is_some() {
                    true
                } else {
                    thread::sleep(Duration::from_millis(25));
                    false
                }
            });
            if !exited {
                let _ = process.child.kill();
            }
            let _ = process.child.wait();
        }
        self.mark_exited(app, "Agent Host 已停止", generation);
    }
}

fn provider_config_requests(raw: &str) -> Result<Vec<(String, Value)>, String> {
    let configs = serde_json::from_str::<serde_json::Map<String, Value>>(raw)
        .map_err(|error| error.to_string())?;
    let mut requests = Vec::with_capacity(configs.len());
    for (provider, config) in configs {
        let provider = provider.trim().to_string();
        if provider.is_empty() {
            continue;
        }
        let object = config
            .as_object()
            .ok_or_else(|| format!("提供方 {provider} 的配置不是对象"))?;
        let api_key = object
            .get("apiKey")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let protocol = object
            .get("protocol")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| match provider.as_str() {
                "claude" | "gemini" | "ollama" => provider.clone(),
                _ => "openai".to_string(),
            });
        let mut params = json!({
            "provider": provider,
            "apiKey": api_key,
            "protocol": protocol,
        });
        if let Some(base_url) = object.get("baseUrl").and_then(Value::as_str) {
            if !base_url.trim().is_empty() {
                params["baseUrl"] = json!(base_url);
            }
        }
        if let Some(custom_headers) = object.get("customHeaders") {
            if custom_headers.is_object() {
                params["customHeaders"] = custom_headers.clone();
            }
        }
        if let Some(retry_policy) = object.get("retryPolicy") {
            if retry_policy.is_object() {
                params["retryPolicy"] = retry_policy.clone();
            }
        }
        requests.push((provider, params));
    }
    Ok(requests)
}

fn spawn_stderr_reader(stderr: impl std::io::Read + Send + 'static) {
    thread::Builder::new()
        .name("omni-agent-host-stderr".to_string())
        .spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    eprintln!("[agent-host] {line}");
                }
            }
        })
        .ok();
}

fn spawn_stdout_reader(
    app: AppHandle,
    inner: Arc<AgentHostInner>,
    stdout: impl std::io::Read + Send + 'static,
    generation: u64,
) {
    thread::Builder::new()
        .name("omni-agent-host-stdout".to_string())
        .spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(line) if line.trim().is_empty() => {}
                    Ok(line) => match serde_json::from_str::<Value>(&line) {
                        Ok(message) => handle_host_message(&app, &inner, message),
                        Err(error) => {
                            eprintln!("[Omni] Agent Host 输出了无效 JSON：{error}；{line}");
                        }
                    },
                    Err(error) => {
                        inner.mark_exited(
                            &app,
                            &format!("读取 Agent Host 输出失败：{error}"),
                            generation,
                        );
                        return;
                    }
                }
            }
            inner.mark_exited(&app, "Agent Host 输出已关闭", generation);
        })
        .ok();
}

fn handle_host_message(app: &AppHandle, inner: &Arc<AgentHostInner>, mut message: Value) {
    match message.get("kind").and_then(Value::as_str) {
        Some("response") => {
            let Some(id) = message.get("id").and_then(Value::as_str) else {
                return;
            };
            let sender = inner
                .pending
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .remove(id);
            if let Some(sender) = sender {
                let result = if message.get("ok").and_then(Value::as_bool) == Some(true) {
                    Ok(message.get("result").cloned().unwrap_or_else(|| json!({})))
                } else {
                    Err(message
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("Agent Host 请求失败")
                        .to_string())
                };
                let _ = sender.send(result);
            }
        }
        Some("event") => {
            if message.pointer("/event/type").and_then(Value::as_str) == Some("tool/result") {
                let result = delivery_connection(app).and_then(|(_operation, connection)| {
                    record_host_tool_result(&connection, &message["event"])
                });
                if let Err(error) = result {
                    eprintln!("[Omni] 无法按 Host 工具结果核对投递台账：{error}");
                }
            }
            let _ = app.emit(EVENT_NAME, message);
        }
        Some("schedule.due") => {
            let claim = (|| -> Result<Option<Value>, String> {
                let task_id = message
                    .get("taskId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "定时唤醒缺少 taskId".to_string())?;
                let scheduled_at = message
                    .get("scheduledAt")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| "定时唤醒缺少 scheduledAt".to_string())?;
                let slot_key = message
                    .get("slotKey")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "定时唤醒缺少 slotKey".to_string())?;
                let task_fingerprint = message
                    .get("taskFingerprint")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "定时唤醒缺少任务指纹".to_string())?;
                let task_snapshot = message
                    .get("taskSnapshot")
                    .filter(|snapshot| snapshot.get("id").and_then(Value::as_str) == Some(task_id))
                    .filter(|snapshot| {
                        snapshot.get("enabled").and_then(Value::as_bool) == Some(true)
                    })
                    .cloned()
                    .ok_or_else(|| "定时唤醒缺少匹配的冻结任务快照".to_string())?;
                let _operation = crate::database::maintenance::operation()?;
                let mut connection = crate::open_sqlite_connection(app)?;
                let claim_id = uuid::Uuid::new_v4().to_string();
                crate::claim_schedule_delivery_kv(
                    &mut connection,
                    task_id,
                    scheduled_at,
                    slot_key,
                    task_fingerprint,
                    &task_snapshot,
                    SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_err(|error| error.to_string())?
                        .as_millis() as i64,
                    &claim_id,
                )?
                .map(|claim| serde_json::from_str(&claim).map_err(|error| error.to_string()))
                .transpose()
            })();
            match claim {
                Ok(Some(claim)) => {
                    message["claim"] = claim;
                    let _ = app.emit(SCHEDULE_DUE_EVENT_NAME, message);
                }
                Ok(None) => {}
                Err(error) => {
                    eprintln!("[Omni] 定时任务 SQLite 认领失败，将等待 Host 重试：{error}")
                }
            }
        }
        Some("native-tool-call") => {
            dispatch_native_call(app.clone(), inner.clone(), message);
        }
        Some("native-tool-cancel") => {
            if let Some(id) = message.get("id").and_then(Value::as_str) {
                inner.cancel_native_call(
                    app,
                    id,
                    message
                        .get("reason")
                        .and_then(Value::as_str)
                        .unwrap_or("工具已请求停止"),
                    message.get("abandon").and_then(Value::as_bool) == Some(true),
                );
            }
        }
        Some(other) => {
            eprintln!("[Omni] 忽略未知 Agent Host 消息类型：{other}");
        }
        None => {
            eprintln!("[Omni] 忽略缺少 kind 的 Agent Host 消息");
        }
    }
}

fn dispatch_native_call(app: AppHandle, inner: Arc<AgentHostInner>, message: Value) {
    let Some(id) = message
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return;
    };
    let Some(tool) = message
        .get("tool")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        let id = message
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !id.is_empty() {
            let _ = inner.write(&json!({
                "kind": "native-tool-result", "id": id, "ok": false,
                "error": { "message": "原生工具调用缺少 tool", "code": "NATIVE_TOOL_ERROR" },
            }));
        }
        return;
    };
    let arguments = message
        .get("arguments")
        .and_then(Value::as_str)
        .unwrap_or("{}")
        .to_string();
    let session_id = message
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let cancelled = Arc::new(AtomicBool::new(false));
    let workspace_tool = is_native_tool_name(&tool);
    let mcp_tool = parse_mcp_tool_name(&tool);
    let mcp_call_id = id.clone();
    {
        let mut calls = inner
            .native_calls
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if calls.contains_key(&id) {
            return;
        }
        let call = if workspace_tool {
            NativeCall::Workspace(Arc::clone(&cancelled))
        } else if mcp_tool.is_some() {
            NativeCall::Mcp {
                call_id: mcp_call_id.clone(),
                cancelled: Arc::clone(&cancelled),
            }
        } else {
            NativeCall::Client {
                session_id: session_id.clone(),
                cancelling: false,
            }
        };
        calls.insert(id.clone(), call);
    }

    // Every route shares the same delivery ledger. Without this insert a
    // native workspace/MCP result would update zero rows and appear settled
    // only in the Host event log.
    let persisted = delivery_connection(&app).and_then(|(_operation, connection)| {
        persist_client_tool_delivery(&connection, &message, !workspace_tool && mcp_tool.is_none())
    });
    if let Err(error) = persisted {
        eprintln!("[Omni] 工具投递台账写入失败：{error}");
        inner
            .native_calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&id);
        let _ = inner.write(&json!({
            "kind": "native-tool-result", "id": id, "ok": false,
            "receipt": "not-dispatched",
            "error": { "message": "工具投递台账不可用", "code": "DELIVERY_LEDGER_UNAVAILABLE" },
        }));
        return;
    }

    if let Some((connector_id, tool_name)) = mcp_tool {
        tauri::async_runtime::spawn(async move {
            let authorization = {
                let app = app.clone();
                let inner = Arc::clone(&inner);
                let session_id = session_id.clone();
                let connector_id = connector_id.clone();
                let tool = tool.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    authorize_agent_host_mcp_call(&app, &inner, &session_id, &tool, &connector_id)
                })
                .await
            };
            match authorization {
                Ok(Ok(McpAuthorization::NativeReuse)) => {}
                Ok(Ok(McpAuthorization::NativeNotConnected)) => {
                    inner.send_native_result(
                        &app,
                        &id,
                        Err("MCP 服务器未连接，请先在连接器设置中连接。".into()),
                        DeliveryResultRoute::Native,
                        Some("not-dispatched"),
                    );
                    return;
                }
                Ok(Ok(McpAuthorization::ClientPlanGate)) => {
                    // The run's versioned approval state lives in the client.
                    // Keep this call on that executor until Host owns the gate.
                    let delegated = (|| -> Result<bool, String> {
                        let (_operation, connection) = delivery_connection(&app)?;
                        let mut calls = inner
                            .native_calls
                            .lock()
                            .unwrap_or_else(|error| error.into_inner());
                        match calls.get_mut(&id) {
                            Some(call @ NativeCall::Mcp { .. })
                                if !cancelled.load(Ordering::SeqCst) =>
                            {
                                let updated = connection.execute(
                                    "UPDATE agent_client_tool_deliveries SET arguments = ?2 WHERE id = ?1 AND status = 'dispatching' AND arguments IS NULL",
                                    rusqlite::params![id, arguments],
                                ).map_err(|error| error.to_string())?;
                                if updated != 1 {
                                    return Ok(false);
                                }
                                *call = NativeCall::Client {
                                    session_id,
                                    cancelling: false,
                                };
                                Ok(true)
                            }
                            _ => Ok(false),
                        }
                    })();
                    if matches!(delegated, Ok(true)) {
                        if let Err(error) = emit_client_tool_call(&app, &message) {
                            // An emit error does not prove that no listener received it.
                            // Keep the existing claim boundary and let Host timeout settle it.
                            eprintln!("[Omni] 客户端计划审批通知失败，仍可查询投递：{error}");
                        }
                    } else {
                        inner.send_native_result(
                            &app,
                            &id,
                            Err("MCP 调用尚未派发".into()),
                            DeliveryResultRoute::Native,
                            Some("not-dispatched"),
                        );
                    }
                    return;
                }
                Ok(Err(error)) => {
                    inner.send_native_result(
                        &app,
                        &id,
                        Err(error),
                        DeliveryResultRoute::Native,
                        Some("not-dispatched"),
                    );
                    return;
                }
                Err(_) => {
                    inner.send_native_result(
                        &app,
                        &id,
                        Err("MCP 授权核验失败".into()),
                        DeliveryResultRoute::Native,
                        Some("not-dispatched"),
                    );
                    return;
                }
            }
            if cancelled.load(Ordering::SeqCst) {
                inner.send_native_result(
                    &app,
                    &id,
                    Err("MCP 调用尚未派发".into()),
                    DeliveryResultRoute::Native,
                    Some("not-dispatched"),
                );
                return;
            }
            let arguments = match serde_json::from_str::<Value>(&arguments) {
                Ok(arguments) => arguments,
                Err(error) => {
                    inner.send_native_result(
                        &app,
                        &id,
                        Err(format!("MCP 工具参数不是有效 JSON：{error}")),
                        DeliveryResultRoute::Native,
                        None,
                    );
                    return;
                }
            };
            let result = crate::mcp::call_mcp_tool_from_agent_host(
                connector_id,
                tool_name,
                Some(arguments),
                mcp_call_id,
                Arc::clone(&cancelled),
            )
            .await;
            match result {
                Ok(result) => {
                    inner.send_native_result(
                        &app,
                        &id,
                        Ok(json!({
                            "content": result.text,
                            "isError": !result.ok,
                        })),
                        DeliveryResultRoute::Native,
                        None,
                    );
                }
                Err(error) => {
                    let receipt = crate::mcp::native_tool_error_receipt(&error);
                    inner.send_native_result(
                        &app,
                        &id,
                        Err(error),
                        DeliveryResultRoute::Native,
                        receipt,
                    );
                }
            }
        });
        return;
    }

    if !workspace_tool {
        if let Err(error) = emit_client_tool_call(&app, &message) {
            eprintln!("[Omni] 客户端工具通知失败，仍可查询投递：{error}");
        }
        return;
    }

    tauri::async_runtime::spawn(async move {
        let args = match serde_json::from_str::<Value>(&arguments) {
            Ok(args) => args,
            Err(error) => {
                inner.send_native_result(
                    &app,
                    &id,
                    Err(format!("原生工具参数不是有效 JSON：{error}")),
                    DeliveryResultRoute::Native,
                    None,
                );
                return;
            }
        };
        let session_cwd = match native_workspace_cwd(&message) {
            Ok(cwd) => cwd,
            Err(error) => {
                inner.send_native_result(
                    &app,
                    &id,
                    Err(error),
                    DeliveryResultRoute::Native,
                    Some("not-dispatched"),
                );
                return;
            }
        };
        if cancelled.load(Ordering::SeqCst) {
            inner.send_native_result(
                &app,
                &id,
                Err("原生工具尚未派发".into()),
                DeliveryResultRoute::Native,
                Some("not-dispatched"),
            );
            return;
        }
        let started_at = Instant::now();
        let result = run_native_tool(&tool, args, session_cwd, Arc::clone(&cancelled))
            .await
            .map(|value| native_tool_result(&tool, value));
        let receipt =
            workspace_cancel_receipt(cancelled.load(Ordering::SeqCst), started_at.elapsed());
        inner.send_native_result(&app, &id, result, DeliveryResultRoute::Native, receipt);
    });
}

fn parse_mcp_tool_name(tool: &str) -> Option<(String, String)> {
    let rest = tool.strip_prefix("mcp__")?;
    let (connector_id, tool_name) = rest.split_once("__")?;
    if connector_id.is_empty() || tool_name.is_empty() {
        return None;
    }
    Some((connector_id.to_string(), tool_name.to_string()))
}

enum McpAuthorization {
    NativeReuse,
    NativeNotConnected,
    ClientPlanGate,
}

fn authorize_agent_host_mcp_call(
    app: &AppHandle,
    inner: &AgentHostInner,
    session_id: &str,
    tool: &str,
    connector_id: &str,
) -> Result<McpAuthorization, String> {
    let tools = inner.request(
        &format!("mcp-authorize-{}", uuid::Uuid::new_v4()),
        "tools.list",
        Some(json!({ "sessionId": session_id })),
    )?;
    authorize_mcp_tool_catalog(&tools, tool)?;

    let _operation = crate::database::maintenance::operation()?;
    let connection = crate::open_sqlite_connection(app)?;
    let snapshot = crate::read_structured_app_value(&connection, "omni_installed_plugins")?
        .ok_or_else(|| "无法读取连接器信任注册表，已拒绝 MCP 调用。".to_string())?;
    let plugins: Value = serde_json::from_str(&snapshot)
        .map_err(|_| "连接器注册表格式无效，已拒绝 MCP 调用。".to_string())?;
    let entry = plugins
        .get(connector_id)
        .ok_or_else(|| "连接器已卸载，已拒绝 MCP 调用。".to_string())?;
    authorize_mcp_connector_entry(entry)?;
    crate::mcp::connector_launch_from_entry(entry)
        .ok_or_else(|| "连接器缺少有效启动配置，已拒绝 MCP 调用。".to_string())?;
    if mcp_requires_client_plan_gate(&tools) {
        return Ok(McpAuthorization::ClientPlanGate);
    }
    if crate::mcp::has_mcp_connection(connector_id)? {
        Ok(McpAuthorization::NativeReuse)
    } else {
        Ok(McpAuthorization::NativeNotConnected)
    }
}

fn mcp_requires_client_plan_gate(tools: &Value) -> bool {
    tools
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| {
            tools.iter().any(|schema| {
                schema.get("name").and_then(Value::as_str) == Some("submit_plan_for_approval")
            })
        })
}

fn authorize_mcp_tool_catalog(tools: &Value, tool: &str) -> Result<(), String> {
    let configured = tools
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| {
            tools
                .iter()
                .any(|schema| schema.get("name").and_then(Value::as_str) == Some(tool))
        });
    if configured {
        Ok(())
    } else {
        Err("该会话当前工具目录未授权此 MCP 工具，已拒绝派发。".into())
    }
}

fn authorize_mcp_connector_entry(entry: &Value) -> Result<(), String> {
    if crate::mcp::is_enabled_trusted_connector(entry) {
        Ok(())
    } else {
        Err("连接器当前未启用或未获信任，已拒绝 MCP 调用。".into())
    }
}

fn is_native_tool_name(tool: &str) -> bool {
    matches!(tool, "list_files" | "read_file" | "search_files")
}

fn native_workspace_cwd(message: &Value) -> Result<Option<String>, String> {
    let cwd = message["cwd"]
        .as_str()
        .ok_or_else(|| "Agent Host 未提供会话工作目录，已拒绝派发原生文件工具".to_string())?
        .trim();
    Ok((!cwd.is_empty()).then(|| cwd.to_string()))
}

fn workspace_cancel_receipt(
    cancelled: bool,
    elapsed_since_dispatch: Duration,
) -> Option<&'static str> {
    if cancelled && elapsed_since_dispatch > WORKSPACE_CANCEL_GRACE {
        // The caller stopped waiting for this call. A late success could
        // mean the request observed the file, but it cannot prove what
        // actually completed after cancellation.
        // A late cancellation-induced failure has the same problem: it does
        // not prove the underlying read completed or that nothing was read.
        Some("unknown-outcome")
    } else {
        None
    }
}

async fn run_native_tool(
    tool: &str,
    args: Value,
    session_cwd: Option<String>,
    cancelled: Arc<AtomicBool>,
) -> Result<Value, String> {
    match tool {
        "list_files" => {
            let glob = optional_string(&args, "glob")?;
            let limit = optional_usize(&args, "limit")?;
            let result = tauri::async_runtime::spawn_blocking(move || {
                workspace_files::list_files_with_cancel(session_cwd, glob, limit, &cancelled)
            })
            .await
            .map_err(|error| format!("list_files 任务失败：{error}"))??;
            serde_json::to_value(result).map_err(|error| error.to_string())
        }
        "read_file" => {
            let path = required_string(&args, "path")?;
            let max_chars = optional_usize(&args, "maxChars")?;
            let offset_chars = optional_usize(&args, "offsetChars")?;
            let limit_chars = optional_usize(&args, "limitChars")?;
            let result = tauri::async_runtime::spawn_blocking(move || {
                workspace_files::read_file_with_cancel(
                    session_cwd,
                    path,
                    max_chars,
                    offset_chars,
                    limit_chars,
                    &cancelled,
                )
            })
            .await
            .map_err(|error| format!("read_file 任务失败：{error}"))??;
            serde_json::to_value(result).map_err(|error| error.to_string())
        }
        "search_files" => {
            let pattern = required_string(&args, "pattern")?;
            let path = optional_string(&args, "path")?;
            let glob = optional_string(&args, "glob")?;
            let literal = optional_bool(&args, "literal")?;
            let ignore_case = optional_bool(&args, "ignoreCase")?;
            let context = optional_usize(&args, "context")?;
            let limit = optional_usize(&args, "limit")?;
            let result = tauri::async_runtime::spawn_blocking(move || {
                workspace_files::search_files_with_cancel(
                    session_cwd,
                    pattern,
                    path,
                    glob,
                    literal,
                    ignore_case,
                    context,
                    limit,
                    &cancelled,
                )
            })
            .await
            .map_err(|error| format!("search_files 任务失败：{error}"))??;
            serde_json::to_value(result).map_err(|error| error.to_string())
        }
        other => Err(format!("未知原生工具：{other}")),
    }
}

/// Native tools return structured Rust values, while the Agent Host tool
/// contract carries model-facing text. Normalize at the process boundary so
/// arrays/outcomes are never rejected as malformed tool results.
fn native_tool_result(tool: &str, value: Value) -> Value {
    let content = match tool {
        "read_file" => {
            let body = value
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default();
            format!(
                "{body}\n\n[file-meta total={} offset={} returned={} lines={}-{} truncated={}]",
                value
                    .get("total_chars")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                value
                    .get("offset_chars")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                value
                    .get("returned_chars")
                    .and_then(Value::as_u64)
                    .unwrap_or(body.chars().count() as u64),
                value.get("start_line").and_then(Value::as_u64).unwrap_or(1),
                value.get("end_line").and_then(Value::as_u64).unwrap_or(1),
                value
                    .get("truncated")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            )
        }
        "list_files" => {
            let mut lines = Vec::new();
            if let Some(entries) = value.as_array() {
                for entry in entries {
                    let path = entry
                        .get("path")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let is_dir = entry
                        .get("is_dir")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    lines.push(format!("{}{path}", if is_dir { "[dir] " } else { "" }));
                }
            }
            if lines.is_empty() {
                "(no files matched)".to_string()
            } else {
                lines.join("\n")
            }
        }
        "search_files" => {
            let mut lines = Vec::new();
            if let Some(matches) = value.as_array() {
                for item in matches {
                    let path = item.get("path").and_then(Value::as_str).unwrap_or_default();
                    let line = item.get("line_number").and_then(Value::as_u64).unwrap_or(0);
                    let text = item.get("line").and_then(Value::as_str).unwrap_or_default();
                    lines.push(format!("{path}:{line}: {text}"));
                }
            }
            if lines.is_empty() {
                "(no matches)".to_string()
            } else {
                lines.join("\n")
            }
        }
        _ => serde_json::to_string_pretty(&value)
            .unwrap_or_else(|_| "native tool completed without a displayable result".to_string()),
    };

    json!({
        "content": content,
        "isError": false,
    })
}

fn native_tool_descriptors() -> Value {
    json!([
        {
            "name": "list_files",
            "description": "List files in the current project workspace. Relative paths are resolved against the session workspace.",
            "parameters": object_schema(json!({
                "glob": { "type": "string", "description": "Optional glob filter such as **/*.ts." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 2000 }
            }), &[]),
            "parallelSafe": true
        },
        {
            "name": "read_file",
            "description": "Read a UTF-8 text file. Absolute paths are allowed; relative paths are resolved inside the project workspace. Sensitive credential files are blocked.",
            "parameters": object_schema(json!({
                "path": { "type": "string", "description": "Absolute path or path relative to the project workspace." },
                "maxChars": { "type": "integer", "minimum": 1, "maximum": 80000 },
                "offsetChars": { "type": "integer", "minimum": 0 },
                "limitChars": { "type": "integer", "minimum": 1, "maximum": 80000 }
            }), &["path"]),
            "parallelSafe": true
        },
        {
            "name": "search_files",
            "description": "Search text in the current project workspace using ripgrep-compatible path and glob filtering.",
            "parameters": object_schema(json!({
                "pattern": { "type": "string", "description": "Text or regular expression to search for." },
                "path": { "type": "string", "description": "Optional relative path to restrict the search." },
                "glob": { "type": "string", "description": "Optional glob filter." },
                "literal": { "type": "boolean", "description": "Treat pattern as literal text." },
                "ignoreCase": { "type": "boolean" },
                "context": { "type": "integer", "minimum": 0, "maximum": 20 },
                "limit": { "type": "integer", "minimum": 1, "maximum": 1000 }
            }), &["pattern"]),
            "parallelSafe": true
        }
    ])
}

fn object_schema(properties: Value, required: &[&str]) -> Value {
    let mut schema = json!({
        "type": "object",
        "properties": properties,
        "additionalProperties": false
    });
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    schema
}

fn optional_string(args: &Value, key: &str) -> Result<Option<String>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let value = value.trim();
            if value.is_empty() {
                Ok(None)
            } else {
                Ok(Some(value.to_string()))
            }
        }
        Some(_) => Err(format!("参数 {key} 必须是字符串")),
    }
}

fn required_string(args: &Value, key: &str) -> Result<String, String> {
    optional_string(args, key)?.ok_or_else(|| format!("缺少必填参数 {key}"))
}

fn optional_bool(args: &Value, key: &str) -> Result<Option<bool>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(format!("参数 {key} 必须是布尔值")),
    }
}

fn optional_usize(args: &Value, key: &str) -> Result<Option<usize>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(value)) => value
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .map(Some)
            .ok_or_else(|| format!("参数 {key} 必须是非负整数")),
        Some(Value::String(value)) => value
            .parse::<usize>()
            .map(Some)
            .map_err(|_| format!("参数 {key} 必须是非负整数")),
        Some(_) => Err(format!("参数 {key} 必须是非负整数")),
    }
}

fn resolve_sidecar_path() -> Result<PathBuf, String> {
    if let Some(value) = std::env::var_os("OMNI_AGENT_HOST_PATH") {
        let path = PathBuf::from(value);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "OMNI_AGENT_HOST_PATH 指向的文件不存在：{}",
            path.display()
        ));
    }

    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(SIDECAR_FILE_NAME));
        }
    }
    let triple = env!("OMNI_TARGET_TRIPLE");
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(format!(
                "{}{}",
                sidecar_triple_name(triple),
                std::env::consts::EXE_SUFFIX
            )),
    );
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(format!(
                "{}{}",
                sidecar_triple_name(triple),
                std::env::consts::EXE_SUFFIX
            )));
        }
    }

    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            format!(
                "未找到 Agent Host sidecar。请先运行 `pnpm agent-host:build`，或设置 OMNI_AGENT_HOST_PATH。目标平台：{triple}"
            )
        })
}

fn sidecar_triple_name(triple: &str) -> String {
    format!("omni-agent-host-{triple}")
}

/// Client tools persist artifact bodies in the WebView store. Before a success
/// frame reaches the Host event log, keep only identity/reference metadata so
/// durable transcripts never receive generated content.
fn sanitize_client_tool_result_artifacts(mut result: Value) -> Value {
    let Some(artifacts) = result.get_mut("artifacts").and_then(Value::as_array_mut) else {
        return result;
    };

    let sanitized = artifacts
        .iter()
        .filter_map(|artifact| {
            let object = artifact.as_object()?;
            let id = object.get("id")?.as_str()?;
            if id.trim().is_empty() {
                return None;
            }
            let title = object.get("title")?.as_str()?;
            if title.trim().is_empty() {
                return None;
            }
            if !object.get("type").map(Value::is_string).unwrap_or(false) {
                return None;
            }
            let project_id = object
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut sanitized = serde_json::Map::new();
            sanitized.insert("id".into(), Value::String(id.to_string()));
            sanitized.insert("projectId".into(), Value::String(project_id.to_string()));
            sanitized.insert(
                "sessionId".into(),
                object
                    .get("sessionId")
                    .filter(|value| value.is_string())
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            sanitized.insert("type".into(), object.get("type").cloned()?);
            sanitized.insert("title".into(), Value::String(title.to_string()));
            sanitized.insert(
                "path".into(),
                object
                    .get("path")
                    .filter(|value| value.is_string())
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            sanitized.insert(
                "url".into(),
                object
                    .get("url")
                    .filter(|value| value.is_string())
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            sanitized.insert(
                "size".into(),
                object
                    .get("size")
                    .filter(|value| value.is_number())
                    .cloned()
                    .unwrap_or(Value::Null),
            );
            sanitized.insert(
                "createdAt".into(),
                object
                    .get("createdAt")
                    .filter(|value| value.is_i64() || value.is_u64() || value.is_f64())
                    .cloned()
                    .unwrap_or(Value::from(0)),
            );
            Some(Value::Object(sanitized))
        })
        .collect::<Vec<_>>();

    if sanitized.is_empty() {
        if let Some(object) = result.as_object_mut() {
            object.remove("artifacts");
        }
    } else {
        result["artifacts"] = Value::Array(sanitized);
    }
    result
}

#[tauri::command]
pub(crate) async fn agent_host_start(
    app: AppHandle,
    state: State<'_, AgentHostState>,
) -> Result<AgentHostStatus, String> {
    let inner = Arc::clone(&state.inner);
    tauri::async_runtime::spawn_blocking(move || {
        inner.ensure_started(&app)?;
        Ok(inner.status())
    })
    .await
    .map_err(|error| format!("启动 Agent Host 任务失败：{error}"))?
}

#[tauri::command]
pub(crate) async fn agent_host_stop(
    app: AppHandle,
    state: State<'_, AgentHostState>,
) -> Result<(), String> {
    let inner = Arc::clone(&state.inner);
    tauri::async_runtime::spawn_blocking(move || {
        inner.stop(&app);
        Ok(())
    })
    .await
    .map_err(|error| format!("停止 Agent Host 任务失败：{error}"))?
}

#[tauri::command]
pub(crate) fn agent_host_status(state: State<'_, AgentHostState>) -> AgentHostStatus {
    state.inner.status()
}

#[tauri::command]
pub(crate) async fn agent_host_request(
    app: AppHandle,
    state: State<'_, AgentHostState>,
    request: AgentHostRequestInput,
) -> Result<Value, String> {
    let inner = Arc::clone(&state.inner);
    let command = request.command.trim().to_string();
    if command.is_empty() {
        return Err("Agent Host command 不能为空".to_string());
    }
    let params = request.params;
    tauri::async_runtime::spawn_blocking(move || {
        inner.ensure_started(&app)?;
        let id = uuid::Uuid::new_v4().to_string();
        inner.request(&id, &command, params)
    })
    .await
    .map_err(|error| format!("Agent Host 请求任务失败：{error}"))?
}

#[tauri::command]
pub(crate) fn agent_host_client_tool_result(
    app: AppHandle,
    state: State<'_, AgentHostState>,
    input: AgentHostClientToolResultInput,
) -> Result<(), String> {
    let result = if input.ok {
        input
            .result
            .filter(|value| value["content"].is_string())
            .map(sanitize_client_tool_result_artifacts)
            .ok_or_else(|| "客户端工具成功结果缺少 content".to_string())
    } else {
        Err(input
            .error
            .as_ref()
            .and_then(|error| error.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("客户端工具执行失败")
            .to_string())
    };
    let submitted = state.inner.send_native_result(
        &app,
        &input.id,
        result,
        DeliveryResultRoute::Client(&input.claim_token),
        input
            .receipt
            .as_deref()
            .filter(|value| !input.ok && matches!(*value, "not-dispatched" | "unknown-outcome")),
    );
    if !submitted {
        return Err("客户端工具回执未接受：认领无效、调用已结束或 Host 不可用".into());
    }
    Ok(())
}

#[cfg(test)]
mod client_tool_result_tests {
    use super::*;

    #[test]
    fn client_tool_result_keeps_only_content_free_artifact_metadata() {
        let result = sanitize_client_tool_result_artifacts(serde_json::json!({
            "content": "saved",
            "artifacts": [{
                "id": "artifact-1",
                "projectId": "project",
                "sessionId": "session",
                "type": "file",
                "title": "report.md",
                "path": "D:/workspace/report.md",
                "url": null,
                "content": "secret generated body",
                "size": 12,
                "createdAt": 123,
            }],
        }));

        assert_eq!(
            result["artifacts"],
            serde_json::json!([{
                "id": "artifact-1",
                "projectId": "project",
                "sessionId": "session",
                "type": "file",
                "title": "report.md",
                "path": "D:/workspace/report.md",
                "url": null,
                "size": 12,
                "createdAt": 123,
            }])
        );
        assert_eq!(result["content"], "saved");
    }

    #[test]
    fn client_tool_result_drops_invalid_artifacts() {
        let result = sanitize_client_tool_result_artifacts(serde_json::json!({
            "content": "saved",
            "artifacts": [
                {"id": "", "projectId": "project", "type": "file", "title": "", "content": "body"},
                {"id": "valid", "projectId": "project", "type": "file", "title": "report", "content": "body"},
            ],
        }));

        assert_eq!(result["artifacts"].as_array().map(Vec::len), Some(1));
        assert_eq!(result["artifacts"][0]["id"], "valid");
        assert_eq!(result["artifacts"][0]["content"], Value::Null);
    }
}

#[tauri::command]
pub(crate) fn agent_host_client_tool_ack(
    app: AppHandle,
    state: State<'_, AgentHostState>,
    id: String,
) -> Result<Option<String>, String> {
    acknowledge_client_tool_delivery(&app, &state.inner, &id)
}

#[tauri::command]
pub(crate) fn agent_host_client_tool_deliveries(
    app: AppHandle,
    state: State<'_, AgentHostState>,
    input: AgentHostClientToolSessionInput,
) -> Result<Vec<AgentHostClientToolDelivery>, String> {
    let (_operation, connection) = delivery_connection(&app)?;
    pending_client_tool_deliveries(&connection, &state.inner, &input.session_id)
}

pub(crate) fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<AgentHostState>() {
        state.stop(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delivery_test_database() -> rusqlite::Connection {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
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
                  claim_token TEXT,
                  model_call_id TEXT,
                  status TEXT NOT NULL,
                  created_at INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL
                );
                INSERT INTO agent_client_tool_deliveries
                  (id, tool, arguments, arguments_sha256, session_id, turn, step, model_call_id, status, created_at, updated_at)
                VALUES ('delivery-1', 'todo_write', '{}', 'hash', 'session-1', 1, 1, 'model-call-1', 'dispatching', 1, 1);
                "#,
            )
            .unwrap();
        connection
    }

    #[test]
    fn client_delivery_has_a_single_claim_owner_and_rejects_wrong_tokens() {
        let connection = delivery_test_database();
        let owner = claim_client_tool_delivery(&connection, "delivery-1")
            .unwrap()
            .expect("first claimant owns the delivery");
        assert!(claim_client_tool_delivery(&connection, "delivery-1")
            .unwrap()
            .is_none());
        assert!(
            !client_tool_delivery_was_claimed(&connection, "delivery-1", "other-window").unwrap()
        );
        assert!(client_tool_delivery_was_claimed(&connection, "delivery-1", &owner).unwrap());

        settle_client_tool_delivery(&connection, "delivery-1", "result-sent").unwrap();
        record_host_tool_result(
            &connection,
            &json!({
                "sessionId": "session-1",
                "payload": { "turn": 1, "step": 1, "callId": "model-call-1", "name": "todo_write", "isError": false }
            }),
        )
        .unwrap();
        let status = connection
            .query_row(
                "SELECT status FROM agent_client_tool_deliveries WHERE id = 'delivery-1'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert_eq!(status, "completed");
    }

    #[test]
    fn concurrent_webview_claims_across_sqlite_connections_have_one_owner() {
        let path = std::env::temp_dir().join(format!(
            "omni-agent-delivery-claim-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let setup = rusqlite::Connection::open(&path).unwrap();
        setup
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
                  claim_token TEXT,
                  model_call_id TEXT,
                  status TEXT NOT NULL,
                  created_at INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL
                );
                INSERT INTO agent_client_tool_deliveries
                  (id, tool, arguments, arguments_sha256, session_id, turn, step, model_call_id, status, created_at, updated_at)
                VALUES ('delivery-1', 'todo_write', '{}', 'hash', 'session-1', 1, 1, 'model-call-1', 'dispatching', 1, 1);
                "#,
            )
            .unwrap();
        drop(setup);

        let contenders = 8;
        let barrier = Arc::new(std::sync::Barrier::new(contenders));
        let workers = (0..contenders)
            .map(|_| {
                let path = path.clone();
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    let connection = rusqlite::Connection::open(path).unwrap();
                    connection.busy_timeout(Duration::from_secs(5)).unwrap();
                    barrier.wait();
                    claim_client_tool_delivery(&connection, "delivery-1")
                })
            })
            .collect::<Vec<_>>();
        let claims = workers
            .into_iter()
            .map(|worker| worker.join().unwrap().unwrap())
            .collect::<Vec<_>>();

        assert_eq!(claims.iter().filter(|claim| claim.is_some()).count(), 1);
        let winner = claims.into_iter().flatten().next().unwrap();
        let verify = rusqlite::Connection::open(&path).unwrap();
        assert!(client_tool_delivery_was_claimed(&verify, "delivery-1", &winner).unwrap());
        drop(verify);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn unknown_outcome_is_not_overwritten_by_a_late_host_result() {
        let connection = delivery_test_database();
        claim_client_tool_delivery(&connection, "delivery-1")
            .unwrap()
            .expect("claim");
        settle_client_tool_delivery(&connection, "delivery-1", "outcome-unknown").unwrap();
        record_host_tool_result(
            &connection,
            &json!({
                "sessionId": "session-1",
                "payload": { "turn": 1, "step": 1, "callId": "model-call-1", "name": "todo_write", "isError": false }
            }),
        )
        .unwrap();

        let status = connection
            .query_row(
                "SELECT status FROM agent_client_tool_deliveries WHERE id = 'delivery-1'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert_eq!(status, "outcome-unknown");
    }

    #[test]
    fn durable_host_result_is_not_overwritten_by_late_pipe_write_receipt() {
        let connection = delivery_test_database();
        claim_client_tool_delivery(&connection, "delivery-1")
            .unwrap()
            .expect("claim");
        record_host_tool_result(
            &connection,
            &json!({
                "sessionId": "session-1",
                "payload": { "turn": 1, "step": 1, "callId": "model-call-1", "name": "todo_write", "isError": false }
            }),
        ).unwrap();
        settle_client_tool_delivery(&connection, "delivery-1", "result-sent").unwrap();

        let status = connection
            .query_row(
                "SELECT status FROM agent_client_tool_deliveries WHERE id = 'delivery-1'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert_eq!(status, "completed");
    }

    #[test]
    fn startup_stale_settlement_preserves_host_reconciled_terminal_rows() {
        let mut connection = delivery_test_database();
        claim_client_tool_delivery(&connection, "delivery-1")
            .unwrap()
            .expect("claim");
        settle_client_tool_delivery(&connection, "delivery-1", "result-sent").unwrap();
        connection.execute(
            "INSERT INTO agent_client_tool_deliveries
             (id, tool, arguments_sha256, session_id, turn, step, model_call_id, status, created_at, updated_at)
             VALUES ('still-running', 'execute_command', 'hash', 'session-2', 2, 1, 'missing-call', 'received', 2, 2)",
            [],
        ).unwrap();

        apply_cold_tool_receipts(
            &mut connection,
            "session-1",
            &[json!({ "turn": 1, "step": 1, "callId": "model-call-1", "name": "todo_write" })],
            Some(&[json!({ "turn": 1, "step": 1, "callId": "model-call-1", "name": "todo_write", "isError": false })]),
        ).unwrap();
        apply_cold_tool_receipts(
            &mut connection,
            "session-2",
            &[json!({ "turn": 2, "step": 1, "callId": "missing-call", "name": "execute_command" })],
            Some(&[]),
        )
        .unwrap();

        let status = |id: &str| {
            connection
                .query_row(
                    "SELECT status FROM agent_client_tool_deliveries WHERE id = ?1",
                    [id],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
        };
        assert_eq!(status("delivery-1"), "completed");
        assert_eq!(status("still-running"), "outcome-unknown");
    }

    #[test]
    fn unavailable_cold_receipt_query_remains_retryable() {
        let mut connection = delivery_test_database();
        let token = claim_client_tool_delivery(&connection, "delivery-1")
            .unwrap()
            .expect("claim");
        let call = json!({ "turn": 1, "step": 1, "callId": "model-call-1", "name": "todo_write" });
        apply_cold_tool_receipts(
            &mut connection,
            "session-1",
            std::slice::from_ref(&call),
            None,
        )
        .unwrap();
        let calls = unsettled_client_tool_calls(&connection).unwrap();
        assert_eq!(calls.get("session-1"), Some(&vec![call.clone()]));
        let row = connection.query_row(
            "SELECT status, arguments, claim_token FROM agent_client_tool_deliveries WHERE id = 'delivery-1'", [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, Option<String>>(2)?)),
        ).unwrap();
        assert_eq!(row, ("receipt-unverified".into(), None, None));
        assert!(!client_tool_delivery_was_claimed(&connection, "delivery-1", &token).unwrap());
        assert!(claim_client_tool_delivery(&connection, "delivery-1")
            .unwrap()
            .is_none());

        let mut receipt = call.clone();
        receipt["isError"] = json!(false);
        apply_cold_tool_receipts(&mut connection, "session-1", &[call], Some(&[receipt])).unwrap();
        assert!(unsettled_client_tool_calls(&connection).unwrap().is_empty());
        let final_status = connection
            .query_row(
                "SELECT status FROM agent_client_tool_deliveries WHERE id = 'delivery-1'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert_eq!(final_status, "completed");
    }

    #[test]
    fn host_tool_result_classifies_errors_and_recovery_receipts() {
        for (error, recovery, expected) in [
            (true, None, "failed"),
            (true, Some("not-dispatched"), "not-dispatched"),
            (true, Some("unknown-outcome"), "outcome-unknown"),
            (false, None, "completed"),
        ] {
            let connection = delivery_test_database();
            persist_client_tool_delivery(
                &connection,
                &json!({ "id": "native-call", "sessionId": "session-2", "turn": 1, "step": 2,
                    "modelCallId": "model-call-1", "tool": "read_file", "arguments": "{}" }),
                false,
            )
            .unwrap();
            assert!(claim_client_tool_delivery(&connection, "native-call")
                .unwrap()
                .is_none());
            record_host_tool_result(
                &connection,
                &json!({ "sessionId": "session-2",
                    "payload": { "turn": 1, "step": 2, "callId": "model-call-1", "name": "read_file", "isError": error, "recovery": recovery } }),
            ).unwrap();
            // Host can publish the durable event before the writer records the handoff.
            settle_client_tool_delivery(&connection, "native-call", "result-sent").unwrap();
            let status = |id: &str| {
                connection
                    .query_row(
                        "SELECT status FROM agent_client_tool_deliveries WHERE id = ?1",
                        [id],
                        |row| row.get::<_, String>(0),
                    )
                    .unwrap()
            };
            assert_eq!(status("native-call"), expected);
            assert_eq!(status("delivery-1"), "dispatching");
        }
    }

    #[test]
    fn provider_config_requests_restore_only_transient_host_settings() {
        let requests = provider_config_requests(
            r#"{"openai":{"apiKey":"secret","baseUrl":"https://example.test","customHeaders":{"x-tenant":"omni"},"customModels":[{"id":"x"}],"retryPolicy":{"mode":"normal","maxRetries":2}},"ollama":{"apiKey":"","baseUrl":"http://localhost:11434"}}"#,
        )
        .expect("provider config should parse");

        assert_eq!(requests.len(), 2);
        let openai = requests
            .iter()
            .find(|(provider, _)| provider == "openai")
            .map(|(_, params)| params)
            .expect("openai config");
        assert_eq!(openai["apiKey"], "secret");
        assert_eq!(openai["baseUrl"], "https://example.test");
        assert_eq!(openai["protocol"], "openai");
        assert_eq!(openai["customHeaders"]["x-tenant"], "omni");
        assert!(openai.get("customModels").is_none());
        assert_eq!(openai["retryPolicy"]["maxRetries"], 2);

        let ollama = requests
            .iter()
            .find(|(provider, _)| provider == "ollama")
            .map(|(_, params)| params)
            .expect("ollama config");
        assert_eq!(ollama["protocol"], "ollama");
        assert_eq!(ollama["baseUrl"], "http://localhost:11434");
    }

    #[test]
    fn provider_config_requests_reject_malformed_provider_entries() {
        assert!(provider_config_requests(r#"{"openai":true}"#).is_err());
        assert!(provider_config_requests("not json").is_err());
    }

    #[test]
    fn client_cancel_emits_once_and_keeps_session_correlation() {
        let mut call = NativeCall::Client {
            session_id: "host-1".to_string(),
            cancelling: false,
        };
        let first = call
            .request_cancel("bridge-1", "stop requested")
            .expect("first cancel event");
        assert_eq!(first["kind"], "native-tool-cancel");
        assert_eq!(first["id"], "bridge-1");
        assert_eq!(first["sessionId"], "host-1");
        assert_eq!(first["reason"], "stop requested");
        assert!(call.request_cancel("bridge-1", "duplicate").is_none());
    }

    #[test]
    fn workspace_cancel_sets_the_cooperative_signal_without_a_ui_event() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut call = NativeCall::Workspace(Arc::clone(&cancelled));
        assert!(call.request_cancel("bridge-2", "stop").is_none());
        assert!(cancelled.load(Ordering::SeqCst));
    }

    #[test]
    fn mcp_cancel_sets_the_signal_for_calls_still_initializing() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut call = NativeCall::Mcp {
            call_id: "not-registered-yet".to_string(),
            cancelled: Arc::clone(&cancelled),
        };
        assert!(call.request_cancel("host-call", "stop").is_none());
        assert!(cancelled.load(Ordering::SeqCst));
    }

    #[test]
    fn workspace_result_within_cancel_grace_stays_trusted() {
        assert_eq!(
            workspace_cancel_receipt(true, Duration::from_millis(100)),
            None
        );
    }

    #[test]
    fn workspace_late_result_after_cancel_is_unknown_outcome() {
        assert_eq!(
            workspace_cancel_receipt(true, Duration::from_millis(800)),
            Some("unknown-outcome")
        );
        assert_eq!(
            workspace_cancel_receipt(false, Duration::from_millis(800)),
            None
        );
    }

    #[test]
    fn sidecar_names_include_target_triple() {
        assert_eq!(
            sidecar_triple_name("x86_64-pc-windows-msvc"),
            "omni-agent-host-x86_64-pc-windows-msvc"
        );
    }

    #[test]
    fn native_schemas_have_required_fields() {
        let tools = native_tool_descriptors();
        let tools = tools.as_array().expect("tool descriptors");
        assert_eq!(tools.len(), 3);
        let read = tools
            .iter()
            .find(|tool| tool["name"] == "read_file")
            .expect("read_file");
        assert_eq!(read["parameters"]["required"], json!(["path"]));
        let search = tools
            .iter()
            .find(|tool| tool["name"] == "search_files")
            .expect("search_files");
        assert_eq!(search["parameters"]["required"], json!(["pattern"]));
        assert!(tools.iter().all(|tool| !tool["parameters"]["properties"]
            .as_object()
            .unwrap()
            .contains_key("projectPath")));
    }

    #[test]
    fn native_workspace_tools_require_session_workspace_metadata() {
        assert_eq!(
            native_workspace_cwd(&json!({ "cwd": " D:/session " })).unwrap(),
            Some("D:/session".to_string())
        );
        assert_eq!(native_workspace_cwd(&json!({ "cwd": " " })).unwrap(), None);
        assert!(native_workspace_cwd(&json!({})).is_err());
    }

    #[test]
    fn native_tool_results_are_model_readable() {
        let listing = native_tool_result(
            "list_files",
            json!([
                { "path": "src/main.ts", "is_dir": false },
                { "path": "src/app", "is_dir": true }
            ]),
        );
        assert_eq!(listing["isError"], false);
        assert_eq!(listing["content"], "src/main.ts\n[dir] src/app");
    }

    #[test]
    fn client_tools_are_routed_outside_the_native_allowlist() {
        assert!(is_native_tool_name("read_file"));
        assert!(is_native_tool_name("search_files"));
        assert!(!is_native_tool_name("write_file"));
        assert!(!is_native_tool_name("execute_command"));
        assert!(!is_native_tool_name("todo_write"));
        assert!(!is_native_tool_name("mcp__github__search"));
    }

    #[test]
    fn mcp_tool_names_parse_connector_and_tool() {
        assert_eq!(
            parse_mcp_tool_name("mcp__github__search"),
            Some(("github".to_string(), "search".to_string()))
        );
        assert_eq!(
            parse_mcp_tool_name("mcp__server__nested__tool"),
            Some(("server".to_string(), "nested__tool".to_string()))
        );
        assert_eq!(parse_mcp_tool_name("mcp__github"), None);
        assert_eq!(parse_mcp_tool_name("mcp____search"), None);
        assert_eq!(parse_mcp_tool_name("mcp__github__"), None);
    }

    #[test]
    fn mcp_authorization_requires_configured_catalog_entry() {
        let tools = json!({"tools": [{"name": "mcp__github__search"}]});
        authorize_mcp_tool_catalog(&tools, "mcp__github__search").unwrap();
        let error = authorize_mcp_tool_catalog(&tools, "mcp__github__write").unwrap_err();
        assert!(error.contains("未授权"));
    }

    #[test]
    fn mcp_authorization_requires_enabled_trusted_connector() {
        let trusted_connector = json!({
            "enabled": true,
            "manifest": {"kind": "connector"},
            "config": {"trusted": true}
        });
        authorize_mcp_connector_entry(&trusted_connector).unwrap();

        let cases = [
            json!({"enabled": false, "manifest": {"kind": "connector"}, "config": {"trusted": true}}),
            json!({"enabled": true, "manifest": {"kind": "connector"}, "config": {"trusted": false}}),
            json!({"enabled": true, "manifest": {"kind": "skill"}, "config": {"trusted": true}}),
            json!({"enabled": true, "manifest": {"kind": "connector"}}),
        ];
        for entry in cases {
            let error = authorize_mcp_connector_entry(&entry).unwrap_err();
            assert!(error.contains("未启用或未获信任"));
        }
    }

    #[test]
    fn mcp_calls_with_plan_approval_tool_stay_on_the_client_gate() {
        let plan_tools = json!({
            "tools": [
                {"name": "mcp__github__search"},
                {"name": "submit_plan_for_approval"}
            ]
        });
        let ordinary_tools = json!({ "tools": [{"name": "mcp__github__search"}] });
        assert!(mcp_requires_client_plan_gate(&plan_tools));
        assert!(!mcp_requires_client_plan_gate(&ordinary_tools));
    }
}
