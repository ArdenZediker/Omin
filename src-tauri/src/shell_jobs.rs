//! 进程内后台 Shell 任务注册表。
//!
//! 安全边界：
//! - `start` 只接收前端确认门批准后的命令；这里不重复做危险命令判断。
//! - 状态只保存在当前 Omni 进程内，应用退出后历史任务不可查询，不做重启恢复。
//! - 停止只会终止直接 shell 进程；派生后代进程和已发生的外部副作用无法由此保证终止。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use crate::shellcmd::{
    build_shell_command, check_shell_dispatch, register_execution, scrub_environment,
    CREATE_NO_WINDOW,
};

/// 同时运行的后台任务上限，防止模型批量启动导致资源耗尽。
pub(crate) const MAX_RUNNING_JOBS: usize = 8;
/// 终态任务保留数量；新任务启动时回收最旧的已完成记录。
pub(crate) const MAX_FINISHED_JOBS: usize = 20;
/// 每个任务保留的输出字符上限。
pub(crate) const JOB_OUTPUT_MAX_CHARS: usize = 100_000;
/// 停止后等待直接进程退出的宽限时间。
const STOP_GRACE: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ShellJobStatus {
    Running,
    Completed,
    Failed,
    Stopped,
}

impl ShellJobStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }
}

#[derive(Debug)]
pub(crate) struct ShellJob {
    pub id: String,
    pub session_id: String,
    pub command: String,
    pub status: ShellJobStatus,
    pub exit_code: Option<i32>,
    pub started_at_ms: u128,
    pub finished_at_ms: Option<u128>,
    pub stop_requested: bool,
    pub offset: usize,
    pub output: Arc<Mutex<String>>,
    pub exec_cancellation: Mutex<Option<Arc<std::sync::atomic::AtomicBool>>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobStartInput {
    pub command: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub shell_path: Option<String>,
    #[serde(default)]
    pub sandbox_mode: Option<crate::sandbox::SandboxMode>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobStartResult {
    pub job_id: String,
    status: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobOutputInput {
    pub job_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub from_offset: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobOutputResult {
    pub job_id: String,
    status: String,
    pub output: String,
    pub offset: usize,
    pub truncated_prefix: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobListInput {
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobSummary {
    pub job_id: String,
    status: String,
    pub command: String,
    pub exit_code: Option<i32>,
    pub started_at_ms: u128,
    pub finished_at_ms: Option<u128>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobStopInput {
    pub job_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellJobStopResult {
    pub job_id: String,
    pub stopped: bool,
    status: String,
}

fn jobs() -> &'static Mutex<HashMap<String, Arc<Mutex<ShellJob>>>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Arc<Mutex<ShellJob>>>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn lock_job(job_id: &str) -> Result<Arc<Mutex<ShellJob>>, String> {
    let jobs = jobs()
        .lock()
        .map_err(|_| "后台任务登记锁失败".to_string())?;
    jobs.get(job_id)
        .cloned()
        .ok_or_else(|| "后台任务不存在或已因应用退出失效".to_string())
}

fn owner_matches(job: &ShellJob, session_id: Option<&str>) -> bool {
    match session_id.map(str::trim).filter(|value| !value.is_empty()) {
        Some(session_id) => job.session_id == session_id,
        None => true,
    }
}

fn push_job_output(job: &mut ShellJob, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    let mut output = job
        .output
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    output.push_str(chunk);
    let char_count = output.chars().count();
    if char_count > JOB_OUTPUT_MAX_CHARS {
        let tail = output
            .chars()
            .skip(char_count - JOB_OUTPUT_MAX_CHARS)
            .collect::<String>();
        *output = tail;
        job.offset = job
            .offset
            .max(output.chars().count() - JOB_OUTPUT_MAX_CHARS);
    }
}

fn collect_job_output(job: &ShellJob, from_offset: usize) -> (String, usize, bool) {
    let output = job
        .output
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let chars = output.chars().collect::<Vec<_>>();
    let from_offset = from_offset.min(chars.len());
    let pending = chars[from_offset..].iter().collect::<String>();
    (pending, chars.len(), from_offset < chars.len())
}

fn prune_finished_jobs(jobs: &mut HashMap<String, Arc<Mutex<ShellJob>>>) {
    let finished = jobs
        .values()
        .filter_map(|job_arc| {
            let job = job_arc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if job.status == ShellJobStatus::Running {
                None
            } else {
                Some((
                    job.finished_at_ms.unwrap_or(job.started_at_ms),
                    job.id.clone(),
                ))
            }
        })
        .collect::<Vec<_>>();
    if finished.len() <= MAX_FINISHED_JOBS {
        return;
    }
    let mut finished = finished;
    finished.sort();
    let remove_count = finished.len() - MAX_FINISHED_JOBS;
    for (_, job_id) in finished.into_iter().take(remove_count) {
        jobs.remove(&job_id);
    }
}

fn run_background_job(job_arc: Arc<Mutex<ShellJob>>, input: ShellJobStartInput) {
    thread::spawn(move || {
        let result = execute_background_command(&input, &job_arc);
        let mut job = job_arc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (status, exit_code) = match result {
            Ok((status, exit_code)) => (status, exit_code),
            Err(error) => {
                push_job_output(&mut job, &format!("\n[后台任务启动失败：{error}]"));
                (ShellJobStatus::Failed, Some(-1))
            }
        };
        if job.status == ShellJobStatus::Running {
            job.status = status;
            job.exit_code = exit_code;
        }
        job.finished_at_ms = Some(now_ms());
        // 先释放 job mutex，再获取全局 registry 锁，避免与
        // shell_job_start / shell_job_list 的锁顺序相反导致死锁。
        drop(job);
        if let Ok(mut jobs) = jobs().lock() {
            prune_finished_jobs(&mut jobs);
        }
    });
}

fn execute_background_command(
    input: &ShellJobStartInput,
    job_arc: &Arc<Mutex<ShellJob>>,
) -> Result<(ShellJobStatus, Option<i32>), String> {
    let sandbox_mode = crate::shellcmd::resolve_sandbox_mode(input.sandbox_mode, None);
    if sandbox_mode.is_confined() {
        return Err(
            "沙箱模式的后台任务暂不支持增量输出；请使用 danger-full-access 或改为前台执行"
                .to_string(),
        );
    }

    let mut cmd = build_shell_command(&input.command, input.shell_path.as_deref())?;
    scrub_environment(&mut cmd);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Some(cwd) = input
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let path = std::path::Path::new(cwd);
        if !path.is_dir() {
            return Err(format!("工作目录不存在：{cwd}"));
        }
        cmd.current_dir(path);
    }

    let job_id = job_arc
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .id
        .clone();
    let (registration, cancellation) = register_execution(Some(job_id.clone()))?;
    {
        let job = job_arc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *job.exec_cancellation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::clone(&cancellation));
        if job.stop_requested {
            cancellation.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    check_shell_dispatch(&cancellation)?;
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("无法启动命令：{error}"))?;
    let stdout = child.stdout.take().ok_or("子进程标准输出未打开")?;
    let stderr = child.stderr.take().ok_or("子进程标准错误未打开")?;
    let reader_job = Arc::clone(job_arc);
    thread::spawn(move || {
        for pipe in [Box::new(stdout) as Box<dyn Read + Send>, Box::new(stderr)] {
            let mut pipe = pipe;
            let mut chunk = [0u8; 4096];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(size) => {
                        let text = String::from_utf8_lossy(&chunk[..size]);
                        let mut job = reader_job
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        push_job_output(&mut job, &text);
                    }
                    Err(_) => break,
                }
            }
        }
    });

    let mut stop_requested = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if cancellation.load(std::sync::atomic::Ordering::SeqCst) => {
                stop_requested = true;
                let _ = child.kill();
                let waited = child
                    .wait()
                    .map_err(|error| format!("回收已停止任务失败：{error}"))?;
                break Some(waited);
            }
            Ok(None) => {
                thread::sleep(Duration::from_millis(50));
                let should_stop = job_arc
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .stop_requested;
                if should_stop {
                    stop_requested = true;
                    cancellation.store(true, std::sync::atomic::Ordering::SeqCst);
                    // Git Bash 的直接子进程就是执行当前命令的 shell。停止请求已经过审批，
                    // 这里应立即终止它；宽限等待交给 shell_job_stop 观察终态。
                    let _ = child.kill();
                    let waited = child
                        .wait()
                        .map_err(|error| format!("回收已停止任务失败：{error}"))?;
                    break Some(waited);
                }
            }
            Err(error) => return Err(format!("等待后台任务失败：{error}")),
        }
    };
    drop(registration);
    let exit_code = status.and_then(|status| status.code());
    let result_status = if stop_requested {
        ShellJobStatus::Stopped
    } else if exit_code == Some(0) {
        ShellJobStatus::Completed
    } else {
        ShellJobStatus::Failed
    };
    Ok((result_status, exit_code))
}

#[tauri::command]
pub(crate) fn shell_job_start(input: ShellJobStartInput) -> Result<ShellJobStartResult, String> {
    if input.command.trim().is_empty() {
        return Err("命令不能为空".to_string());
    }
    let mut jobs = jobs()
        .lock()
        .map_err(|_| "后台任务登记锁失败".to_string())?;
    let running_count = jobs
        .values()
        .filter(|job_arc| {
            job_arc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .status
                == ShellJobStatus::Running
        })
        .count();
    if running_count >= MAX_RUNNING_JOBS {
        return Err(format!(
            "后台任务已达上限（{MAX_RUNNING_JOBS}）；请先等待或停止任务"
        ));
    }
    prune_finished_jobs(&mut jobs);
    let job_id = uuid::Uuid::new_v4().to_string();
    let job = ShellJob {
        id: job_id.clone(),
        session_id: input
            .session_id
            .clone()
            .unwrap_or_else(|| "default".to_string()),
        command: input.command.clone(),
        status: ShellJobStatus::Running,
        exit_code: None,
        started_at_ms: now_ms(),
        finished_at_ms: None,
        stop_requested: false,
        offset: 0,
        output: Arc::new(Mutex::new(String::new())),
        exec_cancellation: Mutex::new(None),
    };
    let job_arc = Arc::new(Mutex::new(job));
    jobs.insert(job_id.clone(), Arc::clone(&job_arc));
    run_background_job(job_arc, input);
    Ok(ShellJobStartResult {
        job_id,
        status: ShellJobStatus::Running.as_str().to_string(),
    })
}

#[tauri::command]
pub(crate) fn shell_job_output(input: ShellJobOutputInput) -> Result<ShellJobOutputResult, String> {
    let job_arc = lock_job(&input.job_id)?;
    let job = job_arc
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !owner_matches(&job, input.session_id.as_deref()) {
        return Err("后台任务不属于当前会话".to_string());
    }
    let requested_offset = input.from_offset.unwrap_or(job.offset);
    let (output, offset, truncated_prefix) = collect_job_output(&job, requested_offset);
    let status = job.status.as_str().to_string();
    Ok(ShellJobOutputResult {
        job_id: job.id.clone(),
        status,
        output,
        offset,
        truncated_prefix,
    })
}

#[tauri::command]
pub(crate) fn shell_job_list(input: ShellJobListInput) -> Result<Vec<ShellJobSummary>, String> {
    let jobs = jobs()
        .lock()
        .map_err(|_| "后台任务登记锁失败".to_string())?;
    let mut summaries = jobs
        .values()
        .map(|job_arc| {
            job_arc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        })
        .filter(|job| owner_matches(&job, input.session_id.as_deref()))
        .map(|job| ShellJobSummary {
            job_id: job.id.clone(),
            status: job.status.as_str().to_string(),
            command: job.command.clone(),
            exit_code: job.exit_code,
            started_at_ms: job.started_at_ms,
            finished_at_ms: job.finished_at_ms,
        })
        .collect::<Vec<_>>();
    summaries.sort_by_key(|summary| summary.started_at_ms);
    Ok(summaries)
}

#[tauri::command]
pub(crate) fn shell_job_stop(input: ShellJobStopInput) -> Result<ShellJobStopResult, String> {
    let job_arc = lock_job(&input.job_id)?;
    {
        let mut job = job_arc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !owner_matches(&job, input.session_id.as_deref()) {
            return Err("后台任务不属于当前会话".to_string());
        }
        if job.status != ShellJobStatus::Running {
            return Ok(ShellJobStopResult {
                job_id: job.id.clone(),
                stopped: false,
                status: job.status.as_str().to_string(),
            });
        }
        job.stop_requested = true;
        if let Some(cancellation) = job
            .exec_cancellation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
        {
            cancellation.store(true, std::sync::atomic::Ordering::SeqCst);
        };
    }

    let mut stopped = false;
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline {
        let job = job_arc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if job.status != ShellJobStatus::Running {
            stopped = true;
            break;
        }
        drop(job);
        thread::sleep(Duration::from_millis(20));
    }
    let job = job_arc
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(ShellJobStopResult {
        job_id: job.id.clone(),
        stopped,
        status: job.status.as_str().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start_test_job(command: &str) -> String {
        shell_job_start(ShellJobStartInput {
            command: command.to_string(),
            session_id: Some("job-session".to_string()),
            cwd: None,
            shell_path: None,
            sandbox_mode: Some(crate::sandbox::SandboxMode::DangerFullAccess),
        })
        .unwrap()
        .job_id
    }

    fn read_job(job_id: &str) -> ShellJobOutputResult {
        shell_job_output(ShellJobOutputInput {
            job_id: job_id.to_string(),
            session_id: Some("job-session".to_string()),
            from_offset: None,
        })
        .unwrap()
    }

    fn stop_job(job_id: &str) -> ShellJobStopResult {
        shell_job_stop(ShellJobStopInput {
            job_id: job_id.to_string(),
            session_id: Some("job-session".to_string()),
        })
        .unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn start_output_and_stop_lifecycle_works() {
        let job_id = start_test_job("echo job-ready && sleep 2");
        let mut saw_output = false;
        for _ in 0..50 {
            if read_job(&job_id).output.contains("job-ready") {
                saw_output = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(saw_output, "job output={:?}", read_job(&job_id).output);

        let stopped = stop_job(&job_id);
        assert!(
            stopped.stopped,
            "status={}, output={:?}",
            stopped.status,
            read_job(&job_id).output
        );
        assert_eq!(stopped.status, "stopped");
    }

    #[cfg(unix)]
    #[test]
    fn start_output_and_stop_lifecycle_works() {
        let job_id = start_test_job("echo job-ready && sleep 30");
        let mut saw_output = false;
        for _ in 0..50 {
            if read_job(&job_id).output.contains("job-ready") {
                saw_output = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        assert!(saw_output, "job output={:?}", read_job(&job_id).output);
        let stopped = stop_job(&job_id);
        assert!(stopped.stopped);
        assert_eq!(stopped.status, "stopped");
    }

    #[test]
    fn output_and_stop_respect_session_ownership() {
        let job_id = start_test_job("echo owned");
        let output_error = shell_job_output(ShellJobOutputInput {
            job_id: job_id.clone(),
            session_id: Some("other-session".to_string()),
            from_offset: None,
        })
        .unwrap_err();
        assert!(output_error.contains("不属于当前会话"));
        let stop_error = shell_job_stop(ShellJobStopInput {
            job_id,
            session_id: Some("other-session".to_string()),
        })
        .unwrap_err();
        assert!(stop_error.contains("不属于当前会话"));
        thread::sleep(Duration::from_millis(200));
    }

    #[test]
    fn completed_job_sets_exit_code_and_status() {
        let command = if cfg!(windows) { "exit 7" } else { "exit 7" };
        let job_id = start_test_job(command);
        for _ in 0..100 {
            if read_job(&job_id).status != "running" {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let summary = shell_job_list(ShellJobListInput {
            session_id: Some("job-session".to_string()),
        })
        .unwrap()
        .into_iter()
        .find(|job| job.job_id == job_id);
        let summary = summary.expect("job should remain listed");
        assert_eq!(summary.status, "failed");
        assert_eq!(summary.exit_code, Some(7));
    }
}
