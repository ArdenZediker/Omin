use serde::Serialize;
use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Output;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

const MAX_FILES: usize = 500;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CAPTURE_BYTES: usize = 32 * 1024 * 1024;
const MAX_DIFF_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILE_DIFF_BYTES: usize = 1024 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(10);
static SNAPSHOTS: OnceLock<Mutex<HashMap<String, WorkspaceSnapshot>>> = OnceLock::new();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceChangesSummary {
    workspace_path: String,
    files: Vec<WorkspaceChangeFile>,
    total: usize,
    added: i64,
    deleted: i64,
    uncovered_paths: Vec<String>,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceChangeFile {
    path: String,
    absolute_path: String,
    status: String,
    additions: i64,
    deletions: i64,
    diff_content: Option<String>,
    unavailable_reason: Option<String>,
}

struct WorkspaceSnapshot {
    cwd: PathBuf,
    root: PathBuf,
    has_git: bool,
    git_dir: PathBuf,
    git_objects: PathBuf,
    private_dir: PathBuf,
    index_file: PathBuf,
    object_dir: PathBuf,
    before_tree: String,
    captured_files: HashMap<PathBuf, CapturedContent>,
    captured_bytes: usize,
}

struct Numstat {
    path: String,
    additions: i64,
    deletions: i64,
}

#[derive(Clone, PartialEq)]
enum CapturedContent {
    Missing,
    Text(String),
    Binary(Vec<u8>),
    Oversized(u64, Option<std::time::SystemTime>),
}

fn canonical_path(path: &Path) -> PathBuf {
    let resolved =
        path.canonicalize()
            .unwrap_or_else(|_| match (path.parent(), path.file_name()) {
                (Some(parent), Some(name)) if parent != path && !parent.as_os_str().is_empty() => {
                    canonical_path(parent).join(name)
                }
                _ => path.to_path_buf(),
            });
    #[cfg(windows)]
    {
        let text = resolved.to_string_lossy();
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(plain) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(plain);
        }
    }
    resolved
}

fn capture_content(path: &Path) -> CapturedContent {
    let Ok(metadata) = fs::metadata(path) else {
        return CapturedContent::Missing;
    };
    if !metadata.is_file() {
        return CapturedContent::Missing;
    }
    if metadata.len() > MAX_FILE_BYTES {
        return CapturedContent::Oversized(metadata.len(), metadata.modified().ok());
    }
    let Ok(file) = fs::File::open(path) else {
        return CapturedContent::Oversized(metadata.len(), metadata.modified().ok());
    };
    let mut bytes = Vec::with_capacity(metadata.len().min(MAX_FILE_BYTES) as usize + 1);
    if file
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return CapturedContent::Oversized(metadata.len(), metadata.modified().ok());
    }
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return CapturedContent::Oversized(bytes.len() as u64, metadata.modified().ok());
    }
    if bytes.contains(&0) {
        return CapturedContent::Binary(bytes);
    }
    match String::from_utf8(bytes) {
        Ok(text) => CapturedContent::Text(text),
        Err(error) => CapturedContent::Binary(error.into_bytes()),
    }
}

fn snapshots() -> &'static Mutex<HashMap<String, WorkspaceSnapshot>> {
    SNAPSHOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn output_text(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

async fn run_git_discovery(root: &Path, args: &[&OsStr]) -> Result<Output, String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(root).args(args).kill_on_drop(true);
    timeout(GIT_TIMEOUT, command.output())
        .await
        .map_err(|_| "git discovery timed out".to_string())?
        .map_err(|error| format!("failed to run git: {error}"))
}

async fn run_git(snapshot: &WorkspaceSnapshot, args: &[String]) -> Result<Output, String> {
    let mut command = Command::new("git");
    command
        .current_dir(&snapshot.root)
        .arg("--git-dir")
        .arg(&snapshot.git_dir)
        .arg("--work-tree")
        .arg(&snapshot.root)
        .args(args)
        .env("GIT_INDEX_FILE", &snapshot.index_file)
        .env("GIT_OBJECT_DIRECTORY", &snapshot.object_dir)
        .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", &snapshot.git_objects)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .kill_on_drop(true);
    timeout(GIT_TIMEOUT, command.output())
        .await
        .map_err(|_| "git workspace snapshot timed out".to_string())?
        .map_err(|error| format!("failed to run git: {error}"))
}

fn ensure_success(output: Output, command: &str) -> Result<Output, String> {
    if output.status.success() {
        Ok(output)
    } else {
        Err(format!(
            "git {command} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

async fn discover_git_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    let args = [
        OsStr::new("rev-parse"),
        OsStr::new("--git-path"),
        OsStr::new(name),
    ];
    let output = ensure_success(
        run_git_discovery(root, &args).await?,
        "rev-parse --git-path",
    )?;
    let path = PathBuf::from(output_text(&output));
    if path.is_absolute() {
        return Ok(path);
    }
    Ok(root.join(path))
}

async fn snapshot_tree(snapshot: &WorkspaceSnapshot) -> Result<String, String> {
    let added = run_git(
        snapshot,
        &[
            "add".to_string(),
            "--all".to_string(),
            "--ignore-errors".to_string(),
        ],
    )
    .await?;
    if !matches!(added.status.code(), Some(0 | 1)) {
        return Err(format!(
            "git add failed: {}",
            String::from_utf8_lossy(&added.stderr).trim()
        ));
    }
    let tree = ensure_success(
        run_git(snapshot, &["write-tree".to_string()]).await?,
        "write-tree",
    )?;
    Ok(output_text(&tree))
}

async fn create_snapshot(workspace_path: String) -> Result<Option<WorkspaceSnapshot>, String> {
    let workspace = PathBuf::from(workspace_path);
    if !workspace.is_dir() {
        return Ok(None);
    }
    let root_args = [OsStr::new("rev-parse"), OsStr::new("--show-toplevel")];
    let root_output = match run_git_discovery(&workspace, &root_args).await {
        Ok(output) if output.status.success() => output,
        _ => {
            let root = canonical_path(&workspace);
            let private_dir =
                std::env::temp_dir().join(format!("omni-workspace-changes-{}", Uuid::new_v4()));
            let object_dir = private_dir.join("objects");
            fs::create_dir_all(&object_dir)
                .map_err(|error| format!("cannot create snapshot directory: {error}"))?;
            return Ok(Some(WorkspaceSnapshot {
                cwd: root.clone(),
                root,
                has_git: false,
                git_dir: PathBuf::new(),
                git_objects: PathBuf::new(),
                private_dir,
                index_file: PathBuf::new(),
                object_dir,
                before_tree: String::new(),
                captured_files: HashMap::new(),
                captured_bytes: 0,
            }));
        }
    };
    let root = canonical_path(Path::new(&output_text(&root_output)));
    let git_dir_args = [OsStr::new("rev-parse"), OsStr::new("--absolute-git-dir")];
    let git_dir_output = ensure_success(
        run_git_discovery(&root, &git_dir_args).await?,
        "rev-parse --absolute-git-dir",
    )?;
    let git_dir = PathBuf::from(output_text(&git_dir_output));
    let git_objects = discover_git_path(&root, "objects").await?;
    let index_path = discover_git_path(&root, "index").await?;
    let private_dir =
        std::env::temp_dir().join(format!("omni-workspace-changes-{}", Uuid::new_v4()));
    let index_file = private_dir.join("index");
    let object_dir = private_dir.join("objects");
    fs::create_dir_all(&object_dir)
        .map_err(|error| format!("cannot create snapshot directory: {error}"))?;
    if index_path.is_file() {
        if let Err(error) = fs::copy(&index_path, &index_file) {
            let _ = fs::remove_dir_all(&private_dir);
            return Err(format!("cannot copy the repository index: {error}"));
        }
    }
    let mut snapshot = WorkspaceSnapshot {
        cwd: canonical_path(&workspace),
        root,
        has_git: true,
        git_dir,
        git_objects,
        private_dir,
        index_file,
        object_dir,
        before_tree: String::new(),
        captured_files: HashMap::new(),
        captured_bytes: 0,
    };
    match snapshot_tree(&snapshot).await {
        Ok(tree) => {
            snapshot.before_tree = tree;
            Ok(Some(snapshot))
        }
        Err(error) => {
            let _ = fs::remove_dir_all(&snapshot.private_dir);
            Err(error)
        }
    }
}

pub(crate) fn capture_filemod_target(target: &Path, workspace_path: Option<&str>) {
    let Ok(mut snapshots) = snapshots().lock() else {
        return;
    };
    for snapshot in snapshots.values_mut() {
        let target = canonical_path(target);
        if let Some(workspace) = workspace_path {
            if canonical_path(Path::new(workspace)) != snapshot.cwd {
                continue;
            }
        } else if !target.starts_with(&snapshot.root) {
            continue;
        }
        if !target.starts_with(&snapshot.root) && is_temporary_path(&target) {
            continue;
        }
        if snapshot.captured_files.contains_key(&target) {
            continue;
        }
        if snapshot.captured_files.len() >= MAX_FILES {
            continue;
        }
        let mut content = capture_content(&target);
        let bytes = match &content {
            CapturedContent::Text(text) => text.len(),
            CapturedContent::Binary(bytes) => bytes.len(),
            _ => 0,
        };
        if snapshot.captured_bytes.saturating_add(bytes) > MAX_CAPTURE_BYTES {
            let metadata = fs::metadata(&target).ok();
            content = CapturedContent::Oversized(
                metadata.as_ref().map_or(0, |metadata| metadata.len()),
                metadata.and_then(|metadata| metadata.modified().ok()),
            );
        } else {
            snapshot.captured_bytes += bytes;
        }
        snapshot.captured_files.insert(target, content);
    }
}

fn parse_numstat(data: &[u8]) -> Vec<Numstat> {
    data.split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
        .filter_map(|record| {
            let first = record.iter().position(|byte| *byte == b'\t')?;
            let second = first + 1 + record[first + 1..].iter().position(|byte| *byte == b'\t')?;
            Some(Numstat {
                path: String::from_utf8_lossy(&record[second + 1..]).into_owned(),
                additions: String::from_utf8_lossy(&record[..first])
                    .parse()
                    .unwrap_or(-1),
                deletions: String::from_utf8_lossy(&record[first + 1..second])
                    .parse()
                    .unwrap_or(-1),
            })
        })
        .collect()
}

fn parse_statuses(data: &[u8]) -> HashMap<String, String> {
    let mut result = HashMap::new();
    let mut records = data
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty());
    while let Some(status) = records.next() {
        if let Some(path) = records.next() {
            result.insert(
                String::from_utf8_lossy(path).into_owned(),
                String::from_utf8_lossy(status).into_owned(),
            );
        }
    }
    result
}

async fn blob_size(snapshot: &WorkspaceSnapshot, tree: &str, path: &str) -> Option<u64> {
    let args = vec![
        "ls-tree".to_string(),
        "-r".to_string(),
        "-l".to_string(),
        "-z".to_string(),
        tree.to_string(),
        "--".to_string(),
        format!(":(literal){path}"),
    ];
    let output = run_git(snapshot, &args).await.ok()?;
    if !output.status.success() {
        return None;
    }
    let record = output
        .stdout
        .split(|byte| *byte == 0)
        .find(|record| !record.is_empty())?;
    String::from_utf8_lossy(record.split(|byte| *byte == b'\t').next()?)
        .split_whitespace()
        .nth(3)?
        .parse()
        .ok()
}

fn absolute_display(root: &Path, path: &str) -> String {
    let separator = std::path::MAIN_SEPARATOR.to_string();
    root.join(path.replace('/', &separator))
        .to_string_lossy()
        .into_owned()
}

fn is_temporary_path(path: &Path) -> bool {
    path.starts_with(canonical_path(&std::env::temp_dir()))
}

async fn uncovered_paths(snapshot: &WorkspaceSnapshot, candidates: Vec<String>) -> Vec<String> {
    let root = &snapshot.root;
    let mut uncovered = Vec::new();
    for candidate in candidates.into_iter().take(1000) {
        let candidate_path = PathBuf::from(&candidate);
        let absolute = if candidate_path.is_absolute() {
            candidate_path
        } else {
            root.join(candidate_path)
        };
        let absolute = canonical_path(&absolute);
        if snapshot.captured_files.contains_key(&absolute) {
            continue;
        }
        let Ok(relative) = absolute.strip_prefix(root) else {
            if !is_temporary_path(&absolute) {
                uncovered.push(absolute.to_string_lossy().into_owned());
            }
            continue;
        };
        let path = relative.to_string_lossy().replace('\\', "/");
        let args = vec![
            "check-ignore".to_string(),
            "--quiet".to_string(),
            "--".to_string(),
            path,
        ];
        if run_git(snapshot, &args)
            .await
            .is_ok_and(|output| output.status.success())
        {
            uncovered.push(absolute.to_string_lossy().into_owned());
        }
    }
    uncovered.sort();
    uncovered.dedup();
    uncovered
}

async fn gitlink_paths(snapshot: &WorkspaceSnapshot) -> Result<Vec<PathBuf>, String> {
    let output = ensure_success(
        run_git(
            snapshot,
            &[
                "ls-files".to_string(),
                "--stage".to_string(),
                "-z".to_string(),
            ],
        )
        .await?,
        "ls-files --stage",
    )?;
    Ok(output
        .stdout
        .split(|byte| *byte == 0)
        .filter_map(|entry| {
            if !entry.starts_with(b"160000 ") {
                return None;
            }
            let offset = entry.iter().position(|byte| *byte == b'\t')?;
            Some(
                snapshot
                    .root
                    .join(String::from_utf8_lossy(&entry[offset + 1..]).as_ref()),
            )
        })
        .collect())
}

async fn ignored_path(snapshot: &WorkspaceSnapshot, path: &str) -> Result<bool, String> {
    let output = run_git(
        snapshot,
        &[
            "check-ignore".to_string(),
            "--quiet".to_string(),
            "--".to_string(),
            path.to_string(),
        ],
    )
    .await?;
    match output.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(format!(
            "git check-ignore failed: {}",
            String::from_utf8_lossy(&output.stderr)
        )),
    }
}

async fn finish_snapshot(
    snapshot: &WorkspaceSnapshot,
    observed_paths: Vec<String>,
) -> Result<WorkspaceChangesSummary, String> {
    let (mut stats, statuses, mut uncovered_paths, after_tree) = if snapshot.has_git {
        let after_tree = snapshot_tree(snapshot).await?;
        let numstat_args = vec![
            "diff".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--no-renames".to_string(),
            "--numstat".to_string(),
            "-z".to_string(),
            snapshot.before_tree.clone(),
            after_tree.clone(),
        ];
        let stats = parse_numstat(
            &ensure_success(run_git(snapshot, &numstat_args).await?, "diff --numstat")?.stdout,
        );
        let status_args = vec![
            "diff".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--no-renames".to_string(),
            "--name-status".to_string(),
            "-z".to_string(),
            snapshot.before_tree.clone(),
            after_tree.clone(),
        ];
        let statuses = parse_statuses(
            &ensure_success(run_git(snapshot, &status_args).await?, "diff --name-status")?.stdout,
        );
        let uncovered = uncovered_paths(snapshot, observed_paths.clone()).await;
        (stats, statuses, uncovered, Some(after_tree))
    } else {
        let captured_paths: std::collections::HashSet<PathBuf> =
            snapshot.captured_files.keys().cloned().collect();
        let uncovered = observed_paths
            .into_iter()
            .take(1000)
            .filter_map(|candidate| {
                let candidate = PathBuf::from(candidate);
                let absolute = if candidate.is_absolute() {
                    candidate
                } else {
                    snapshot.root.join(candidate)
                };
                let absolute = canonical_path(&absolute);
                ((absolute.starts_with(&snapshot.root) || !is_temporary_path(&absolute))
                    && !captured_paths.contains(&absolute))
                .then(|| absolute.to_string_lossy().into_owned())
            })
            .collect();
        (Vec::new(), HashMap::new(), uncovered, None)
    };
    stats.sort_by(|left, right| left.path.cmp(&right.path));
    let total = stats.len();
    let added: i64 = stats
        .iter()
        .filter(|item| item.additions > 0)
        .map(|item| item.additions)
        .sum();
    let deleted: i64 = stats
        .iter()
        .filter(|item| item.deletions > 0)
        .map(|item| item.deletions)
        .sum();
    let mut used_diff_bytes = 0usize;
    let mut files = Vec::new();

    if snapshot.has_git {
        let after_tree = after_tree
            .as_deref()
            .expect("git snapshot has an after tree");
        for item in stats.iter().take(MAX_FILES) {
            let status = statuses.get(&item.path).map(String::as_str).unwrap_or("M");
            let mut file = WorkspaceChangeFile {
                path: item.path.clone(),
                absolute_path: absolute_display(&snapshot.root, &item.path),
                status: match status {
                    "A" => "added",
                    "D" => "deleted",
                    "T" => "typeChanged",
                    _ => "modified",
                }
                .to_string(),
                additions: item.additions,
                deletions: item.deletions,
                diff_content: None,
                unavailable_reason: None,
            };
            if item.additions < 0 || item.deletions < 0 {
                file.unavailable_reason = Some("binary".to_string());
            } else {
                let before_size = blob_size(snapshot, &snapshot.before_tree, &item.path).await;
                let after_size = blob_size(snapshot, &after_tree, &item.path).await;
                if before_size.is_some_and(|size| size > MAX_FILE_BYTES)
                    || after_size.is_some_and(|size| size > MAX_FILE_BYTES)
                {
                    file.unavailable_reason = Some("oversized".to_string());
                } else if used_diff_bytes >= MAX_DIFF_BYTES {
                    file.unavailable_reason = Some("diffLimit".to_string());
                } else {
                    let args = vec![
                        "diff".to_string(),
                        "--no-ext-diff".to_string(),
                        "--no-textconv".to_string(),
                        "--no-color".to_string(),
                        "--no-renames".to_string(),
                        "--unified=3".to_string(),
                        snapshot.before_tree.clone(),
                        after_tree.to_string(),
                        "--".to_string(),
                        format!(":(literal){}", item.path),
                    ];
                    let diff = ensure_success(run_git(snapshot, &args).await?, "diff file")?;
                    if diff.stdout.len() > MAX_FILE_DIFF_BYTES
                        || used_diff_bytes.saturating_add(diff.stdout.len()) > MAX_DIFF_BYTES
                    {
                        file.unavailable_reason = Some("diffLimit".to_string());
                    } else {
                        used_diff_bytes += diff.stdout.len();
                        file.diff_content =
                            Some(String::from_utf8_lossy(&diff.stdout).into_owned());
                    }
                }
            }
            files.push(file);
        }
    }

    let git_paths: std::collections::HashSet<String> =
        stats.iter().map(|item| item.path.clone()).collect();
    let gitlinks = if snapshot.has_git {
        gitlink_paths(snapshot).await?
    } else {
        Vec::new()
    };
    let mut captured_count = 0usize;
    let mut captured_added = 0i64;
    let mut captured_deleted = 0i64;
    for (absolute, before) in &snapshot.captured_files {
        if !absolute.starts_with(&snapshot.root) && is_temporary_path(absolute) {
            continue;
        }
        let relative = absolute.strip_prefix(&snapshot.root).ok();
        let path = relative
            .map(|path| path.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| absolute.to_string_lossy().into_owned());
        if relative.is_some() && git_paths.contains(&path) {
            continue;
        }
        if snapshot.has_git && relative.is_some() {
            if gitlinks.iter().any(|link| absolute.starts_with(link))
                || !ignored_path(snapshot, &path).await?
            {
                continue;
            }
        }
        let after = capture_content(absolute);
        if before == &after {
            continue;
        }
        let status = match (before, &after) {
            (CapturedContent::Missing, _) => "added",
            (_, CapturedContent::Missing) => "deleted",
            _ => "modified",
        };
        let (additions, deletions, diff_content, unavailable_reason) = match (before, &after) {
            (CapturedContent::Oversized(..), _) | (_, CapturedContent::Oversized(..)) => {
                (-1, -1, None, Some("oversized".to_string()))
            }
            (CapturedContent::Binary(_), _) | (_, CapturedContent::Binary(_)) => {
                (-1, -1, None, Some("binary".to_string()))
            }
            (before, after) => {
                let old = match before {
                    CapturedContent::Text(text) => text.as_str(),
                    _ => "",
                };
                let new = match after {
                    CapturedContent::Text(text) => text.as_str(),
                    _ => "",
                };
                let diff = crate::office_export::compute_file_diff(old, new, &path);
                let fits = diff.diff_content.len() <= MAX_FILE_DIFF_BYTES
                    && used_diff_bytes.saturating_add(diff.diff_content.len()) <= MAX_DIFF_BYTES;
                if fits {
                    used_diff_bytes += diff.diff_content.len();
                }
                (
                    diff.insertions as i64,
                    diff.deletions as i64,
                    fits.then_some(diff.diff_content),
                    (!fits).then(|| "diffLimit".to_string()),
                )
            }
        };
        captured_count += 1;
        if additions > 0 {
            captured_added += additions;
        }
        if deletions > 0 {
            captured_deleted += deletions;
        }
        files.push(WorkspaceChangeFile {
            path: path.clone(),
            absolute_path: absolute.to_string_lossy().into_owned(),
            status: status.to_string(),
            additions,
            deletions,
            diff_content,
            unavailable_reason,
        });
    }
    uncovered_paths.retain(|path| !files.iter().any(|file| file.absolute_path == *path));
    files.sort_by(|left, right| left.path.cmp(&right.path));
    let total = total + captured_count;
    files.truncate(MAX_FILES);

    Ok(WorkspaceChangesSummary {
        workspace_path: snapshot.root.to_string_lossy().into_owned(),
        files,
        total,
        added: added + captured_added,
        deleted: deleted + captured_deleted,
        uncovered_paths,
        truncated: total > MAX_FILES,
    })
}

#[tauri::command]
pub(crate) async fn begin_workspace_changes(
    workspace_path: String,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn(async move {
        let Some(snapshot) = create_snapshot(workspace_path).await? else {
            return Ok(None);
        };
        let id = Uuid::new_v4().to_string();
        snapshots()
            .lock()
            .map_err(|_| "workspace snapshot registry is unavailable".to_string())?
            .insert(id.clone(), snapshot);
        Ok(Some(id))
    })
    .await
    .map_err(|error| format!("workspace snapshot task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn finish_workspace_changes(
    snapshot_id: String,
    observed_paths: Vec<String>,
) -> Result<Option<WorkspaceChangesSummary>, String> {
    let snapshot = snapshots()
        .lock()
        .map_err(|_| "workspace snapshot registry is unavailable".to_string())?
        .remove(&snapshot_id);
    let Some(snapshot) = snapshot else {
        return Ok(None);
    };
    tauri::async_runtime::spawn(async move {
        let result = finish_snapshot(&snapshot, observed_paths).await;
        let _ = fs::remove_dir_all(&snapshot.private_dir);
        result.map(Some)
    })
    .await
    .map_err(|error| format!("workspace diff task failed: {error}"))?
}

#[tauri::command]
pub(crate) fn discard_workspace_changes(snapshot_id: String) {
    let snapshot = snapshots()
        .lock()
        .ok()
        .and_then(|mut items| items.remove(&snapshot_id));
    if let Some(snapshot) = snapshot {
        let _ = fs::remove_dir_all(snapshot.private_dir);
    }
}

#[cfg(test)]
#[path = "workspace_changes_tests.rs"]
mod tests;
