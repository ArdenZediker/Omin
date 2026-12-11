use crate::workspace_files;

#[tauri::command]
pub(crate) async fn create_project_workspace(
    app: tauri::AppHandle,
    title: String,
    root_path: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = match root_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(value) => std::path::PathBuf::from(value),
            None => crate::storage_paths::resolve_data_root(&app)?.join("spaces"),
        };
        std::fs::create_dir_all(&root)
            .map_err(|error| format!("无法创建空间存储目录 {}：{error}", root.display()))?;

        let mut folder_name: String = title
            .trim()
            .chars()
            .map(|character| {
                if character.is_control()
                    || ['<', '>', ':', '"', '/', '\\', '|', '?', '*'].contains(&character)
                {
                    '-'
                } else {
                    character
                }
            })
            .collect();
        folder_name = folder_name
            .trim()
            .trim_end_matches(|character| character == '.' || character == ' ')
            .to_string();
        if folder_name.is_empty() {
            folder_name = "新空间".to_string();
        }
        let device_name = folder_name
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        if matches!(
            device_name.as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        ) {
            folder_name.insert(0, '_');
        }

        for suffix in 1..=10_000 {
            let candidate_name = if suffix == 1 {
                folder_name.clone()
            } else {
                format!("{folder_name}-{suffix}")
            };
            let candidate = root.join(candidate_name);
            match std::fs::create_dir(&candidate) {
                Ok(()) => return Ok(candidate.to_string_lossy().into_owned()),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => {
                    return Err(format!("无法创建空间目录 {}：{error}", candidate.display()))
                }
            }
        }

        Err("无法生成唯一的空间目录名称，请更换空间名称".to_string())
    })
    .await
    .map_err(|error| format!("创建空间目录失败：{error}"))?
}

#[tauri::command]
pub(crate) async fn list_workspace_open_apps(
) -> Result<Vec<crate::workspace_launcher::WorkspaceOpenApp>, String> {
    tauri::async_runtime::spawn_blocking(crate::workspace_launcher::list_workspace_open_apps)
        .await
        .map_err(|error| format!("读取打开方式失败：{error}"))?
}

#[tauri::command]
pub(crate) async fn workspace_open_app_icon(app_id: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::workspace_launcher::workspace_open_app_icon(&app_id)
    })
    .await
    .map_err(|error| format!("读取应用图标失败：{error}"))?
}

#[tauri::command]
pub(crate) async fn open_workspace_with(
    app: tauri::AppHandle,
    path: String,
    app_id: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::workspace_launcher::open_workspace_with(&app, &path, &app_id)
    })
    .await
    .map_err(|error| format!("打开项目失败：{error}"))?
}

#[tauri::command]
pub(crate) fn list_workspace_files(
    project_path: Option<String>,
    glob: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<workspace_files::WorkspaceFileEntry>, String> {
    workspace_files::list_files(project_path, glob, limit)
}

#[tauri::command]
pub(crate) fn read_workspace_file(
    project_path: Option<String>,
    path: String,
    max_chars: Option<usize>,
    offset_chars: Option<usize>,
    limit_chars: Option<usize>,
) -> Result<workspace_files::ReadFileResult, String> {
    workspace_files::read_file(project_path, path, max_chars, offset_chars, limit_chars)
}

/// 读取文件原始字节（ArrayBuffer），供前端 file-viewer 预览器消费。
#[tauri::command]
pub(crate) fn read_file_bytes(
    project_path: Option<String>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let bytes = workspace_files::read_file_bytes(project_path, path)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) fn copy_file_to_store(
    src: String,
    dst: String,
) -> Result<workspace_files::CopyFileResult, String> {
    let _operation = crate::database::maintenance::operation()?;
    workspace_files::copy_file_to_store(&src, &dst)
}

/// 前端从剪贴板粘贴非图片文件时，把二进制内容写到应用数据目录并返回绝对路径。
#[tauri::command]
pub(crate) fn write_pasted_attachment(
    app: tauri::AppHandle,
    name: String,
    bytes: Vec<u8>,
) -> Result<workspace_files::CopyFileResult, String> {
    let _operation = crate::database::maintenance::operation()?;
    workspace_files::write_pasted_attachment(&app, &name, &bytes)
}

#[tauri::command]
pub(crate) fn search_workspace_files(
    project_path: Option<String>,
    pattern: String,
    path: Option<String>,
    glob: Option<String>,
    literal: Option<bool>,
    ignore_case: Option<bool>,
    context: Option<usize>,
    limit: Option<usize>,
) -> Result<Vec<workspace_files::WorkspaceSearchMatch>, String> {
    workspace_files::search_files(
        project_path,
        pattern,
        path,
        glob,
        literal,
        ignore_case,
        context,
        limit,
    )
}

#[tauri::command]
pub(crate) fn read_project_agents_md(project_path: Option<String>) -> String {
    let raw = match project_path {
        Some(value) => value.trim().to_string(),
        None => return String::new(),
    };
    if raw.is_empty() {
        return String::new();
    }
    let root = std::path::Path::new(&raw);
    let override_md = root.join("AGENTS.override.md");
    if override_md.exists() {
        return std::fs::read_to_string(&override_md).unwrap_or_default();
    }
    let agents_md = root.join("AGENTS.md");
    if agents_md.exists() {
        return std::fs::read_to_string(&agents_md).unwrap_or_default();
    }
    String::new()
}
