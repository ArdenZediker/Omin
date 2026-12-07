//! MCP connector runtime: local stdio (Content-Length framing) and Streamable HTTP.
//! Connector commands are configured by the user and launched without shell expansion.

use serde_json::{json, Value};
use std::collections::{hash_map::Entry, HashMap};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};
use tokio::time::timeout;

const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
const CALL_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const CANCEL_TIMEOUT: Duration = Duration::from_millis(700);
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const NOT_DISPATCHED: &str = "OMNI_MCP_NOT_DISPATCHED";
const OUTCOME_UNKNOWN: &str = "OMNI_MCP_OUTCOME_UNKNOWN";
const DISCONNECTED: &str = "OMNI_MCP_DISCONNECTED";

type SharedConnection = Arc<Connector>;
type CallRegistry = Mutex<HashMap<String, Option<oneshot::Sender<()>>>>;

fn servers() -> &'static Mutex<HashMap<String, SharedConnection>> {
    static SERVERS: OnceLock<Mutex<HashMap<String, SharedConnection>>> = OnceLock::new();
    SERVERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn active_calls() -> &'static CallRegistry {
    static ACTIVE: OnceLock<CallRegistry> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_request_id() -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

struct CallRegistration(String);

impl Drop for CallRegistration {
    fn drop(&mut self) {
        if let Ok(mut calls) = active_calls().lock() {
            calls.remove(&self.0);
        }
    }
}

fn register_call(id: String) -> Result<(CallRegistration, oneshot::Receiver<()>), String> {
    if id.trim().is_empty() || id.len() > 128 {
        return Err("MCP 调用 ID 无效".into());
    }
    let mut calls = active_calls().lock().map_err(|_| "MCP 调用登记锁失败")?;
    match calls.entry(id.clone()) {
        Entry::Occupied(_) => Err("MCP 调用 ID 重复".into()),
        Entry::Vacant(entry) => {
            let (send, receive) = oneshot::channel();
            entry.insert(Some(send));
            Ok((CallRegistration(id), receive))
        }
    }
}

#[tauri::command]
pub fn cancel_mcp_tool(call_id: String) -> Result<bool, String> {
    let mut calls = active_calls().lock().map_err(|_| "MCP 调用登记锁失败")?;
    Ok(calls
        .get_mut(&call_id)
        .and_then(Option::take)
        .is_some_and(|sender| sender.send(()).is_ok()))
}

struct Connector {
    connection: AsyncMutex<McpConnection>,
    // A watch receiver is durable for both active calls and callers still waiting for the lock.
    closed: tokio::sync::watch::Sender<bool>,
}

impl Connector {
    fn new(connection: McpConnection) -> Self {
        Self {
            connection: AsyncMutex::new(connection),
            closed: tokio::sync::watch::channel(false).0,
        }
    }
}

struct StdioTransport {
    stdin: Box<dyn AsyncWrite + Unpin + Send>,
    responses: mpsc::Receiver<Result<Value, String>>,
    reader: tokio::task::JoinHandle<()>,
    // Own the process for the life of the transport. Tests can supply in-memory pipes.
    _process: Option<StdioProcess>,
    stderr_lines: Arc<Mutex<Vec<String>>>,
}

struct StdioProcess {
    child: Child,
    stderr: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for StdioProcess {
    fn drop(&mut self) {
        if let Some(task) = &self.stderr {
            task.abort();
        }
        let _ = self.child.start_kill();
    }
}

impl Drop for StdioTransport {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

struct HttpTransport {
    client: reqwest::Client,
    url: String,
    headers: HashMap<String, String>,
    session_id: Option<String>,
}

impl HttpTransport {
    async fn post(&self, message: &Value) -> Result<reqwest::Response, String> {
        let mut request = self
            .client
            .post(&self.url)
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            )
            .header(reqwest::header::CONTENT_TYPE, "application/json");
        for (name, value) in &self.headers {
            request = request.header(name, value);
        }
        if let Some(id) = &self.session_id {
            request = request.header("Mcp-Session-Id", id);
        }
        let response = request
            .json(message)
            .send()
            .await
            .map_err(|error| format!("MCP HTTP 请求失败: {error}"))?;
        if !response.status().is_success() {
            return Err(format!("MCP HTTP 请求失败: HTTP {}", response.status()));
        }
        Ok(response)
    }

    async fn request(&mut self, message: &Value, id: u64) -> Result<Value, String> {
        let mut response = self.post(message).await?;
        if let Some(sid) = response
            .headers()
            .get("Mcp-Session-Id")
            .and_then(|value| value.to_str().ok())
        {
            self.session_id = Some(sid.to_string());
        }
        if response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|mime| mime.to_ascii_lowercase().starts_with("text/event-stream"))
        {
            return read_sse_response(&mut response, id).await;
        }
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| format!("读取 MCP HTTP 响应失败: {error}"))?
        {
            if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err("MCP HTTP 响应过大".into());
            }
            body.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&body)
            .map_err(|error| format!("MCP HTTP 响应解析失败: {error}"))?;
        if value.get("id").and_then(Value::as_u64) != Some(id) {
            return Err("MCP HTTP 响应 ID 缺失或不匹配".into());
        }
        Ok(value)
    }
}

enum Transport {
    Stdio(StdioTransport),
    Http(HttpTransport),
    // An interrupted frame write can leave a corrupt byte stream. Never reuse it.
    Invalid,
}

impl Transport {
    async fn notify(&mut self, message: &Value) -> Result<(), String> {
        match self {
            Self::Stdio(transport) => write_stdio_frame(&mut transport.stdin, message).await,
            Self::Http(transport) => transport.post(message).await.map(|_| ()),
            Self::Invalid => Err("MCP 连接已关闭，请重新连接".into()),
        }
    }

    async fn request(&mut self, message: &Value, id: u64) -> Result<Value, String> {
        match self {
            Self::Stdio(transport) => {
                write_stdio_frame(&mut transport.stdin, message).await?;
                read_stdio_response(&mut transport.responses, id).await
            }
            Self::Http(transport) => transport.request(message, id).await,
            Self::Invalid => Err("MCP 连接已关闭，请重新连接".into()),
        }
    }

    fn stderr_tail(&self) -> Vec<String> {
        match self {
            Self::Stdio(transport) => transport
                .stderr_lines
                .lock()
                .map(|lines| lines.clone())
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }

    async fn notify_cancel(&mut self, id: u64, reason: &str) {
        let message = json!({
            "jsonrpc": "2.0", "method": "notifications/cancelled",
            "params": { "requestId": id, "reason": reason },
        });
        let notice = timeout(CANCEL_TIMEOUT, self.notify(&message)).await;
        if !matches!(notice, Ok(Ok(()))) && matches!(self, Self::Stdio(_)) {
            *self = Self::Invalid;
        }
    }

    async fn call<F: std::future::Future<Output = &'static str>>(
        &mut self,
        params: Value,
        stop: F,
    ) -> Result<Value, String> {
        let id = next_request_id();
        let message = request_message("tools/call", params, id);
        let deadline = tokio::time::sleep(CALL_TIMEOUT);
        let stop = async {
            tokio::select! {
                biased;
                reason = stop => reason,
                _ = deadline => "Omni tool response timed out",
            }
        };
        tokio::pin!(stop);
        // Observe an already pending cancellation before polling either transport.
        tokio::select! {
            biased;
            _ = &mut stop => return Err(NOT_DISPATCHED.into()),
            _ = std::future::ready(()) => {},
        }
        let reply = match self {
            Self::Stdio(transport) => {
                // If stop wins during a potentially partial write, discard the connection.
                let mut write_started = false;
                let sent = tokio::select! {
                    biased;
                    reason = &mut stop => Err(reason.to_string()),
                    sent = async {
                        write_started = true;
                        write_stdio_frame(&mut transport.stdin, &message).await
                    } => sent,
                };
                if let Err(error) = sent {
                    if !write_started {
                        return Err(NOT_DISPATCHED.into());
                    }
                    *self = Self::Invalid;
                    return Err(unknown(&error));
                }
                tokio::select! {
                    biased;
                    reply = read_stdio_response(&mut transport.responses, id) => Ok(reply),
                    reason = &mut stop => Err(reason),
                }
            }
            Self::Http(transport) => {
                tokio::select! {
                    biased;
                    reply = transport.request(&message, id) => Ok(reply),
                    reason = &mut stop => Err(reason),
                }
            }
            Self::Invalid => return Err("MCP 连接已关闭，请重新连接".into()),
        };
        match reply {
            Ok(Ok(value)) => {
                if value.get("result").is_none() && value.get("error").is_none() {
                    return Err(unknown("MCP 工具响应缺少 result 或 error"));
                }
                response_result("tools/call", value)
            }
            Ok(Err(error)) => {
                if matches!(self, Self::Stdio(_)) {
                    *self = Self::Invalid;
                }
                Err(unknown(&error))
            }
            Err(reason) => {
                // JSON-RPC notification delivery is not proof of remote cancellation.
                self.notify_cancel(id, reason).await;
                Err(unknown(reason))
            }
        }
    }
}

fn unknown(detail: &str) -> String {
    format!("{OUTCOME_UNKNOWN}: {detail}")
}

async fn write_stdio_frame(
    writer: &mut (impl AsyncWrite + Unpin),
    message: &Value,
) -> Result<(), String> {
    let body = serde_json::to_vec(message).map_err(|error| error.to_string())?;
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    writer
        .write_all(header.as_bytes())
        .await
        .map_err(|error| format!("MCP 帧头写入失败: {error}"))?;
    writer
        .write_all(&body)
        .await
        .map_err(|error| format!("MCP 帧体写入失败: {error}"))?;
    writer
        .flush()
        .await
        .map_err(|error| format!("MCP 帧写入失败: {error}"))
}

async fn read_stdio_message(reader: &mut (impl AsyncRead + Unpin)) -> Result<Value, String> {
    let mut header = Vec::new();
    loop {
        header.push(
            reader
                .read_u8()
                .await
                .map_err(|error| format!("读取 MCP 响应头失败: {error}"))?,
        );
        if header.ends_with(b"\r\n\r\n") {
            break;
        }
        if header.len() >= 8192 {
            return Err("MCP 响应头过长".into());
        }
    }
    let header = std::str::from_utf8(&header).map_err(|_| "MCP 响应头不是 UTF-8")?;
    let length = header
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .ok_or("MCP 响应缺少有效 Content-Length")?;
    if length > MAX_RESPONSE_BYTES {
        return Err("MCP 响应体过大".into());
    }
    let mut data = vec![0; length];
    reader
        .read_exact(&mut data)
        .await
        .map_err(|error| format!("读取 MCP 响应体失败: {error}"))?;
    serde_json::from_slice(&data).map_err(|error| format!("MCP 响应 JSON 解析失败: {error}"))
}

fn read_stdio_frames(
    mut reader: impl AsyncRead + Unpin + Send + 'static,
) -> (
    mpsc::Receiver<Result<Value, String>>,
    tokio::task::JoinHandle<()>,
) {
    let (send, receive) = mpsc::channel(8);
    let task = tokio::spawn(async move {
        loop {
            let frame = read_stdio_message(&mut reader).await;
            let terminal = frame.is_err();
            if frame.as_ref().is_ok_and(|value| value.get("id").is_none()) {
                continue;
            }
            if send.send(frame).await.is_err() || terminal {
                break;
            }
        }
    });
    (receive, task)
}

async fn read_stdio_response(
    responses: &mut mpsc::Receiver<Result<Value, String>>,
    id: u64,
) -> Result<Value, String> {
    while let Some(value) = responses.recv().await {
        let value = value?;
        if value.get("id").and_then(Value::as_u64) == Some(id) {
            return Ok(value);
        }
        // A server can complete a cancelled request late; it cannot satisfy another call.
    }
    Err("MCP stdio 连接已关闭".into())
}

#[derive(Default)]
struct SseParser {
    line: Vec<u8>,
    data: Vec<u8>,
}

impl SseParser {
    fn push(&mut self, chunk: &[u8], id: u64) -> Result<Option<Value>, String> {
        for &byte in chunk {
            if byte != b'\n' {
                if self.line.len() >= MAX_RESPONSE_BYTES {
                    return Err("MCP SSE 行过长".into());
                }
                self.line.push(byte);
                continue;
            }
            let line = self.line.strip_suffix(b"\r").unwrap_or(&self.line);
            if line.is_empty() {
                let value = serde_json::from_slice::<Value>(&self.data).ok();
                self.data.clear();
                if value
                    .as_ref()
                    .and_then(|value| value.get("id"))
                    .and_then(Value::as_u64)
                    == Some(id)
                {
                    return Ok(value);
                }
            } else if let Some(data) = line.strip_prefix(b"data:") {
                let data = data.strip_prefix(b" ").unwrap_or(data);
                if self.data.len() + data.len() + 1 > MAX_RESPONSE_BYTES {
                    return Err("MCP SSE 事件过大".into());
                }
                self.data.extend_from_slice(data);
                self.data.push(b'\n');
            }
            self.line.clear();
        }
        Ok(None)
    }
}

async fn read_sse_response(response: &mut reqwest::Response, id: u64) -> Result<Value, String> {
    let mut parser = SseParser::default();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取 MCP SSE 失败: {error}"))?
    {
        if let Some(value) = parser.push(&chunk, id)? {
            return Ok(value);
        }
    }
    Err("MCP SSE 流结束但未收到匹配的响应".into())
}

struct McpConnection {
    transport: Transport,
    server_info: Value,
}

fn request_message(method: &str, params: Value, id: u64) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

fn response_result(method: &str, mut value: Value) -> Result<Value, String> {
    if let Some(error) = value.get("error") {
        return Err(format!("MCP {method} 失败: {error}"));
    }
    Ok(value
        .get_mut("result")
        .map(Value::take)
        .unwrap_or(json!({})))
}

impl McpConnection {
    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = next_request_id();
        let message = request_message(method, params, id);
        let response = timeout(CONTROL_TIMEOUT, self.transport.request(&message, id)).await;
        match response {
            Ok(Ok(result)) => response_result(method, result),
            result => {
                if matches!(self.transport, Transport::Stdio(_)) {
                    self.transport = Transport::Invalid;
                }
                result.unwrap_or_else(|_| Err(format!("MCP {method} 请求超时")))
            }
        }
    }

    async fn initialize(&mut self) -> Result<(), String> {
        let result = self
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2024-11-05", "capabilities": {},
                    "clientInfo": { "name": "omni", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await?;
        self.server_info = result;
        let initialized = timeout(
            CONTROL_TIMEOUT,
            self.transport.notify(&json!({
                "jsonrpc": "2.0", "method": "notifications/initialized", "params": {}
            })),
        )
        .await;
        // An HTTP server may ignore this notification. A failed stdio write can corrupt framing.
        if !matches!(initialized, Ok(Ok(()))) && matches!(self.transport, Transport::Stdio(_)) {
            return Err("MCP stdio 初始化通知未能完整发送".into());
        }
        Ok(())
    }

    async fn list_tools(&mut self) -> Result<Vec<McpToolInfo>, String> {
        let result = self.request("tools/list", json!({})).await?;
        Ok(result
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|item| McpToolInfo {
                name: item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                description: item
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                input_schema: item.get("inputSchema").cloned().unwrap_or(json!({})),
            })
            .collect())
    }

    async fn info(&mut self, id: String) -> Result<McpServerInfo, String> {
        Ok(McpServerInfo {
            id,
            server_info: self.server_info.clone(),
            capabilities: json!({}),
            tools: self.list_tools().await?,
            stderr_tail: self.transport.stderr_tail(),
        })
    }
}

#[derive(serde::Serialize, Clone)]
pub struct McpServerInfo {
    pub id: String,
    pub server_info: Value,
    pub capabilities: Value,
    pub tools: Vec<McpToolInfo>,
    pub stderr_tail: Vec<String>,
}

#[derive(serde::Serialize, Clone)]
pub struct McpToolInfo {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(serde::Serialize)]
pub struct McpToolResult {
    pub ok: bool,
    pub text: String,
    pub error: Option<String>,
}

fn spawn_stdio(
    command: &str,
    args: Vec<String>,
    env: HashMap<String, String>,
) -> Result<Transport, String> {
    let mut child = Command::new(command)
        .args(args)
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            format!("启动 MCP 服务器失败（{command}）: {error}。请确认命令可执行，或改用绝对路径")
        })?;
    let stdin = child.stdin.take().ok_or("MCP stdin 未打开")?;
    let stdout = child.stdout.take().ok_or("MCP stdout 未打开")?;
    let (responses, reader) = read_stdio_frames(BufReader::new(stdout));
    let stderr_lines = Arc::new(Mutex::new(Vec::new()));
    let stderr = child.stderr.take().map(|stderr| {
        let buffer = Arc::clone(&stderr_lines);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let Ok(mut lines) = buffer.lock() else {
                    break;
                };
                lines.push(line);
                let overflow = lines.len().saturating_sub(200);
                lines.drain(..overflow);
            }
        })
    });
    Ok(Transport::Stdio(StdioTransport {
        stdin: Box::new(stdin),
        responses,
        reader,
        _process: Some(StdioProcess { child, stderr }),
        stderr_lines,
    }))
}

fn find_connection(id: &str) -> Result<Option<SharedConnection>, String> {
    Ok(servers()
        .lock()
        .map_err(|_| "MCP 连接表锁失败")?
        .get(id)
        .cloned())
}

fn get_connection(id: &str) -> Result<SharedConnection, String> {
    find_connection(id)?.ok_or_else(|| format!("MCP 服务器未启动: {id}"))
}

fn remove_connection(id: &str, connector: &SharedConnection) {
    if let Ok(mut servers) = servers().lock() {
        if servers
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(current, connector))
        {
            servers.remove(id);
        }
    }
}

#[tauri::command]
pub async fn start_mcp_server(
    id: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    env: Option<HashMap<String, String>>,
    url: Option<String>,
    headers: Option<HashMap<String, String>>,
) -> Result<McpServerInfo, String> {
    let id = if id.trim().is_empty() {
        "default"
    } else {
        id.trim()
    }
    .to_string();
    if let Some(existing) = find_connection(&id)? {
        let mut connection = existing.connection.lock().await;
        if !matches!(connection.transport, Transport::Invalid) && !*existing.closed.borrow() {
            return connection.info(id).await;
        }
        remove_connection(&id, &existing);
    }
    let transport = if let Some(url) = url.filter(|url| !url.trim().is_empty()) {
        Transport::Http(HttpTransport {
            client: reqwest::Client::builder()
                .connect_timeout(CONTROL_TIMEOUT)
                .retry(reqwest::retry::never())
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|error| format!("创建 MCP HTTP 客户端失败: {error}"))?,
            url,
            headers: headers.unwrap_or_default(),
            session_id: None,
        })
    } else {
        spawn_stdio(
            &command.ok_or("缺少启动命令（command 或 url 必须提供一个）")?,
            args.unwrap_or_default(),
            env.unwrap_or_default(),
        )?
    };
    let mut connection = McpConnection {
        transport,
        server_info: Value::Null,
    };
    connection.initialize().await?;
    let info = connection.info(id.clone()).await?;
    let connector = Arc::new(Connector::new(connection));
    let existing = match servers()
        .lock()
        .map_err(|_| "MCP 连接表锁失败")?
        .entry(id.clone())
    {
        Entry::Vacant(entry) => {
            entry.insert(connector);
            None
        }
        Entry::Occupied(entry) => Some(Arc::clone(entry.get())),
    };
    if let Some(existing) = existing {
        return existing.connection.lock().await.info(id).await;
    }
    Ok(info)
}

#[tauri::command]
pub async fn stop_mcp_server(id: String) -> Result<Vec<String>, String> {
    let connector = {
        let mut servers = servers().lock().map_err(|_| "MCP 连接表锁失败")?;
        let connector = servers
            .remove(&id)
            .ok_or_else(|| format!("MCP 服务器未启动: {id}"))?;
        connector.closed.send_replace(true);
        connector
    };
    let mut connection = connector.connection.lock().await;
    let stderr = connection.transport.stderr_tail();
    connection.transport = Transport::Invalid;
    Ok(stderr)
}

#[tauri::command]
pub async fn list_mcp_tools(id: String) -> Result<Vec<McpToolInfo>, String> {
    let connector = get_connection(&id)?;
    let result = connector.connection.lock().await.list_tools().await;
    result
}

async fn stop_reason(
    cancel: &mut oneshot::Receiver<()>,
    closed: &mut tokio::sync::watch::Receiver<bool>,
) -> &'static str {
    tokio::select! {
        _ = cancel => "Omni user requested cancellation",
        _ = closed.wait_for(|closed| *closed) => "Omni disconnected the connector",
    }
}

async fn run_tool_call(
    connector: &Connector,
    params: Value,
    cancel: &mut oneshot::Receiver<()>,
) -> Result<Value, String> {
    let mut closed = connector.closed.subscribe();
    let mut connection = tokio::select! {
        biased;
        _ = stop_reason(cancel, &mut closed) => return Err(NOT_DISPATCHED.into()),
        connection = connector.connection.lock() => connection,
    };
    if *closed.borrow() || cancel.try_recv().is_ok() {
        return Err(NOT_DISPATCHED.into());
    }
    if matches!(connection.transport, Transport::Invalid) {
        return Err(format!("{DISCONNECTED}: MCP 连接已关闭，请重新连接"));
    }
    let result = connection
        .transport
        .call(params, stop_reason(cancel, &mut closed))
        .await;
    if matches!(connection.transport, Transport::Invalid) {
        return result.map_err(|error| format!("{DISCONNECTED}: {error}"));
    }
    result
}

#[tauri::command]
pub async fn call_mcp_tool(
    id: String,
    name: String,
    arguments: Option<Value>,
    call_id: String,
    ready: tauri::ipc::Channel<()>,
) -> Result<McpToolResult, String> {
    let (_registration, mut cancel) = register_call(call_id)?;
    ready.send(()).map_err(|_| NOT_DISPATCHED.to_string())?;
    drop(ready);
    execute_registered_mcp_tool(id, name, arguments, &mut cancel).await
}

pub(crate) async fn call_mcp_tool_from_agent_host(
    id: String,
    name: String,
    arguments: Option<Value>,
    call_id: String,
    cancelled: Arc<AtomicBool>,
) -> Result<McpToolResult, String> {
    if cancelled.load(Ordering::SeqCst) {
        return Err(NOT_DISPATCHED.into());
    }
    let (_registration, mut cancel) = register_call(call_id.clone())?;
    // Cancellation can arrive after the preflight check but before the call is
    // registered. Re-apply the signal after registration to close that race.
    if cancelled.load(Ordering::SeqCst) {
        let _ = cancel_mcp_tool(call_id);
    }
    execute_registered_mcp_tool(id, name, arguments, &mut cancel).await
}

/// Maps storage/protocol failures to the same receipts the UI executor uses.
/// These errors mean the call was not dispatched; they are not generic tool
/// failures and must not be retried as side effects.
pub(crate) fn native_tool_error_receipt(error: &str) -> Option<&'static str> {
    if error.contains(NOT_DISPATCHED) {
        return Some("not-dispatched");
    }
    if error.contains(OUTCOME_UNKNOWN) {
        return Some("unknown-outcome");
    }
    None
}

async fn execute_registered_mcp_tool(
    id: String,
    name: String,
    arguments: Option<Value>,
    cancel: &mut oneshot::Receiver<()>,
) -> Result<McpToolResult, String> {
    let connector = get_connection(&id).map_err(|error| format!("{DISCONNECTED}: {error}"))?;
    let params = json!({ "name": name, "arguments": arguments.unwrap_or(json!({})) });
    let result = run_tool_call(&connector, params, cancel).await?;
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text: Vec<String> = result
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|block| {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                return Some(text.to_string());
            }
            block
                .get("url")
                .and_then(Value::as_str)
                .map(|link| format!("资源: {link}"))
        })
        .collect();
    let text = crate::tool_output_spill::cap_and_spill(
        &text.join("\n"),
        crate::tool_output_spill::DEFAULT_TOOL_RESULT_CHARS,
        &format!("mcp:{id}:{name}"),
    );
    Ok(McpToolResult {
        ok: !is_error,
        text,
        error: is_error.then(|| "MCP 工具执行返回错误（详见 text 或 stderr 日志）".to_string()),
    })
}

#[tauri::command]
pub async fn read_mcp_stderr(id: String) -> Result<Vec<String>, String> {
    let connector = get_connection(&id)?;
    let lines = connector.connection.lock().await.transport.stderr_tail();
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::{TcpListener, TcpStream};

    const TEST_TIMEOUT: Duration = Duration::from_secs(5);

    fn stdio_pair(capacity: usize) -> (Transport, tokio::io::DuplexStream) {
        let (client, server) = tokio::io::duplex(capacity);
        let (reader, writer) = tokio::io::split(client);
        let (responses, reader) = read_stdio_frames(BufReader::new(reader));
        let transport = Transport::Stdio(StdioTransport {
            stdin: Box::new(writer),
            responses,
            reader,
            _process: None,
            stderr_lines: Arc::new(Mutex::new(Vec::new())),
        });
        (transport, server)
    }

    fn http_connection(url: String) -> McpConnection {
        McpConnection {
            transport: Transport::Http(HttpTransport {
                client: reqwest::Client::builder().no_proxy().build().unwrap(),
                url,
                headers: HashMap::new(),
                session_id: None,
            }),
            server_info: Value::Null,
        }
    }

    async fn receive_request(listener: &TcpListener) -> (TcpStream, String, Value) {
        let (socket, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(socket);
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            headers.push_str(&line.to_ascii_lowercase());
        }
        let size = headers
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .unwrap();
        let mut body = vec![0; size.trim().parse().unwrap()];
        reader.read_exact(&mut body).await.unwrap();
        (
            reader.into_inner(),
            headers,
            serde_json::from_slice(&body).unwrap(),
        )
    }

    async fn respond(mut socket: TcpStream, status: &str, headers: &str, body: &str) {
        socket
            .write_all(
                format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
            body.len(),
        )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn queued_cancellation_neither_waits_for_connection_lock_nor_connects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let connector = Connector::new(http_connection(format!(
            "http://{}",
            listener.local_addr().unwrap()
        )));
        let lock = connector.connection.lock().await;
        let id = "mcp-test-queued".to_string();
        let (registration, mut signal) = register_call(id.clone()).unwrap();
        {
            let call = run_tool_call(&connector, json!({"name": "probe"}), &mut signal);
            tokio::pin!(call);
            assert!(futures_util::poll!(&mut call).is_pending());
            assert!(cancel_mcp_tool(id.clone()).unwrap());
            assert!(!cancel_mcp_tool(id.clone()).unwrap());
            assert_eq!(
                timeout(TEST_TIMEOUT, call).await.unwrap().unwrap_err(),
                NOT_DISPATCHED
            );
        }
        drop(lock);
        drop(registration);
        assert!(register_call(id).is_ok());
        let accept = listener.accept();
        tokio::pin!(accept);
        assert!(futures_util::poll!(&mut accept).is_pending());
    }

    #[test]
    fn native_tool_error_receipts_distinguish_unknown_outcomes() {
        assert_eq!(
            native_tool_error_receipt(&format!("{NOT_DISPATCHED}: not sent")),
            Some("not-dispatched")
        );
        assert_eq!(
            native_tool_error_receipt(&format!("{OUTCOME_UNKNOWN}: cancel raced dispatch")),
            Some("unknown-outcome")
        );
        assert_eq!(native_tool_error_receipt("connection closed"), None);
    }

    #[tokio::test]
    async fn http_cancellation_notifies_original_id_and_keeps_session_usable() {
        timeout(TEST_TIMEOUT, async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut connection = http_connection(format!("http://{}", listener.local_addr().unwrap()));
            let initialize_result = json!({"serverInfo":{"name":"fixture"},"protocolVersion":"2024-11-05","capabilities":{"tools":{}}});
            let expected_info = initialize_result.clone();
            let (send_request, receive_request_id) = oneshot::channel();
            let fixture = async {
                let (socket, _, message) = receive_request(&listener).await;
                assert_eq!(message["method"], "initialize");
                respond(socket, "200 OK", "Content-Type: application/json\r\nMcp-Session-Id: test-session\r\n", &json!({
                    "jsonrpc":"2.0", "id":message["id"], "result":initialize_result,
                }).to_string()).await;

                let (socket, headers, message) = receive_request(&listener).await;
                assert!(headers.contains("mcp-session-id: test-session"));
                assert_eq!(message["method"], "notifications/initialized");
                respond(socket, "405 Method Not Allowed", "", "").await;

                let (original_socket, headers, message) = receive_request(&listener).await;
                assert!(headers.contains("mcp-session-id: test-session"));
                assert_eq!(message["params"]["name"], "slow");
                assert_eq!(message["method"], "tools/call");
                send_request.send(()).unwrap();

                let (socket, headers, cancellation) = receive_request(&listener).await;
                assert!(headers.contains("mcp-session-id: test-session"));
                assert_eq!(cancellation["method"], "notifications/cancelled");
                assert_eq!(cancellation["params"]["requestId"], message["id"]);
                assert!(cancellation.get("id").is_none());
                respond(socket, "202 Accepted", "", "").await;
                drop(original_socket);

                let (socket, headers, next) = receive_request(&listener).await;
                assert!(headers.contains("mcp-session-id: test-session"));
                assert_eq!(next["method"], "tools/call");
                assert_eq!(next["params"]["name"], "next");
                assert_ne!(next["id"], message["id"]);
                let body = format!(
                    ": keepalive\r\n\r\ndata: {{\"jsonrpc\":\"2.0\",\"id\":{},\r\ndata: \"result\":{{\"content\":[{{\"text\":\"next\"}}]}}}}\r\n\r\n",
                    next["id"],
                );
                respond(socket, "200 OK", "Content-Type: text/event-stream\r\n", &body).await;
            };

            let client = async {
                connection.initialize().await.unwrap();
                assert_eq!(connection.server_info, expected_info);
                let connector = Connector::new(connection);
                let id = "mcp-test-active-http".to_string();
                let (_registration, mut signal) = register_call(id.clone()).unwrap();
                let call = run_tool_call(&connector, json!({"name":"slow"}), &mut signal);
                let cancel_after_dispatch = async {
                    receive_request_id.await.unwrap();
                    assert!(cancel_mcp_tool(id).unwrap());
                };
                let (result, _) = tokio::join!(call, cancel_after_dispatch);
                assert!(result.unwrap_err().starts_with(OUTCOME_UNKNOWN));

                let (_send, mut signal) = oneshot::channel();
                let result = run_tool_call(&connector, json!({"name":"next"}), &mut signal).await.unwrap();
                assert_eq!(result["content"][0]["text"], "next");
            };
            tokio::join!(fixture, client);
        }).await.expect("HTTP MCP fixture did not settle");
    }

    #[tokio::test]
    async fn stdio_reader_preserves_partial_frame_and_skips_late_response() {
        let (mut peer, pipe) = tokio::io::duplex(128);
        let (mut responses, reader) = read_stdio_frames(BufReader::new(pipe));
        let late = json!({"id":1,"result":{"text":"late"}}).to_string();
        let (left, right) = late.split_at(8);
        peer.write_all(format!("Content-Length: {}\r\n\r\n{left}", late.len()).as_bytes())
            .await
            .unwrap();
        {
            let waiting = read_stdio_response(&mut responses, 1);
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            // Drop this waiter the same way a cancelled call stops waiting. The reader task stays alive.
        }

        peer.write_all(right.as_bytes()).await.unwrap();
        let next = json!({"id":2,"result":{"text":"next"}});
        write_stdio_frame(&mut peer, &next).await.unwrap();
        let response = timeout(TEST_TIMEOUT, read_stdio_response(&mut responses, 2))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response, next);
        reader.abort();
    }

    #[tokio::test]
    async fn stdio_cancellation_sends_notice_and_late_reply_cannot_complete_next_call() {
        timeout(TEST_TIMEOUT, async {
            let (mut transport, mut server) = stdio_pair(4096);
            let (cancel_tx, cancel_rx) = oneshot::channel();

            let fixture = async {
                let request = read_stdio_message(&mut server).await.unwrap();
                assert_eq!(request["method"], "tools/call");
                cancel_tx.send(()).unwrap();

                let cancellation = read_stdio_message(&mut server).await.unwrap();
                assert_eq!(cancellation["method"], "notifications/cancelled");
                assert_eq!(cancellation["params"]["requestId"], request["id"]);

                let late_reply = json!({"jsonrpc":"2.0", "id":request["id"], "result":{"content":[{"text":"late"}]}});
                write_stdio_frame(&mut server, &late_reply).await.unwrap();

                let next = read_stdio_message(&mut server).await.unwrap();
                assert_eq!(next["method"], "tools/call");
                assert_ne!(next["id"], request["id"]);
                let result = json!({"jsonrpc":"2.0", "id":next["id"], "result":{"content":[{"text":"next"}]}});
                write_stdio_frame(&mut server, &result).await.unwrap();
            };

            let calls = async {
                let first = transport.call(json!({"name":"slow"}), async {
                    let _ = cancel_rx.await;
                    "Omni user requested cancellation"
                }).await;
                assert!(first.unwrap_err().starts_with(OUTCOME_UNKNOWN));
                let second = transport.call(json!({"name":"next"}), std::future::pending()).await.unwrap();
                assert_eq!(second["content"][0]["text"], "next");
            };
            tokio::join!(fixture, calls);
        }).await.expect("stdio MCP fixture did not settle");
    }

    #[tokio::test]
    async fn cancellation_during_partial_stdio_write_retires_transport() {
        let (mut transport, mut server) = stdio_pair(16);
        let (cancel_tx, cancel_rx) = oneshot::channel();
        {
            let call = transport.call(json!({"name":"slow"}), async {
                let _ = cancel_rx.await;
                "Omni user requested cancellation"
            });
            tokio::pin!(call);
            assert!(futures_util::poll!(&mut call).is_pending());
            assert_eq!(
                timeout(TEST_TIMEOUT, server.read_u8())
                    .await
                    .unwrap()
                    .unwrap(),
                b'C'
            );
            cancel_tx.send(()).unwrap();
            let result = timeout(TEST_TIMEOUT, call).await.unwrap();
            assert!(result.unwrap_err().starts_with(OUTCOME_UNKNOWN));
        }
        assert!(matches!(transport, Transport::Invalid));
    }
}
