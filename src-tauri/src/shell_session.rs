//! 持久 shell 会话（对齐 harness tool-bash-persistent / codex unified_exec 的本地化实现）。
//!
//! 一个会话 = 一个常驻 bash 进程跑在**真 PTY** 里（`portable-pty`：Windows ConPTY /
//! Unix openpty），`bash -l -i` 登录态保证 PATH 里有 POSIX 工具、交互态维持逐行读循环。
//! **cwd、环境变量、导出的函数/别名跨调用保留**。
//!
//! 采集协议（harness 同款）：每条命令用「本次唯一的标记符」包裹——
//! `printf START; eval -- <命令>; printf END:$status`——从环形 scrollback 缓冲里
//! 切出「本次输出 + 退出码」。PTY 的命令回显发生在 START 之前、提示符发生在 END
//! 之后，都落在提取窗口之外，天然被过滤。
//!
//! 行为约定：
//! - 会话死亡（进程退出/stdin 断）：自动丢弃旧会话并新建重试一次，结果带 shellReset 标记；
//! - 单条命令超时：**不杀会话**，返回已产生的部分输出（timedOut=true），长任务可 `&` 转后台；
//! - 输出环形缓冲超上限：丢最旧整行并标记 lostPrefix；
//! - PTY 行缓冲上限（~4KB/行）：超长单行命令可能无法送达，属已知边界。
//!
//! 安全边界与一次性 execute_command 完全一致：环境变量脱敏、Windows 无窗口、
//! 危险命令黑名单与确认门都在前端工具层（localTools.ts bash 工具），本模块不判风险。

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::shellcmd::{
    cap_output, check_shell_dispatch, is_env_allowed, MAX_OUTPUT_CHARS, SHELL_OUTCOME_UNKNOWN,
};

const SESSION_UNAVAILABLE: &str = "OMNI_SHELL_SESSION_UNAVAILABLE";

/// scrollback 环形缓冲上限（字符）。超过丢最旧整行。
const SCROLLBACK_MAX_CHARS: usize = 200_000;
/// 轮询 scrollback 等待 END 标记的间隔（harness 同款 25ms）。
const POLL_INTERVAL_MS: u64 = 25;
/// 单条命令默认等待超时。
const DEFAULT_EXEC_TIMEOUT_MS: u64 = 120_000;
/// 新建持久 shell 会话后的健康探测超时（毫秒）。探测失败说明当前 PTY/bash 环境不兼容，
/// 直接返回错误让前端回落到一次性 execute_command，避免后续所有命令都等到 120s 主超时。
const HEALTH_PROBE_TIMEOUT_MS: u64 = 5_000;
// Leave time to send the executor receipt before Host's 2-second bridge deadline.
const CANCEL_GRACE: Duration = Duration::from_secs(1);
/// PTY 初始尺寸（行/列）。模型输出不依赖宽度，默认 80 列即可。
const PTY_ROWS: u16 = 24;
const PTY_COLS: u16 = 80;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSessionExecInput {
    /// 会话标识（前端按聊天会话隔离；同 id 复用同一常驻 shell）。
    pub session_id: String,
    /// 要执行的命令（在持久 shell 内 eval）。
    pub command: String,
    /// 仅在**新建**会话时作为初始工作目录；已存在的会话忽略（用 cd 自行切换）。
    #[serde(default)]
    pub cwd: Option<String>,
    /// 自定义 bash 路径（仅接受 bash/zsh 族，其余回落自动探测）。
    #[serde(default)]
    pub shell_path: Option<String>,
    /// 单条命令等待超时（毫秒）。
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// 活跃命令的短期取消关联 ID。
    #[serde(default)]
    pub execution_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSessionExecResult {
    /// 退出码（timedOut 时为 -1）。
    pub exit_code: i32,
    /// 本次命令的输出（已截断、已归一化换行）。
    pub output: String,
    /// 等待超时（会话仍存活，可继续用；输出为已产生的部分）。
    pub timed_out: bool,
    /// 已发送 PTY 中断；旧会话不再复用，不代表所有外部副作用已停止。
    pub cancelled: bool,
    /// 本次执行前自动重置了会话（旧会话已死）——输出状态与上次不连续。
    pub shell_reset: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSessionResetInput {
    pub session_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSessionResetResult {
    /// true = 杀掉并移除了已存在的会话；false = 本来就不存在。
    pub reset: bool,
}

// ---------- 标记协议 ----------

struct CommandMarkers {
    start: String,
    end: String,
}

fn next_nonce() -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    (nanos << 8) | (COUNTER.fetch_add(1, Ordering::Relaxed) & 0xff)
}

fn markers() -> CommandMarkers {
    let nonce = next_nonce();
    CommandMarkers {
        start: format!("__OMNI_SH_START_{nonce}__"),
        end: format!("__OMNI_SH_END_{nonce}:"),
    }
}

/// bash `$'...'` 安全引用（harness 同款转义：反斜杠/单引号/CR/LF）。
fn quote_for_bash(value: &str) -> String {
    format!(
        "$'{}'",
        value
            .replace('\\', "\\\\")
            .replace('\'', "\\'")
            .replace('\r', "\\r")
            .replace('\n', "\\n")
    )
}

/// 把命令包成**单物理行**标记协议（PTY 行提交 + harness 经验：单行避免 PS2 泄漏）。
fn wrap_command(command: &str, m: &CommandMarkers) -> String {
    format!(
        "printf '%s\\n' {}; eval -- {}; __omni_st=$?; printf '%s%s\\n' {} \"$__omni_st\"",
        m.start,
        quote_for_bash(command),
        m.end
    )
}

/// PTY 输出归一化：\r\n → \n；行内孤立 \r 取最后一段（进度条回车重写的最终帧）。
fn normalize_pty_text(text: &str) -> String {
    text.replace("\r\n", "\n")
        .split('\n')
        .map(|line| match line.rfind('\r') {
            Some(p) => &line[p + 1..],
            None => line,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 从 scrollback 全文里解析出「本次命令的已完成输出 + 退出码」。
/// 未出现 END 标记（或退出码尚未写完）返回 None。
/// 注意：PTY 回显里也含标记字面量，但回显先于真实输出出现，rfind 永远取到真实标记；
/// 回显处的 END 后跟 ` "$__omni_st"`（非数字），不会误判完成。
fn extract_completed(text: &str, m: &CommandMarkers) -> Option<(String, i32)> {
    let end = text.rfind(&m.end)?;
    let status_tail = &text[end + m.end.len()..];
    let status: String = status_tail
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if status.is_empty() {
        return None; // END 标记已出但退出码还没刷出来，下一轮轮询再取
    }
    let code: i32 = status.parse().unwrap_or(-1);
    let start = text[..end].rfind(&m.start).map(|p| p + m.start.len());
    let body = match start {
        Some(p) => &text[p..end],
        None => "", // START 被环形缓冲挤掉：视作部分输出
    };
    Some((
        body.trim_start_matches('\n')
            .trim_end_matches(['\r', '\n'])
            .to_string(),
        code,
    ))
}

/// 等待超时时取「已产生的部分输出」（从最后一个 START 标记起）。
fn extract_partial(text: &str, m: &CommandMarkers) -> String {
    match text.rfind(&m.start) {
        Some(p) => {
            let body = &text[p + m.start.len()..];
            let trimmed = body.trim_start_matches('\n');
            if trimmed.trim_end().is_empty() {
                "（尚未产生输出）".to_string()
            } else {
                trimmed.to_string()
            }
        }
        None => "（尚未产生输出）".to_string(),
    }
}

// ---------- 会话存储 ----------

#[derive(Default)]
struct Scrollback {
    text: String,
    lost_prefix: bool,
}

impl Scrollback {
    fn push(&mut self, chunk: &str) {
        self.text.push_str(chunk);
        let total = self.text.chars().count();
        if total <= SCROLLBACK_MAX_CHARS {
            return;
        }
        self.lost_prefix = true;
        // 从头丢弃整行，直到回到上限内（保证不把行切一半）。
        let overflow = total - SCROLLBACK_MAX_CHARS;
        let mut seen = 0usize;
        let mut cut: Option<usize> = None;
        for (idx, ch) in self.text.char_indices() {
            if seen >= overflow && ch == '\n' {
                cut = Some(idx + 1);
                break;
            }
            seen += 1;
        }
        match cut {
            Some(cut) => {
                self.text.drain(..cut);
            }
            None => self.text.clear(),
        }
    }
}

struct ShellSession {
    /// master 句柄保活：drop 它会关闭 PTY（保留字段即为有意持有）。
    _master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    writer: Option<Box<dyn Write + Send>>,
    scrollback: Arc<Mutex<Scrollback>>,
}

const TERMINAL_OUTPUT_MAX_BYTES: usize = 1_048_576;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCreateInput {
    pub terminal_id: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub shell_path: Option<String>,
    #[serde(default = "terminal_default_cols")]
    pub cols: u16,
    #[serde(default = "terminal_default_rows")]
    pub rows: u16,
}

fn terminal_default_cols() -> u16 { 80 }
fn terminal_default_rows() -> u16 { 24 }

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCreateResult {
    pub terminal_id: String,
    pub shell_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputInput {
    pub terminal_id: String,
    #[serde(default)]
    pub cursor: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutputResult {
    pub output: Vec<u8>,
    pub cursor: u64,
    pub exited: bool,
    pub truncated: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWriteInput {
    pub terminal_id: String,
    pub input: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResizeInput {
    pub terminal_id: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCloseInput {
    pub terminal_id: String,
}

struct TerminalOutput {
    bytes: Vec<u8>,
    base_cursor: u64,
    eof: bool,
}

impl TerminalOutput {
    fn push(&mut self, chunk: &[u8]) {
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > TERMINAL_OUTPUT_MAX_BYTES {
            let remove = self.bytes.len() - TERMINAL_OUTPUT_MAX_BYTES;
            self.bytes.drain(..remove);
            self.base_cursor += remove as u64;
        }
    }

    fn read_from(&self, cursor: u64) -> (Vec<u8>, u64) {
        let effective = cursor.max(self.base_cursor).min(self.base_cursor + self.bytes.len() as u64);
        let offset = (effective - self.base_cursor) as usize;
        let end = (offset + 65536).min(self.bytes.len());
        (self.bytes[offset..end].to_vec(), self.base_cursor + end as u64)
    }
}

struct TerminalSession {
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    writer: Box<dyn Write + Send>,
    output: Arc<Mutex<TerminalOutput>>,
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn terminal_sessions() -> &'static Mutex<HashMap<String, Arc<Mutex<TerminalSession>>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Mutex<TerminalSession>>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn terminal_shutdown() {
    let sessions = terminal_sessions().lock().unwrap().drain().map(|(_, session)| session).collect::<Vec<_>>();
    drop(sessions);
}

fn spawn_terminal_reader<R: std::io::Read + Send + 'static>(
    mut stream: R,
    output: Arc<Mutex<TerminalOutput>>,
) {
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match std::io::Read::read(&mut stream, &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut guard) = output.lock() {
                        guard.push(&buf[..n]);
                    } else {
                        break;
                    }
                }
            }
        }
        if let Ok(mut guard) = output.lock() {
            guard.eof = true;
        }
    });
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalShell {
    pub name: String,
    pub path: String,
}

#[tauri::command]
pub(crate) fn terminal_shells() -> Vec<TerminalShell> {
    let mut shells = Vec::new();
    #[cfg(windows)]
    {
        let pwsh = std::path::PathBuf::from(std::env::var_os("ProgramFiles").unwrap_or_else(|| "C:\\Program Files".into()))
            .join("PowerShell/7/pwsh.exe");
        if pwsh.is_file() {
            shells.push(TerminalShell { name: "PowerShell".into(), path: pwsh.to_string_lossy().into_owned() });
        }
        if let Some(path) = crate::shellcmd::detect_git_bash() {
            shells.push(TerminalShell { name: "Git Bash".into(), path });
        }
        if let Some(path) = std::env::var_os("COMSPEC") {
            if std::path::Path::new(&path).is_file() {
                shells.push(TerminalShell { name: "命令提示符".into(), path: path.to_string_lossy().into_owned() });
            }
        }
    }
    #[cfg(not(windows))]
    {
        for path in [std::env::var("SHELL").unwrap_or_default(), "/bin/zsh".into(), "/bin/bash".into(), "/bin/sh".into()] {
            if std::path::Path::new(&path).is_file() && !shells.iter().any(|shell: &TerminalShell| shell.path == path) {
                let name = std::path::Path::new(&path).file_name().unwrap_or_default().to_string_lossy().into_owned();
                shells.push(TerminalShell { name, path });
            }
        }
    }
    shells
}

fn terminal_spawn(input: &TerminalCreateInput) -> Result<(TerminalSession, String), String> {
    let shells = terminal_shells();
    let shell = match input.shell_path.as_deref() {
        Some(path) => shells.into_iter().find(|shell| shell.path == path),
        None => shells.into_iter().next(),
    }.ok_or_else(|| "未找到可用的终端 Shell".to_string())?;
    let program = shell.path;
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: input.rows.clamp(1, 200),
            cols: input.cols.clamp(1, 300),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("无法创建终端 PTY：{e}"))?;
    let mut cmd = CommandBuilder::new(&program);
    let stem = std::path::Path::new(&program).file_stem().unwrap_or_default().to_string_lossy().to_ascii_lowercase();
    match stem.as_str() {
        "pwsh" => { cmd.arg("-NoLogo"); },
        "cmd" => { cmd.arg("/Q"); },
        "bash" | "zsh" => { cmd.args(["-l", "-i"]); },
        _ => { cmd.arg("-i"); },
    }
    scrub_pty_env(&mut cmd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    if let Some(cwd) = input.cwd.as_deref() {
        let path = std::path::Path::new(cwd);
        if !path.is_dir() { return Err(format!("工作目录不存在：{cwd}")); }
        cmd.cwd(path);
    }
    let reader = pair.master.try_clone_reader()
        .map_err(|e| format!("无法读取终端输出：{e}"))?;
    let writer = pair.master.take_writer()
        .map_err(|e| format!("无法写入终端：{e}"))?;
    let child = pair.slave.spawn_command(cmd)
        .map_err(|e| format!("无法启动终端 Shell（{program}）：{e}"))?;
    drop(pair.slave);
    let output = Arc::new(Mutex::new(TerminalOutput { bytes: Vec::new(), base_cursor: 0, eof: false }));
    spawn_terminal_reader(reader, Arc::clone(&output));
    Ok((TerminalSession { master: pair.master, child, writer, output }, program))
}

impl Drop for ShellSession {
    fn drop(&mut self) {
        // 显式 kill + wait，避免留下孤儿 bash 进程。
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// PTY 读线程：字节流 → 增量 UTF-8 解码（跨 chunk 的多字节字符不会碎）→ scrollback。
fn spawn_reader<R: std::io::Read + Send + 'static>(
    mut stream: R,
    scrollback: Arc<Mutex<Scrollback>>,
) {
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match std::io::Read::read(&mut stream, &mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    loop {
                        match std::str::from_utf8(&pending) {
                            Ok(s) => {
                                if let Ok(mut guard) = scrollback.lock() {
                                    guard.push(s);
                                } else {
                                    return;
                                }
                                pending.clear();
                                break;
                            }
                            Err(e) => {
                                let valid = e.valid_up_to();
                                if valid > 0 {
                                    if let Ok(mut guard) = scrollback.lock() {
                                        guard.push(&String::from_utf8_lossy(&pending[..valid]));
                                    } else {
                                        return;
                                    }
                                }
                                pending.drain(..valid);
                                if e.error_len().is_none() && pending.len() < 4 {
                                    break; // 序列可能被 chunk 截断，等下一批字节
                                }
                                // 真非法字节：占位后继续
                                if let Ok(mut guard) = scrollback.lock() {
                                    guard.push("\u{FFFD}");
                                } else {
                                    return;
                                }
                                if pending.is_empty() {
                                    break;
                                }
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
    });
}

impl ShellSession {
    fn spawn(cwd: Option<&str>, shell_path: Option<&str>) -> Result<Self, String> {
        let (program, args) = resolve_persistent_shell(shell_path)?;
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: PTY_ROWS,
                cols: PTY_COLS,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("无法创建 PTY：{e}"))?;

        let mut cmd = CommandBuilder::new(&program);
        cmd.args(args.iter().copied());
        scrub_pty_env(&mut cmd);
        if let Some(d) = cwd {
            let path = std::path::Path::new(d);
            if !path.is_dir() {
                return Err(format!("工作目录不存在：{d}"));
            }
            cmd.cwd(path);
        }
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("无法启动持久 shell（{program}）：{e}"))?;
        // slave 必须在父进程侧 drop，子进程退出后 reader 才能收到 EOF。
        drop(pair.slave);

        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("无法读取 PTY 输出：{e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("无法写入 PTY：{e}"))?;
        let scrollback: Arc<Mutex<Scrollback>> = Arc::new(Mutex::new(Scrollback::default()));
        spawn_reader(reader, Arc::clone(&scrollback));

        Ok(ShellSession {
            _master: pair.master,
            child,
            writer: Some(writer),
            scrollback,
        })
    }
}

/// CommandBuilder 的环境脱敏：与一次性 execute_command 的 scrub_environment 共用白名单。
fn scrub_pty_env(cmd: &mut CommandBuilder) {
    cmd.env_clear();
    for (key, value) in std::env::vars_os() {
        if is_env_allowed(&key.to_string_lossy()) {
            cmd.env(key, value);
        }
    }
}

/// 持久会话仅支持 bash 族（标记协议与 `eval --` 依赖 POSIX 语义）。
/// 优先自定义路径（须为 bash/zsh），否则 Windows 自动探测 Git Bash、Unix 使用用户 bash/zsh。
fn resolve_persistent_shell(
    shell_path: Option<&str>,
) -> Result<(String, Vec<&'static str>), String> {
    if let Some(p) = shell_path.map(str::trim).filter(|s| !s.is_empty()) {
        let path = std::path::Path::new(p);
        if !path.is_file() {
            return Err(format!("自定义 Shell 路径不存在：{p}"));
        }
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if stem.contains("bash") {
            return Ok((p.to_string(), vec!["-l", "-i"]));
        }
        if stem.contains("zsh") {
            return Ok((p.to_string(), vec!["-f", "-i"]));
        }
        // 非 bash 族：忽略自定义路径，回落自动探测（一次性 execute_command 仍会用它）。
    }
    #[cfg(windows)]
    {
        if let Some(bash) = crate::shellcmd::detect_git_bash() {
            return Ok((bash, vec!["-l", "-i"]));
        }
        Err("未找到 bash（持久会话需要 Git Bash / MSYS2）；可改用设置里的自定义 Shell 或直接用一次性命令执行".to_string())
    }
    #[cfg(not(windows))]
    {
        let fallback = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "bash"
        };
        let shell = std::env::var("SHELL")
            .ok()
            .filter(|path| {
                let path = std::path::Path::new(path);
                let stem = path
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or("");
                path.is_file() && (stem.contains("bash") || stem.contains("zsh"))
            })
            .unwrap_or_else(|| fallback.to_string());
        let args = if shell.ends_with("zsh") {
            vec!["-f", "-i"]
        } else {
            vec!["-l", "-i"]
        };
        Ok((shell, args))
    }
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<Mutex<ShellSession>>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Mutex<ShellSession>>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub(crate) async fn terminal_create(input: TerminalCreateInput) -> Result<TerminalCreateResult, String> {
    if input.terminal_id.trim().is_empty() {
        return Err("终端标识不能为空".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (session, shell_path) = terminal_spawn(&input)?;
        let mut sessions = terminal_sessions().lock().unwrap();
        if sessions.contains_key(&input.terminal_id) {
            return Err("终端会话已存在".to_string());
        }
        sessions.insert(input.terminal_id.clone(), Arc::new(Mutex::new(session)));
        Ok(TerminalCreateResult { terminal_id: input.terminal_id, shell_path })
    }).await.map_err(|e| format!("创建终端失败：{e}"))?
}

#[tauri::command]
pub(crate) async fn terminal_output(input: TerminalOutputInput) -> Result<TerminalOutputResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = terminal_sessions().lock().unwrap().get(&input.terminal_id).cloned()
            .ok_or_else(|| "终端会话不存在".to_string())?;
        let mut session = entry.lock().map_err(|_| "终端会话已损坏".to_string())?;
        let output = session.output.lock().map_err(|_| "终端输出已损坏".to_string())?;
        let (bytes, cursor) = output.read_from(input.cursor);
        let eof = output.eof && cursor == output.base_cursor + output.bytes.len() as u64;
        let truncated = input.cursor < output.base_cursor;
        drop(output);
        let exited = session.child.try_wait().map_err(|e| format!("读取终端状态失败：{e}"))?.is_some() && eof;
        Ok(TerminalOutputResult { output: bytes, cursor, exited, truncated })
    }).await.map_err(|e| format!("读取终端输出失败：{e}"))?
}

#[tauri::command]
pub(crate) async fn terminal_write(input: TerminalWriteInput) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = terminal_sessions().lock().unwrap().get(&input.terminal_id).cloned()
            .ok_or_else(|| "终端会话不存在".to_string())?;
        let mut session = entry.lock().map_err(|_| "终端会话已损坏".to_string())?;
        session.writer.write_all(input.input.as_bytes()).and_then(|_| session.writer.flush())
            .map_err(|e| format!("写入终端失败：{e}"))
    }).await.map_err(|e| format!("写入终端失败：{e}"))?
}

#[tauri::command]
pub(crate) async fn terminal_resize(input: TerminalResizeInput) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = terminal_sessions().lock().unwrap().get(&input.terminal_id).cloned()
            .ok_or_else(|| "终端会话不存在".to_string())?;
        let session = entry.lock().map_err(|_| "终端会话已损坏".to_string())?;
        session.master.resize(PtySize {
            rows: input.rows.clamp(1, 200), cols: input.cols.clamp(1, 300), pixel_width: 0, pixel_height: 0,
        }).map_err(|e| format!("调整终端大小失败：{e}"))
    }).await.map_err(|e| format!("调整终端大小失败：{e}"))?
}

#[tauri::command]
pub(crate) async fn terminal_close(input: TerminalCloseInput) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let removed = terminal_sessions().lock().unwrap().remove(&input.terminal_id);
        Ok(removed.is_some())
    }).await.map_err(|e| format!("关闭终端失败：{e}"))?
}

/// 在持久 shell 会话中执行一条命令。会话不存在或已死亡时自动新建（重试一次）。
#[tauri::command]
pub(crate) async fn shell_session_exec(
    input: ShellSessionExecInput,
    ready: tauri::ipc::Channel<()>,
) -> Result<ShellSessionExecResult, String> {
    let _operation = crate::database::maintenance::operation()?;
    if input.command.trim().is_empty() {
        return Err("命令不能为空".to_string());
    }
    let (registration, cancellation) =
        crate::shellcmd::register_execution(input.execution_id.clone())?;
    ready.send(()).map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _registration = registration;
        run_session_exec(input, cancellation)
    })
    .await
    .map_err(|e| format!("shell_session_exec 任务失败: {e}"))?
}

#[derive(Debug)]
enum ExecOutcome {
    Completed(String, i32),
    TimedOut(String),
    Cancelled(String, bool),
}

/// 在已持有的 ShellSession 上执行单条命令并等待结果。不处理会话生命周期（由调用方负责重建/清理）。
fn run_command_in_session(
    session: &mut ShellSession,
    command: &str,
    timeout: Duration,
    cancellation: &AtomicBool,
) -> Result<ExecOutcome, String> {
    let writer = session
        .writer
        .as_mut()
        .ok_or_else(|| "持久 shell 的 stdin 已关闭".to_string())?;
    run_pty_command(writer, &session.scrollback, command, timeout, cancellation)
}

fn run_pty_command(
    writer: &mut dyn Write,
    scrollback: &Mutex<Scrollback>,
    command: &str,
    timeout: Duration,
    cancellation: &AtomicBool,
) -> Result<ExecOutcome, String> {
    let m = markers();
    let wrapped = wrap_command(command, &m);
    check_shell_dispatch(cancellation)?;
    writer
        .write_all(wrapped.as_bytes())
        .and_then(|_| writer.write_all(b"\n"))
        .and_then(|_| writer.flush())
        .map_err(|e| format!("写入持久 shell 失败：{e}"))?;

    let deadline = Instant::now() + timeout;
    let mut cancellation_sent = false;
    let mut cancellation_deadline = None;
    loop {
        thread::sleep(Duration::from_millis(POLL_INTERVAL_MS));
        let snap = scrollback.lock().unwrap();
        if let Some((body, code)) = extract_completed(&snap.text, &m) {
            let output = cap_output(&normalize_pty_text(&body), MAX_OUTPUT_CHARS);
            return Ok(if cancellation_sent {
                ExecOutcome::Cancelled(output, true)
            } else {
                ExecOutcome::Completed(output, code)
            });
        }
        if cancellation.load(Ordering::SeqCst) && !cancellation_sent {
            drop(snap);
            writer
                .write_all(&[3])
                .and_then(|_| writer.flush())
                .map_err(|error| format!("向持久 shell 发送中断失败：{error}"))?;
            cancellation_sent = true;
            cancellation_deadline = Some(Instant::now() + CANCEL_GRACE);
            continue;
        }
        let cancelled_timeout = cancellation_deadline
            .map(|value| Instant::now() >= value)
            .unwrap_or(false);
        if cancelled_timeout || (!cancellation_sent && Instant::now() >= deadline) {
            let mut partial = normalize_pty_text(&extract_partial(&snap.text, &m));
            if snap.lost_prefix {
                partial = format!(
                    "[提示] 输出开头部分已被滚动缓冲丢弃，以下是最早保留的内容。\n{partial}"
                );
            }
            let output = cap_output(&partial, MAX_OUTPUT_CHARS);
            return Ok(if cancellation_sent {
                ExecOutcome::Cancelled(output, false)
            } else {
                ExecOutcome::TimedOut(output)
            });
        }
    }
}

fn run_session_exec(
    input: ShellSessionExecInput,
    cancellation: Arc<AtomicBool>,
) -> Result<ShellSessionExecResult, String> {
    let timeout = Duration::from_millis(input.timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS));
    let mut shell_reset = false;

    // 最多两轮：会话不存在/已死 → 自动重建并重试一次（harness 同款 reset 语义）。
    for attempt in 0..2 {
        check_shell_dispatch(&cancellation)?;
        let (entry, is_new) = {
            let mut map = sessions().lock().unwrap();
            match map.get(&input.session_id) {
                Some(entry) => (Arc::clone(entry), false),
                None => {
                    let session =
                        ShellSession::spawn(input.cwd.as_deref(), input.shell_path.as_deref())
                            .map_err(|error| format!("{SESSION_UNAVAILABLE}: {error}"))?;
                    let entry = Arc::new(Mutex::new(session));
                    map.insert(input.session_id.clone(), Arc::clone(&entry));
                    (entry, true)
                }
            }
        };

        let mut guard = entry.lock().unwrap();
        if !sessions()
            .lock()
            .unwrap()
            .get(&input.session_id)
            .is_some_and(|current| Arc::ptr_eq(current, &entry))
        {
            shell_reset = true;
            continue;
        }
        if let Err(error) = check_shell_dispatch(&cancellation) {
            if is_new {
                remove_session_entry(&input.session_id, &entry);
            }
            return Err(error);
        }
        // 会话进程已退出 → 丢弃并重建重试。
        let probe = guard
            .child
            .try_wait()
            .map_err(|e| format!("探测持久 shell 状态失败：{e}"));
        match probe {
            Ok(Some(status)) => {
                let mut map = sessions().lock().unwrap();
                map.remove(&input.session_id);
                drop(guard);
                if attempt == 0 {
                    shell_reset = true;
                    continue;
                }
                return Err(format!(
                    "{SESSION_UNAVAILABLE}: 持久 shell 已退出（code={}）且重建失败",
                    status.exit_code() as i32
                ));
            }
            Err(e) => return Err(e),
            Ok(None) => {}
        }

        // 健康探测：新建会话先跑一条空命令，确认 PTY 真能用；若连 true 都跑不通，
        // 说明当前 bash/PTY 环境不兼容（常见 PortableGit + ConPTY 场景），不要死等主超时。
        if is_new {
            match run_command_in_session(
                &mut guard,
                "true",
                Duration::from_millis(HEALTH_PROBE_TIMEOUT_MS),
                &cancellation,
            ) {
                Ok(ExecOutcome::Completed(_, _)) => {}
                _ => {
                    remove_session_entry(&input.session_id, &entry);
                    check_shell_dispatch(&cancellation)?;
                    return Err(format!(
                        "{SESSION_UNAVAILABLE}: 持久 shell 健康探测失败，已清理会话"
                    ));
                }
            }
        }

        match run_command_in_session(&mut guard, &input.command, timeout, &cancellation) {
            Ok(ExecOutcome::Completed(output, code)) => {
                return Ok(ShellSessionExecResult {
                    exit_code: code,
                    output,
                    timed_out: false,
                    cancelled: false,
                    shell_reset,
                });
            }
            Ok(ExecOutcome::TimedOut(output)) => {
                return Ok(ShellSessionExecResult {
                    exit_code: -1,
                    output,
                    timed_out: true,
                    cancelled: false,
                    shell_reset,
                });
            }
            Ok(ExecOutcome::Cancelled(output, graceful)) => {
                remove_session_entry(&input.session_id, &entry);
                let _ = guard.child.kill();
                return Ok(ShellSessionExecResult {
                    exit_code: -1,
                    output: if graceful {
                        format!("{output}\n[已向持久 Shell 发送中断并确认命令结束；会话已重置]")
                    } else {
                        format!("{output}\n[已请求停止持久 Shell；未在宽限期内确认命令结束，会话不再复用]")
                    },
                    timed_out: false,
                    cancelled: true,
                    shell_reset: true,
                });
            }
            Err(e) => {
                if e == crate::shellcmd::SHELL_NOT_DISPATCHED {
                    return Err(e);
                }
                remove_session_entry(&input.session_id, &entry);
                let _ = guard.child.kill();
                return Err(format!("{SHELL_OUTCOME_UNKNOWN}: {e}"));
            }
        }
    }
    Err(format!("{SESSION_UNAVAILABLE}: 持久 Shell 会话已变化"))
}

fn remove_session_entry(id: &str, entry: &Arc<Mutex<ShellSession>>) {
    let mut map = sessions().lock().unwrap();
    if map
        .get(id)
        .is_some_and(|current| Arc::ptr_eq(current, entry))
    {
        map.remove(id);
    }
}

/// 重置（杀掉）一个持久 shell 会话。下次执行会自动新建全新会话。
#[tauri::command]
pub(crate) async fn shell_session_reset(
    input: ShellSessionResetInput,
) -> Result<ShellSessionResetResult, String> {
    let removed = sessions()
        .lock()
        .unwrap()
        .remove(&input.session_id)
        .is_some();
    Ok(ShellSessionResetResult { reset: removed })
}

// ---------- 纯函数单测 ----------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_output_preserves_cursor_and_reports_evicted_prefix() {
        let mut output = TerminalOutput { bytes: Vec::new(), base_cursor: 0, eof: false };
        output.push(b"first chunk");
        let (first, cursor) = output.read_from(0);
        assert_eq!(first, b"first chunk");
        output.push(b"second chunk");
        let (second, next_cursor) = output.read_from(cursor);
        assert_eq!(second, b"second chunk");
        assert_eq!(next_cursor, cursor + second.len() as u64);

        output.push(&vec![b'x'; TERMINAL_OUTPUT_MAX_BYTES + 1]);
        assert_eq!(output.base_cursor, 24);
        let (available, _) = output.read_from(0);
        assert_eq!(available.len(), 65536);
        assert_eq!(available[0], b'x');
    }

    #[test]
    fn wrap_command_is_single_physical_line() {
        let m = markers();
        let wrapped = wrap_command("echo hi\necho two", &m);
        assert!(!wrapped.contains('\n'), "包装命令必须保持单行：{wrapped}");
        assert!(wrapped.starts_with(&format!("printf '%s\\n' {}", m.start)));
        assert!(wrapped.contains(&quote_for_bash("echo hi\necho two")));
        assert!(wrapped.ends_with(&format!("printf '%s%s\\n' {} \"$__omni_st\"", m.end)));
    }

    #[test]
    fn quote_for_bash_escapes_specials() {
        assert_eq!(quote_for_bash("a'b\\c\nd"), "$'a\\'b\\\\c\\nd'");
    }

    #[test]
    fn extract_completed_parses_body_and_exit_code() {
        let m = markers();
        let text = format!("{}\nhello\nworld\n{}0\n", m.start, m.end);
        let (body, code) = extract_completed(&text, &m).unwrap();
        assert_eq!(code, 0);
        assert_eq!(body, "hello\nworld");
    }

    #[test]
    fn extract_completed_ignores_pty_echo_of_markers() {
        // 模拟 PTY 回显：整条包装命令（含标记字面量）先出现，随后才是真实输出。
        let m = markers();
        let wrapped = wrap_command("echo hi", &m);
        let text = format!("{wrapped}\r\n{}\r\nhi\r\n{}0\r\n", m.start, m.end);
        let (body, code) = extract_completed(&normalize_pty_text(&text), &m).unwrap();
        assert_eq!(code, 0);
        assert_eq!(body, "hi");
    }

    #[test]
    fn extract_completed_rejects_incomplete_and_missing_status() {
        let m = markers();
        let text = format!("{}\npartial", m.start);
        assert!(extract_completed(&text, &m).is_none());
        let text = format!("{}\nx\n{}", m.start, m.end);
        assert!(extract_completed(&text, &m).is_none());
    }

    #[test]
    fn extract_completed_ignores_previous_round_markers() {
        let old = markers();
        let m = markers();
        let text = format!(
            "{}\nold output\n{}0\n{}\nnew output\n{}3\n",
            old.start, old.end, m.start, m.end
        );
        let (body, code) = extract_completed(&text, &m).unwrap();
        assert_eq!(code, 3);
        assert_eq!(body, "new output");
    }

    #[test]
    fn extract_partial_returns_body_since_start() {
        let m = markers();
        let text = format!("{}\nline1\nline2\n", m.start);
        assert_eq!(extract_partial(&text, &m), "line1\nline2\n");
        assert_eq!(extract_partial("no marker", &m), "（尚未产生输出）");
    }

    #[test]
    fn normalize_pty_text_strips_carriage_returns() {
        assert_eq!(normalize_pty_text("a\r\nb\rc\r\n"), "a\nc\n");
        assert_eq!(normalize_pty_text("plain\nlines"), "plain\nlines");
    }

    #[test]
    fn scrollback_push_drops_oldest_lines_and_marks_lost_prefix() {
        let mut sb = Scrollback::default();
        let line = "x".repeat(1000) + "\n";
        for _ in 0..250 {
            sb.push(&line);
        }
        assert!(sb.lost_prefix);
        assert!(sb.text.chars().count() <= SCROLLBACK_MAX_CHARS);
        assert!(!sb.text.starts_with("xxx\n"));
        assert!(sb.text.ends_with('\n'));
    }

    #[test]
    fn pty_stop_sends_ctrl_c_once_and_bounds_wait_without_end_marker() {
        struct TestWriter<'a> {
            data: Vec<u8>,
            cancellation: &'a AtomicBool,
        }

        impl Write for TestWriter<'_> {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                self.data.extend_from_slice(data);
                Ok(data.len())
            }

            fn flush(&mut self) -> std::io::Result<()> {
                self.cancellation.store(true, Ordering::SeqCst);
                Ok(())
            }
        }

        let cancellation = AtomicBool::new(false);
        let mut writer = TestWriter {
            data: Vec::new(),
            cancellation: &cancellation,
        };
        let scrollback = Mutex::new(Scrollback::default());
        let started = Instant::now();
        let outcome = run_pty_command(
            &mut writer,
            &scrollback,
            "true",
            Duration::from_secs(15),
            &cancellation,
        )
        .expect("PTY cancellation result");
        assert!(matches!(outcome, ExecOutcome::Cancelled(_, false)));
        assert_eq!(writer.data.iter().filter(|byte| **byte == 3).count(), 1);
        assert!(started.elapsed() < Duration::from_secs(3));
        writer.data.clear();
        assert_eq!(
            run_pty_command(
                &mut writer,
                &scrollback,
                "true",
                Duration::from_secs(15),
                &cancellation
            )
            .err()
            .as_deref(),
            Some(crate::shellcmd::SHELL_NOT_DISPATCHED),
        );
        assert!(writer.data.is_empty());
    }
}
