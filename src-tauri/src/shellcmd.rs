//! 受控本地命令执行（Bash / shell 工具）。
//!
//! 设计定位（对齐本地工作台安全模型）：
//! - 仅执行 shell 命令，不做任何"解释"`;命令字符串原样交给系统 shell。
//! - Windows 默认走 `cmd /C`，Unix 优先使用用户默认 Shell；统一用 shell 包装，方便 `bun`、`npm`、
//!   管道、重定向等 CLI 技能包使用。
//! - 工作目录（cwd）由前端传入（锁定在项目工作区），为空时回落到应用当前目录。
//! - 内置超时（默认 120s），超时终止直接 shell 进程；分离的子进程可能仍存活。
//! - **危险命令拦截在前端工具层做**（见 `src/chat/localTools.ts` 的 `bash` 工具），
//!   本模块只负责"执行 + 回传输出 + 超时"，不替业务判断风险。

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::sandbox::SandboxMode;
use crate::storage_paths::fallback_workspace_root;

pub(crate) const SHELL_NOT_DISPATCHED: &str = "OMNI_SHELL_NOT_DISPATCHED";
pub(crate) const SHELL_OUTCOME_UNKNOWN: &str = "OMNI_SHELL_OUTCOME_UNKNOWN";

pub(crate) fn check_shell_dispatch(cancellation: &AtomicBool) -> Result<(), String> {
    if cancellation.load(Ordering::SeqCst) {
        return Err(SHELL_NOT_DISPATCHED.to_string());
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 默认命令超时（毫秒）。CLI 技能包（如腾讯新闻 install-cli）可能要下载，给足时间。
const DEFAULT_TIMEOUT_MS: u64 = 120_000;
/// 单次输出上限，超出截断，避免超大输出撑爆上下文。
/// 与工具结果通用 spill 管道的默认上限保持一致（见 `tool_output_spill`）。
pub(crate) const MAX_OUTPUT_CHARS: usize = crate::tool_output_spill::DEFAULT_TOOL_RESULT_CHARS;

pub(crate) fn resolve_sandbox_mode(
    sandbox_mode: Option<SandboxMode>,
    legacy_sandbox: Option<bool>,
) -> SandboxMode {
    sandbox_mode.unwrap_or_else(|| match legacy_sandbox {
        Some(true) => SandboxMode::WorkspaceWrite,
        Some(false) => SandboxMode::DangerFullAccess,
        None => SandboxMode::default(),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteCommandInput {
    /// 要执行的 shell 命令字符串（原样交给系统 shell）。
    pub command: String,
    /// 工作目录（绝对路径）。建议锁定在项目工作区。
    #[serde(default)]
    pub cwd: Option<String>,
    /// 自定义 Shell 可执行文件路径（设置 → 命令执行）。非空时覆盖自动探测；
    /// 按可执行名匹配参数：bash/zsh → -lc，cmd → /C，pwsh → -Command，其余 → -c。
    #[serde(default)]
    pub shell_path: Option<String>,
    /// 自定义超时（毫秒），可选；超出用默认。
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// 文件写入策略（WorkDSH 权限体系）。缺省时退回旧 `sandbox` 开关。
    #[serde(default)]
    pub sandbox_mode: Option<SandboxMode>,
    /// 兼容旧前端：true 等价于 `workspace-write`，false 等价于 `danger-full-access`。
    #[serde(default)]
    pub sandbox: Option<bool>,
    /// 客户端工具调用的取消关联 ID；只用于活跃调用，不写入持久历史。
    #[serde(default)]
    pub execution_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteCommandResult {
    /// 退出码（0 = 成功）。
    pub exit_code: i32,
    /// 合并后的标准输出 + 标准错误（已截断）。
    pub output: String,
    /// 是否因超时被强杀。
    pub timed_out: bool,
    /// 是否收到取消请求并终止了当前 shell 进程。
    pub cancelled: bool,
    /// 是否被文件沙箱拒绝。
    pub denied: bool,
    /// 后端强制级别：full / partial / none。
    pub enforcement: String,
}

fn active_executions() -> &'static Mutex<std::collections::HashMap<String, Arc<AtomicBool>>> {
    static ACTIVE: std::sync::OnceLock<Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>> =
        std::sync::OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

pub(crate) struct ExecutionRegistration(Option<String>);

impl Drop for ExecutionRegistration {
    fn drop(&mut self) {
        if let Some(id) = self.0.take() {
            if let Ok(mut active) = active_executions().lock() {
                active.remove(&id);
            }
        }
    }
}

pub(crate) fn register_execution(
    id: Option<String>,
) -> Result<(ExecutionRegistration, Arc<AtomicBool>), String> {
    let cancelled = Arc::new(AtomicBool::new(false));
    if let Some(id) = id {
        if id.trim().is_empty() || id.len() > 128 {
            return Err("Shell 执行 ID 无效".to_string());
        }
        let mut active = active_executions()
            .lock()
            .map_err(|_| "Shell 执行登记锁失败".to_string())?;
        if active.contains_key(&id) {
            return Err("Shell 执行 ID 重复".to_string());
        }
        active.insert(id.clone(), Arc::clone(&cancelled));
        Ok((ExecutionRegistration(Some(id)), cancelled))
    } else {
        Ok((ExecutionRegistration(None), cancelled))
    }
}

#[tauri::command]
pub(crate) fn cancel_execute_command(execution_id: String) -> Result<bool, String> {
    let active = active_executions()
        .lock()
        .map_err(|_| "Shell 执行登记锁失败".to_string())?;
    let Some(cancelled) = active.get(&execution_id) else {
        return Ok(false);
    };
    cancelled.store(true, Ordering::SeqCst);
    Ok(true)
}

/// 截断超长输出。截断时把**完整**输出落盘并在提示里附路径，
/// 让模型按路径回读被砍掉的片段（截断 ≠ 丢弃，对齐 deepseek-harness 的 spillPath）。
///
/// 实际实现在 `tool_output_spill` 模块（shell / git / MCP 共用一套 head/tail 预览 + 落盘），
/// 这里只按 `bash` 工具名委托过去。
///
/// 注意：提示里必须保留 `字符已截断]` 这个子串——前端 `localTools.ts::withClipNote`
/// 靠它识别截断并补 `[clipped-note]` 引导，改文案时别把它拆开。
pub(crate) fn cap_output(text: &str, max: usize) -> String {
    crate::tool_output_spill::cap_and_spill(text, max, "bash")
}

/// 探测 Git for Windows 自带的 bash.exe（结果缓存，进程生命周期内只查一次盘）。
/// 覆盖（按序）：
/// 1. 标准安装位置：Program Files / Program Files (x86) / 用户级安装（%LOCALAPPDATA%\Programs\Git）
///    与 scoop 安装；
/// 2. PATH 上 `git.exe` 的兄弟目录——Git for Windows 装在自定义位置（如 D:\Dev_tools\Git）时，
///    通常只有 `\cmd` 加入 PATH，bash.exe 在其 `..\bin` / `..\usr\bin` 下；
/// 3. PATH 上的 `bash.exe`（便携版 Git 等），**排除 `C:\Windows\System32\bash.exe`** ——
///    那是 WSL，路径体系（/mnt/c）和行为完全不同，误用会造成语义错乱。
#[cfg(windows)]
pub(crate) fn detect_git_bash() -> Option<String> {
    use std::sync::OnceLock;
    static GIT_BASH: OnceLock<Option<String>> = OnceLock::new();
    GIT_BASH
        .get_or_init(|| {
            let mut candidates: Vec<String> = Vec::new();
            if let Ok(pf) = std::env::var("ProgramFiles") {
                candidates.push(format!("{pf}\\Git\\bin\\bash.exe"));
            }
            if let Ok(pf) = std::env::var("ProgramFiles(x86)") {
                candidates.push(format!("{pf}\\Git\\bin\\bash.exe"));
            }
            if let Ok(lad) = std::env::var("LOCALAPPDATA") {
                candidates.push(format!("{lad}\\Programs\\Git\\bin\\bash.exe"));
            }
            if let Ok(home) = std::env::var("USERPROFILE") {
                candidates.push(format!("{home}\\scoop\\apps\\git\\current\\bin\\bash.exe"));
            }
            // PATH 上 git.exe 的祖先目录里找 bash.exe（自定义安装位置兜底）。
            for git_dir in where_on_path("git.exe") {
                let git_path = std::path::Path::new(&git_dir);
                for ancestor in git_path.ancestors().skip(1).take(3) {
                    candidates.push(format!("{}\\bin\\bash.exe", ancestor.display()));
                    candidates.push(format!("{}\\usr\\bin\\bash.exe", ancestor.display()));
                }
            }
            // PATH 上的 bash.exe（便携版 Git 等），排除 System32 的 WSL bash。
            for bash in where_on_path("bash.exe") {
                if bash.to_ascii_lowercase().contains("\\system32\\") {
                    continue;
                }
                candidates.push(bash);
            }
            candidates
                .into_iter()
                .find(|p| std::path::Path::new(p).is_file())
        })
        .clone()
}

/// `where <name>` 的解析结果（PATH 上匹配的绝对路径列表）；where 不可用或无匹配时返回空。
#[cfg(windows)]
fn where_on_path(name: &str) -> Vec<String> {
    Command::new("where.exe")
        .arg(name)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 按可执行文件名选择传参方式（自定义 Shell 与自动探测共用）。
/// bash/zsh 用登录 shell（-l 加载标准 PATH，ls/grep 等 POSIX 工具可用）；
/// sh/dash/fish 及未知可执行用最通用的 -c；PowerShell 用 -NoLogo -Command；cmd 用 /C。
/// 特例：wsl.exe 用 `-- <命令>`（交默认 Linux shell 执行，路径体系 /mnt/c）；
/// busybox.exe 用 `sh -c <命令>`（busybox 本体不是 shell，需指定 applet）。
fn apply_shell_args(cmd: &mut Command, exe_stem: &str, command: &str) {
    let name = exe_stem.to_ascii_lowercase();
    let is_powershell = name == "pwsh" || name.contains("powershell");
    let is_bash_like = name.contains("bash") || name.contains("zsh");
    let is_cmd = name == "cmd" || name == "cmd.exe";
    let is_wsl = name == "wsl" || name == "wsl.exe";
    let is_busybox = name == "busybox";

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if is_cmd {
            // raw_arg 原样传命令，避开 Rust 自动加引号触发 cmd 外层引号剥离规则。
            cmd.raw_arg("/C").raw_arg(command);
            return;
        }
        if is_wsl {
            // wsl.exe 对参数有自己的解析（会拼回 Linux 命令行），同样用 raw_arg 原样传递，
            // 避免 Rust 的自动引号被 wsl 再剥一层。
            cmd.raw_arg("--").raw_arg(command);
            return;
        }
    }
    #[cfg(not(windows))]
    let _ = (is_cmd, is_wsl);

    if is_busybox {
        cmd.arg("sh").arg("-c").arg(command);
    } else if is_powershell {
        cmd.arg("-NoLogo").arg("-Command").arg(command);
    } else if is_bash_like {
        cmd.arg("-lc").arg(command);
    } else {
        cmd.arg("-c").arg(command);
    }
}

/// 解析自定义 Shell 路径：非空时校验文件存在并返回（路径, 可执行名）。
fn resolve_custom_shell(shell_path: Option<&str>) -> Result<Option<(String, String)>, String> {
    let Some(p) = shell_path.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let path = std::path::Path::new(p);
    if !path.is_file() {
        return Err(format!("自定义 Shell 路径不存在：{p}"));
    }
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    Ok(Some((p.to_string(), stem)))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellStatus {
    pub available: bool,
    pub name: String,
    pub path: String,
    pub launch_args: String,
    pub source: String,
    pub persistent_session: bool,
    pub message: String,
}

fn shell_launch_args(stem: &str) -> &'static str {
    let name = stem.to_ascii_lowercase();
    if name == "cmd" || name == "cmd.exe" {
        "/C"
    } else if name == "wsl" || name == "wsl.exe" {
        "--"
    } else if name == "busybox" {
        "sh -c"
    } else if name == "pwsh" || name.contains("powershell") {
        "-NoLogo -Command"
    } else if name.contains("bash") || name.contains("zsh") {
        "-lc"
    } else {
        "-c"
    }
}

fn shell_status_for(path: String, stem: String, source: &str) -> ShellStatus {
    let normalized = stem.to_ascii_lowercase();
    let persistent_session = normalized.contains("bash") || normalized.contains("zsh");
    let launch_args = if persistent_session {
        "-lc（单次命令） / -l -i（持久会话）"
    } else {
        shell_launch_args(&stem)
    };
    let name = if normalized == "pwsh" || normalized.contains("powershell") {
        "PowerShell".to_string()
    } else if normalized.contains("bash") {
        if source == "auto" {
            "Git Bash".to_string()
        } else {
            "Bash".to_string()
        }
    } else if normalized == "cmd" {
        "Command Prompt".to_string()
    } else if normalized == "wsl" {
        "WSL".to_string()
    } else if normalized.contains("zsh") {
        "Zsh".to_string()
    } else if normalized == "sh" {
        "POSIX Shell".to_string()
    } else {
        stem.clone()
    };
    ShellStatus {
        available: true,
        name: if name.is_empty() {
            "Shell".to_string()
        } else {
            name
        },
        path,
        launch_args: launch_args.to_string(),
        source: source.to_string(),
        persistent_session,
        message: if persistent_session {
            "Shell 可用，支持持久会话。".to_string()
        } else {
            "Shell 可用，命令将逐条启动；持久会话仅支持 Bash/Zsh。".to_string()
        },
    }
}

fn unavailable_shell_status(path: String, source: &str, message: String) -> ShellStatus {
    ShellStatus {
        available: false,
        name: "未就绪".to_string(),
        path,
        launch_args: String::new(),
        source: source.to_string(),
        persistent_session: false,
        message,
    }
}

fn resolve_shell_status(shell_path: Option<&str>) -> ShellStatus {
    if let Some(path) = shell_path.map(str::trim).filter(|path| !path.is_empty()) {
        match resolve_custom_shell(Some(path)) {
            Ok(Some((path, stem))) => return shell_status_for(path, stem, "custom"),
            Ok(None) => unreachable!("non-empty custom shell path"),
            Err(message) => return unavailable_shell_status(path.to_string(), "custom", message),
        }
    }

    #[cfg(windows)]
    let automatic = detect_git_bash()
        .map(|path| (path, "bash".to_string()))
        .unwrap_or_else(|| ("cmd.exe".to_string(), "cmd".to_string()));

    #[cfg(not(windows))]
    let automatic = {
        let fallback = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/sh"
        };
        let path = std::env::var("SHELL")
            .ok()
            .filter(|shell| std::path::Path::new(shell).is_file())
            .unwrap_or_else(|| fallback.to_string());
        let stem = std::path::Path::new(&path)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("sh")
            .to_string();
        (path, stem)
    };

    shell_status_for(automatic.0, automatic.1, "auto")
}

#[tauri::command]
pub(crate) fn get_shell_status(shell_path: Option<String>) -> ShellStatus {
    resolve_shell_status(shell_path.as_deref())
}

/// 构造系统 shell 包装命令。
/// 优先级：设置里的自定义 Shell 路径 > Windows 自动探测 Git-Bash > 系统默认。
/// Windows 自动探测未命中时回落 `cmd /C`，用 `raw_arg` **原样**传命令字符串
/// （不做 Rust 的自动引号转义）——若用 `.args(["/C", cmd])`，Rust 会在命令含
/// 空格时整体加引号变成 `cmd /C "整个命令"`，触发 cmd 特殊的外层引号剥离规则，
/// 导致含空格路径、嵌套双引号的命令解析错乱（手动 cmd 能跑、程序调用就失败的
/// 典型根因）。原样传递等价于手敲 `cmd /C <命令>`。
/// Unix 平台优先使用环境中配置且存在的用户默认 Shell，保证登录环境中的 PATH 可用。
#[cfg(windows)]
pub(crate) fn build_shell_command(
    command: &str,
    shell_path: Option<&str>,
) -> Result<Command, String> {
    if let Some((path, stem)) = resolve_custom_shell(shell_path)? {
        let mut c = Command::new(path);
        apply_shell_args(&mut c, &stem, command);
        return Ok(c);
    }
    if let Some(bash) = detect_git_bash() {
        let mut c = Command::new(bash);
        c.arg("-lc").arg(command);
        return Ok(c);
    }
    use std::os::windows::process::CommandExt;
    let mut c = Command::new("cmd");
    c.raw_arg("/C").raw_arg(command);
    Ok(c)
}

#[cfg(not(windows))]
fn build_shell_command(command: &str, shell_path: Option<&str>) -> Result<Command, String> {
    if let Some((path, stem)) = resolve_custom_shell(shell_path)? {
        let mut c = Command::new(path);
        apply_shell_args(&mut c, &stem, command);
        return Ok(c);
    }
    let default_shell = std::env::var("SHELL")
        .ok()
        .filter(|shell| std::path::Path::new(shell).is_file())
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                "/bin/zsh".to_string()
            } else {
                "sh".to_string()
            }
        });
    let stem = std::path::Path::new(&default_shell)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("sh");
    let mut c = Command::new(&default_shell);
    apply_shell_args(&mut c, stem, command);
    Ok(c)
}

/// 环境变量白名单判断（scrub_environment 与持久会话 scrub_pty_env 共用）。
pub(crate) fn is_env_allowed(key: &str) -> bool {
    const ALLOWED: &[&str] = &[
        // Windows 系统必需
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "OS",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
        "ALLUSERSPROFILE",
        "PROGRAMDATA",
        "PUBLIC",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMW6432",
        "COMMONPROGRAMFILES",
        "COMMONPROGRAMFILES(X86)",
        "COMMONPROGRAMW6432",
        // 用户与目录
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        // 身份
        "USERNAME",
        "COMPUTERNAME",
        "USERDOMAIN",
        "USERDOMAIN_ROAMINGPROFILE",
        // Shell / 工具链
        "PATH",
        "SHELL",
        "LANG",
        "LC_ALL",
        "TERM",
        "MSYSTEM",
        "EXEPATH",
        "HOME_DRIVE",
        "JAVA_HOME",
        "CARGO_HOME",
        "RUSTUP_HOME",
        "GOPATH",
        "GOROOT",
        "PYTHONDONTWRITEBYTECODE",
    ];
    ALLOWED
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(key))
}

/// 环境变量脱敏（对齐 Codex spawn_child 的 allowlist 语义）：
/// 子进程不再继承父进程全部环境变量——密钥类变量（apiKey/token 等）不会随 /bash 泄漏到
/// 命令输出或第三方 CLI。白名单只保留系统/基础设施必需项，保证 shell、PATH 解析、
/// 用户目录、临时目录等正常工作。Git-Bash 需 MSYSTEM/EXEPATH 才能正确初始化。
pub(crate) fn scrub_environment(cmd: &mut Command) {
    cmd.env_clear();
    for (key, value) in std::env::vars_os() {
        if is_env_allowed(&key.to_string_lossy()) {
            cmd.env(key, value);
        }
    }
}

/// 用系统 shell 执行命令，带超时与跨平台无窗口处理。
fn run_shell(
    input: ExecuteCommandInput,
    cancellation: Arc<AtomicBool>,
) -> Result<ExecuteCommandResult, String> {
    let timeout = Duration::from_millis(input.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS));
    let cwd = input.cwd.clone();
    let sandbox_mode = resolve_sandbox_mode(input.sandbox_mode, input.sandbox);

    // WorkDSH 文件策略：只读 / 工作区写入进入系统沙箱；完全访问走普通执行。
    if sandbox_mode.is_confined() {
        if !crate::sandbox::is_platform_sandbox_supported() {
            return Err(format!(
                "当前平台尚未实现 {} 沙箱后端；命令未执行。",
                sandbox_mode.as_str()
            ));
        }
        let workspace = cwd
            .as_deref()
            .ok_or_else(|| "沙箱执行缺少工作目录；命令未执行。".to_string())?;
        let policy = crate::sandbox::SandboxPolicy::new(sandbox_mode, workspace)?;
        let exec = crate::sandbox::execute(
            &policy,
            &input.command,
            cwd.as_deref(),
            timeout,
            input.shell_path.as_deref(),
            &cancellation,
        )?;
        return Ok(ExecuteCommandResult {
            exit_code: exec.exit_code,
            output: exec.output,
            timed_out: exec.timed_out,
            cancelled: exec.cancelled,
            denied: exec.denied,
            enforcement: exec.enforcement.to_string(),
        });
    }

    let mut cmd = build_shell_command(&input.command, input.shell_path.as_deref())?;
    scrub_environment(&mut cmd);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(d) = &cwd {
        let path = std::path::Path::new(d);
        if !path.is_dir() {
            return Err(format!("工作目录不存在：{d}"));
        }
        cmd.current_dir(path);
    }

    check_shell_dispatch(&cancellation)?;
    let child = cmd
        .spawn()
        .map_err(|e| format!("无法启动命令（请确认相关可执行文件已在 PATH 中）：{e}"))?;
    let (status, stdout, stderr, cancelled) =
        wait_child_with_timeout(child, timeout, &cancellation)?;
    let timed_out = status.is_none() && !cancelled;
    let mut combined = combine(stdout, stderr);
    if timed_out {
        combined.push_str("\n[命令超时已被终止]");
    } else if cancelled {
        combined.push_str("\n[已按停止请求终止当前 shell 进程]");
    }
    Ok(ExecuteCommandResult {
        exit_code: status.and_then(|status| status.code()).unwrap_or(-1),
        output: cap_output(&combined, MAX_OUTPUT_CHARS),
        timed_out,
        cancelled,
        denied: false,
        enforcement: "none".to_string(),
    })
}

/// Drain both pipes while polling the child. Waiting under a mutex would prevent
/// the timeout branch from acquiring the same mutex to kill the process.
fn wait_child_with_timeout(
    mut child: std::process::Child,
    timeout: Duration,
    cancellation: &AtomicBool,
) -> Result<(Option<std::process::ExitStatus>, String, String, bool), String> {
    fn drain<R: Read + Send + 'static>(
        mut pipe: R,
    ) -> (Arc<Mutex<Vec<u8>>>, std::sync::mpsc::Receiver<()>) {
        let buffer = Arc::new(Mutex::new(Vec::new()));
        let output = Arc::clone(&buffer);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(size) = pipe.read(&mut chunk) {
                if size == 0 {
                    break;
                }
                output
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .extend_from_slice(&chunk[..size]);
            }
            let _ = done_tx.send(());
        });
        (buffer, done_rx)
    }
    let (stdout, stdout_done) = drain(child.stdout.take().ok_or("子进程标准输出未打开")?);
    let (stderr, stderr_done) = drain(child.stderr.take().ok_or("子进程标准错误未打开")?);
    let deadline = Instant::now() + timeout;
    let mut cancelled = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if cancellation.load(Ordering::SeqCst) => {
                child
                    .kill()
                    .map_err(|e| format!("终止已取消命令失败：{e}"))?;
                child
                    .wait()
                    .map_err(|e| format!("回收已取消命令失败：{e}"))?;
                cancelled = true;
                break None;
            }
            Ok(None) if Instant::now() >= deadline => {
                child.kill().map_err(|e| format!("终止超时命令失败：{e}"))?;
                child.wait().map_err(|e| format!("回收超时命令失败：{e}"))?;
                break None;
            }
            Ok(None) => thread::sleep(Duration::from_millis(20)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("等待命令失败：{e}"));
            }
        }
    };
    // Descendants may keep an inherited pipe open. Never wait indefinitely for
    // those readers after the direct child has exited.
    let drain_deadline = Instant::now() + Duration::from_millis(500);
    let _ = stdout_done.recv_timeout(drain_deadline.saturating_duration_since(Instant::now()));
    let _ = stderr_done.recv_timeout(drain_deadline.saturating_duration_since(Instant::now()));
    let stdout =
        String::from_utf8_lossy(&stdout.lock().unwrap_or_else(|p| p.into_inner())).into_owned();
    let stderr =
        String::from_utf8_lossy(&stderr.lock().unwrap_or_else(|p| p.into_inner())).into_owned();
    Ok((status, stdout, stderr, cancelled))
}

fn combine(stdout: String, stderr: String) -> String {
    let stdout = stdout.trim_end().to_string();
    let stderr = stderr.trim_end().to_string();
    if stderr.is_empty() {
        stdout
    } else if stdout.is_empty() {
        stderr
    } else {
        format!("{stdout}\n{stderr}")
    }
}

#[tauri::command]
pub(crate) async fn execute_command(
    app: tauri::AppHandle,
    input: ExecuteCommandInput,
    ready: tauri::ipc::Channel<()>,
) -> Result<ExecuteCommandResult, String> {
    let _operation = crate::database::maintenance::operation()?;
    if input.command.trim().is_empty() {
        return Err("命令不能为空".to_string());
    }
    let (registration, cancellation) = register_execution(input.execution_id.clone())?;
    ready.send(()).map_err(|error| error.to_string())?;
    let mut input = input;
    // 未传工作目录时回退到兜底目录（仿 codex 永远有 cwd），避免回落到不可控的应用当前目录。
    if input
        .cwd
        .as_deref()
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        if let Ok(fb) = fallback_workspace_root(&app) {
            input.cwd = Some(fb.to_string_lossy().into_owned());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _registration = registration;
        run_shell(input, cancellation)
    })
    .await
    .map_err(|e| format!("execute_command 任务失败: {e}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectShellResult {
    /// 是否检测通过（路径存在且对应 Shell 探测成功）。
    pub ok: bool,
    /// Shell 自报的版本信息（或失败原因），供设置页展示。
    pub output: String,
}

/// 按 Shell 类型运行无副作用探测命令（8s 超时），供设置页「检测可用性」按钮。
/// 注意：仅做可用性探测，不改变任何安全策略——黑名单/确认门/工作目录锁定不受 Shell 类型影响。
#[tauri::command]
pub(crate) async fn detect_shell(path: String) -> Result<DetectShellResult, String> {
    let p = path.trim().to_string();
    if p.is_empty() {
        return Err("路径不能为空".to_string());
    }
    if !std::path::Path::new(&p).is_file() {
        return Ok(DetectShellResult {
            ok: false,
            output: format!("文件不存在：{p}"),
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new(&p);
        let stem = std::path::Path::new(&p)
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        #[cfg(windows)]
        if stem == "cmd" {
            cmd.args(["/C", "ver"]);
        } else if stem == "wsl" {
            cmd.arg("--status");
        } else if stem == "busybox" {
            cmd.args(["sh", "-c", "printf 'Shell 可用'"]);
        } else if stem == "pwsh" || stem.contains("powershell") {
            cmd.args([
                "-NoLogo",
                "-NoProfile",
                "-Command",
                "$PSVersionTable.PSVersion.ToString()",
            ]);
        } else if stem.contains("bash") || stem.contains("zsh") || stem == "sh" || stem == "dash" {
            cmd.args(["-c", "printf 'Shell 可用'"]);
        } else {
            cmd.arg("--version");
        }
        #[cfg(not(windows))]
        if stem.contains("bash") || stem.contains("zsh") || stem == "sh" || stem == "dash" {
            cmd.args(["-c", "printf 'Shell 可用'"]);
        } else {
            cmd.arg("--version");
        }
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("无法启动（不是有效的可执行文件？）：{e}"))?;
        let child_arc = Arc::new(Mutex::new(child));
        let wait_child = Arc::clone(&child_arc);
        let (tx, rx) = std::sync::mpsc::channel::<std::process::ExitStatus>();
        thread::spawn(move || {
            if let Ok(status) = wait_child.lock().unwrap().wait() {
                let _ = tx.send(status);
            }
        });
        let status = match rx.recv_timeout(Duration::from_secs(8)) {
            Ok(status) => Some(status),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                let _ = child_arc.lock().unwrap().kill();
                None
            }
            Err(_) => None,
        };
        let mut guard = child_arc.lock().unwrap();
        let mut output = String::new();
        if let Some(mut out) = guard.stdout.take() {
            use std::io::Read;
            let _ = out.read_to_string(&mut output);
        }
        if let Some(mut err) = guard.stderr.take() {
            use std::io::Read;
            let mut e = String::new();
            let _ = err.read_to_string(&mut e);
            if !e.is_empty() {
                if !output.is_empty() {
                    output.push('\n');
                }
                output.push_str(&e);
            }
        }
        drop(guard);
        let ok = matches!(status, Some(s) if s.success());
        if status.is_none() {
            output.push_str("\n[检测超时（8s），已终止]");
        }
        Ok(DetectShellResult {
            ok,
            output: cap_output(output.trim_end(), 2_000),
        })
    })
    .await
    .map_err(|e| format!("detect_shell 任务失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_sandbox_mode_wins_over_legacy_switch() {
        assert_eq!(
            resolve_sandbox_mode(Some(SandboxMode::ReadOnly), Some(false)),
            SandboxMode::ReadOnly
        );
    }

    #[test]
    fn legacy_sandbox_switch_keeps_compatible_mapping() {
        assert_eq!(
            resolve_sandbox_mode(None, Some(true)),
            SandboxMode::WorkspaceWrite
        );
        assert_eq!(
            resolve_sandbox_mode(None, Some(false)),
            SandboxMode::DangerFullAccess
        );
    }

    #[test]
    fn missing_sandbox_arguments_use_the_platform_default() {
        assert_eq!(resolve_sandbox_mode(None, None), SandboxMode::default());
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    #[test]
    fn sandbox_request_is_rejected_before_running_a_command() {
        let error = run_shell(
            ExecuteCommandInput {
                command: "this-command-must-not-run".into(),
                cwd: None,
                shell_path: None,
                timeout_ms: None,
                sandbox_mode: None,
                sandbox: Some(true),
                execution_id: None,
            },
            Arc::new(AtomicBool::new(false)),
        )
        .unwrap_err();
        assert!(error.contains("沙箱后端"));
        assert!(error.contains("命令未执行"));
    }

    #[cfg(windows)]
    #[test]
    fn where_on_path_finds_where_itself_and_rejects_unknown() {
        // where.exe 必然在 System32（PATH 上）——能找到自己说明解析逻辑可用。
        assert!(where_on_path("where.exe")
            .iter()
            .any(|p| p.to_ascii_lowercase().contains("where.exe")));
        // 无匹配时返回空而非报错。
        assert!(where_on_path("definitely-not-a-real-exe-xyz").is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn detect_git_bash_finds_a_posix_bash() {
        // 本机存在任一 Git Bash（标准位置/自定义 Git 安装/PATH 便携版）时应能命中，
        // 且命中的绝不是 System32 的 WSL bash。
        if let Some(bash) = detect_git_bash() {
            assert!(
                !bash.to_ascii_lowercase().contains("\\system32\\"),
                "误探测到 WSL bash: {bash}"
            );
            assert!(std::path::Path::new(&bash).is_file());
        }
    }

    #[test]
    fn cap_output_leaves_short_text_untouched() {
        assert_eq!(cap_output("hello", 10), "hello");
    }

    #[test]
    fn shell_launch_arguments_match_supported_interpreters() {
        assert_eq!(shell_launch_args("pwsh"), "-NoLogo -Command");
        assert_eq!(shell_launch_args("cmd"), "/C");
        assert_eq!(shell_launch_args("wsl"), "--");
        assert_eq!(shell_launch_args("bash"), "-lc");
        assert_eq!(shell_launch_args("busybox"), "sh -c");
    }

    #[test]
    fn shell_status_reports_missing_custom_path_without_auto_fallback() {
        let status = resolve_shell_status(Some("Z:/path/that/does/not/exist/pwsh.exe"));
        assert!(!status.available);
        assert_eq!(status.source, "custom");
        assert!(status.message.contains("不存在"));
    }

    #[cfg(windows)]
    fn test_child(command: &str) -> std::process::Child {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("cmd.exe");
        cmd.raw_arg("/C")
            .raw_arg(command)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.spawn().unwrap()
    }

    #[cfg(unix)]
    fn test_child(command: &str) -> std::process::Child {
        Command::new("sh")
            .arg("-c")
            .arg(command)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }

    #[test]
    fn drains_stdout_and_stderr_without_waiting_under_child_lock() {
        #[cfg(windows)]
        let command = "echo out & echo err 1>&2";
        #[cfg(unix)]
        let command = "printf out; printf err >&2";
        let (status, stdout, stderr, cancelled) = wait_child_with_timeout(
            test_child(command),
            Duration::from_secs(2),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(!cancelled);
        assert!(status.unwrap().success());
        assert!(stdout.contains("out"));
        assert!(stderr.contains("err"));
    }

    #[test]
    fn timeout_kills_and_reaps_child_promptly() {
        #[cfg(windows)]
        let command = "ping -n 5 127.0.0.1 >NUL";
        #[cfg(unix)]
        let command = "sleep 5";
        let started = Instant::now();
        let (status, _, _, cancelled) = wait_child_with_timeout(
            test_child(command),
            Duration::from_millis(50),
            &AtomicBool::new(false),
        )
        .unwrap();
        assert!(!cancelled);
        assert!(status.is_none());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn cancellation_kills_and_reaps_child_promptly() {
        #[cfg(windows)]
        let command = "ping -n 5 127.0.0.1 >NUL";
        #[cfg(unix)]
        let command = "sleep 5";
        let cancellation = Arc::new(AtomicBool::new(false));
        let request = Arc::clone(&cancellation);
        let started = Instant::now();
        let worker = thread::spawn(move || {
            wait_child_with_timeout(test_child(command), Duration::from_secs(10), &request).unwrap()
        });
        thread::sleep(Duration::from_millis(80));
        cancellation.store(true, Ordering::SeqCst);
        let (status, _, _, was_cancelled) = worker.join().unwrap();
        assert!(status.is_none());
        assert!(was_cancelled);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn cancellation_registry_only_signals_active_execution() {
        let id = format!("test-{}", uuid::Uuid::new_v4());
        let (registration, cancellation) = register_execution(Some(id.clone())).unwrap();
        assert!(!cancel_execute_command("missing-execution".into()).unwrap());
        assert!(cancel_execute_command(id.clone()).unwrap());
        assert!(cancellation.load(Ordering::SeqCst));
        drop(registration);
        assert!(!cancel_execute_command(id).unwrap());
    }
}
