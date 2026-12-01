use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};
use tar::{Archive, Builder, EntryType, Header};
use tauri::{AppHandle, Manager};

const DEFAULT_WORKBUDDY_EXPERT_CATALOG_URL: &str = "https://acc-1258344699.cos.accelerate.myqcloud.com/workbuddy/expert-marketplace/expert_center.json";
const DEFAULT_WORKBUDDY_EXPERT_BUNDLE_BASE_URL: &str =
    "https://acc-1258344699.cos.accelerate.myqcloud.com/workbuddy/expert-marketplace/bundles";
const ALLOWED_BUNDLE_HOST: &str = "acc-1258344699.cos.accelerate.myqcloud.com";

const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EXPANDED_BYTES: u64 = 128 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FILES: usize = 1000;
const MAX_PREVIEW_TEXT_BYTES: usize = 8 * 1024 * 1024;
const MAX_CATALOG_BYTES: u64 = 12 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportedPackageFile {
    path: String,
    size: u64,
    text: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportedExpertPackage {
    package_id: String,
    package_path: String,
    sha256: String,
    compressed_size: u64,
    expanded_size: u64,
    files: Vec<ImportedPackageFile>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredExpertPackage {
    package_id: String,
    package_path: String,
    sha256: String,
    compressed_size: u64,
    expanded_size: u64,
}

struct PackageFile {
    path: String,
    bytes: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbuddyExpertCatalog {
    categories: Vec<serde_json::Value>,
    experts: Vec<serde_json::Value>,
    meta: serde_json::Value,
    source_url: String,
    fetched_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbuddyExpertDownloadRequest {
    plugin: String,
    expected_sha256: Option<String>,
    updated_at: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkbuddyExpertDownload {
    path: String,
    sha256: String,
    compressed_size: u64,
    integrity: String,
}

fn workbuddy_http_client(
    timeout: std::time::Duration,
) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let target = attempt.url();
            if target.scheme() == "https" && target.host_str() == Some(ALLOWED_BUNDLE_HOST) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|error| error.to_string())
}

fn validate_plugin_name(value: &str) -> Result<(), String> {
    let plugin = value.trim();
    if plugin.is_empty()
        || plugin.len() > 128
        || !plugin.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '-' || character == '_'
        })
    {
        return Err("专家包名无效".to_string());
    }
    Ok(())
}

fn validate_sha256(value: Option<&String>) -> Result<(), String> {
    let Some(expected) = value else { return Ok(()) };
    let normalized = expected.trim();
    if normalized.len() != 64
        || !normalized
            .chars()
            .all(|character| character.is_ascii_hexdigit())
    {
        return Err("预期 SHA-256 格式无效".to_string());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn fetch_workbuddy_expert_catalog() -> Result<WorkbuddyExpertCatalog, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<WorkbuddyExpertCatalog, String> {
        let response = workbuddy_http_client(std::time::Duration::from_secs(30))
            .map_err(|error| format!("创建目录请求客户端失败：{error}"))?
            .get(DEFAULT_WORKBUDDY_EXPERT_CATALOG_URL)
            .send()
            .map_err(|error| format!("获取 WorkBuddy 专家目录失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!("WorkBuddy 专家目录接口返回 {}", response.status()));
        }
        if response
            .content_length()
            .is_some_and(|size| size > MAX_CATALOG_BYTES)
        {
            return Err("WorkBuddy 专家目录超过 12 MiB 限制".to_string());
        }
        let mut limited_response = response.take(MAX_CATALOG_BYTES + 1);
        let mut bytes = Vec::new();
        limited_response
            .read_to_end(&mut bytes)
            .map_err(|error| format!("读取 WorkBuddy 专家目录失败：{error}"))?;
        if bytes.len() as u64 > MAX_CATALOG_BYTES {
            return Err("WorkBuddy 专家目录超过 12 MiB 限制".to_string());
        }
        let payload: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|error| format!("WorkBuddy 专家目录不是有效 JSON：{error}"))?;
        let categories = payload
            .get("categories")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .ok_or_else(|| "WorkBuddy 专家目录缺少 categories".to_string())?;
        let experts = payload
            .get("experts")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .ok_or_else(|| "WorkBuddy 专家目录缺少 experts".to_string())?;
        if categories.len() > 500 || experts.len() > 5000 {
            return Err("WorkBuddy 专家目录超过大小限制".to_string());
        }
        Ok(WorkbuddyExpertCatalog {
            categories,
            meta: payload.get("meta").cloned().unwrap_or_else(|| {
                serde_json::json!({
                    "lastUpdated": payload.get("lastUpdated").cloned().unwrap_or_default(),
                    "count": experts.len(),
                })
            }),
            experts,
            source_url: DEFAULT_WORKBUDDY_EXPERT_CATALOG_URL.to_string(),
            fetched_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or_default(),
        })
    })
    .await
    .map_err(|error| format!("WorkBuddy 专家目录任务失败：{error}"))?
}

#[tauri::command]
pub(crate) async fn download_workbuddy_expert_package(
    request: WorkbuddyExpertDownloadRequest,
    app: AppHandle,
) -> Result<WorkbuddyExpertDownload, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<WorkbuddyExpertDownload, String> {
        validate_plugin_name(&request.plugin)?;
        validate_sha256(request.expected_sha256.as_ref())?;
        let url = format!(
            "{DEFAULT_WORKBUDDY_EXPERT_BUNDLE_BASE_URL}/{plugin}.tar.gz",
            plugin = request.plugin.trim()
        );
        let url = reqwest::Url::parse(&url).map_err(|error| format!("专家包地址无效：{error}"))?;
        if url.scheme() != "https"
            || url.host_str() != Some(ALLOWED_BUNDLE_HOST)
            || url.path()
                != format!(
                    "/workbuddy/expert-marketplace/bundles/{plugin}.tar.gz",
                    plugin = request.plugin.trim()
                )
        {
            return Err("专家包地址不在允许的 WorkBuddy 域名内".to_string());
        }

        let cache_root = app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("expert-library")
            .join("downloads");
        fs::create_dir_all(&cache_root)
            .map_err(|error| format!("创建专家包下载目录失败：{error}"))?;
        let plugin = request.plugin.trim();
        let revision = request
            .updated_at
            .as_deref()
            .unwrap_or("current")
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(32)
            .collect::<String>();
        let target_path = cache_root.join(format!("{plugin}-{revision}.tar.gz"));
        if target_path.is_file() {
            let cached_size = fs::metadata(&target_path)
                .map_err(|error| error.to_string())?
                .len();
            if cached_size <= MAX_ARCHIVE_BYTES {
                let cached_digest = hash_file(&target_path)?;
                if request
                    .expected_sha256
                    .as_ref()
                    .is_none_or(|expected| cached_digest.eq_ignore_ascii_case(expected.trim()))
                {
                    return Ok(WorkbuddyExpertDownload {
                        path: target_path.to_string_lossy().into_owned(),
                        sha256: cached_digest,
                        compressed_size: cached_size,
                        integrity: if request.expected_sha256.is_some() {
                            "catalog-sha256-verified".to_string()
                        } else {
                            "unverified-source".to_string()
                        },
                    });
                }
            }
        }

        let client = workbuddy_http_client(std::time::Duration::from_secs(300))
            .map_err(|error| format!("创建专家包下载客户端失败：{error}"))?;
        let mut response = client
            .get(url)
            .send()
            .map_err(|error| format!("下载 WorkBuddy 专家包失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!("WorkBuddy 专家包接口返回 {}", response.status()));
        }
        if response.url().scheme() != "https"
            || response.url().host_str() != Some(ALLOWED_BUNDLE_HOST)
            || response.url().path()
                != format!(
                    "/workbuddy/expert-marketplace/bundles/{plugin}.tar.gz",
                    plugin = request.plugin.trim()
                )
        {
            return Err("WorkBuddy 专家包重定向到了未允许的地址".to_string());
        }
        let content_length = response
            .content_length()
            .ok_or_else(|| "WorkBuddy 专家包没有明确的下载大小".to_string())?;
        if content_length > MAX_ARCHIVE_BYTES {
            return Err("WorkBuddy 专家包超过 64 MiB 限制".to_string());
        }
        let temporary_path = cache_root.join(format!(".{plugin}.{}.part", uuid::Uuid::new_v4()));
        let mut output = File::create(&temporary_path)
            .map_err(|error| format!("创建专家包临时文件失败：{error}"))?;
        let mut hasher = Sha256::new();
        let mut downloaded_size = 0u64;
        let download_result = loop {
            let mut chunk = [0u8; 64 * 1024];
            match response.read(&mut chunk) {
                Ok(0) => break Ok(()),
                Ok(size) => {
                    downloaded_size = downloaded_size.saturating_add(size as u64);
                    if downloaded_size > MAX_ARCHIVE_BYTES {
                        break Err("WorkBuddy 专家包超过 64 MiB 限制".to_string());
                    }
                    hasher.update(&chunk[..size]);
                    if let Err(error) = output.write_all(&chunk[..size]) {
                        break Err(format!("写入专家包临时文件失败：{error}"));
                    }
                }
                Err(error) => break Err(format!("下载专家包数据失败：{error}")),
            }
        };
        let flush_result = output
            .flush()
            .map_err(|error| format!("刷新专家包临时文件失败：{error}"));
        drop(output);
        let digest = format!("{:x}", hasher.finalize());
        if request
            .expected_sha256
            .as_ref()
            .is_some_and(|expected| !digest.eq_ignore_ascii_case(expected.trim()))
        {
            let _ = fs::remove_file(&temporary_path);
            return Err("WorkBuddy 专家包 SHA-256 与目录声明不一致".to_string());
        }
        let integrity = if request.expected_sha256.is_some() {
            "catalog-sha256-verified"
        } else {
            "unverified-source"
        };
        let result = download_result.and(flush_result);
        if result.is_err() {
            let _ = fs::remove_file(&temporary_path);
            result?;
        }
        if downloaded_size != content_length {
            let _ = fs::remove_file(&temporary_path);
            return Err(format!(
                "WorkBuddy 专家包下载大小不一致：预期 {content_length}，实际 {downloaded_size}"
            ));
        }
        if target_path.exists() {
            fs::remove_file(&target_path)
                .map_err(|error| format!("替换过期专家包缓存失败：{error}"))?;
        }
        fs::rename(&temporary_path, &target_path)
            .map_err(|error| format!("保存专家包失败：{error}"))?;
        Ok(WorkbuddyExpertDownload {
            path: target_path.to_string_lossy().into_owned(),
            sha256: digest,
            compressed_size: downloaded_size,
            integrity: integrity.to_string(),
        })
    })
    .await
    .map_err(|error| format!("WorkBuddy 专家包下载任务失败：{error}"))?
}

fn hash_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|error| format!("读取专家包缓存失败：{error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let size = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if size == 0 {
            break;
        }
        hasher.update(&buffer[..size]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[tauri::command]
pub(crate) fn inspect_workbuddy_expert_package(
    path: String,
) -> Result<ImportedExpertPackage, String> {
    let source = PathBuf::from(path.trim());
    if !source.exists() {
        return Err("所选 WorkBuddy 专家包不存在".to_string());
    }
    let source_size = if source.is_dir() {
        None
    } else {
        Some(
            fs::metadata(&source)
                .map_err(|error| error.to_string())?
                .len(),
        )
    };
    let mut files = if source.is_dir() {
        read_directory(&source)?
    } else {
        read_archive(&source)?
    };
    if files.is_empty() {
        return Err("专家包中没有可导入的文件".to_string());
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    let expanded_size = files
        .iter()
        .map(|file| file.bytes.len() as u64)
        .sum::<u64>();
    let digest = package_digest(&files);
    let package_id = format!("workbuddy-{digest}");
    let source_size = source_size.unwrap_or(expanded_size);

    let mut preview_text_bytes = 0usize;
    let preview_files = files
        .into_iter()
        .map(|file| {
            let size = file.bytes.len() as u64;
            let text = if is_preview_text(&file.path)
                && preview_text_bytes.saturating_add(file.bytes.len()) <= MAX_PREVIEW_TEXT_BYTES
            {
                preview_text_bytes += file.bytes.len();
                String::from_utf8(file.bytes).ok()
            } else {
                None
            };
            ImportedPackageFile {
                path: file.path,
                size,
                text,
            }
        })
        .collect();
    Ok(ImportedExpertPackage {
        package_id,
        package_path: source.to_string_lossy().into_owned(),
        sha256: digest,
        compressed_size: source_size,
        expanded_size,
        files: preview_files,
    })
}

#[tauri::command]
pub(crate) fn store_workbuddy_expert_package(
    path: String,
    expected_sha256: String,
    app: AppHandle,
) -> Result<StoredExpertPackage, String> {
    let source = PathBuf::from(path.trim());
    if !source.exists() {
        return Err("所选 WorkBuddy 专家包不存在".to_string());
    }
    let mut files = if source.is_dir() {
        read_directory(&source)?
    } else {
        read_archive(&source)?
    };
    files.sort_by(|left, right| left.path.cmp(&right.path));
    let expanded_size = files
        .iter()
        .map(|file| file.bytes.len() as u64)
        .sum::<u64>();
    let digest = package_digest(&files);
    if !digest.eq_ignore_ascii_case(expected_sha256.trim()) {
        return Err("专家包在预检后发生变化，请重新预检".to_string());
    }
    let package_id = format!("workbuddy-{digest}");
    let package_root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("expert-library")
        .join("packages");
    fs::create_dir_all(&package_root).map_err(|error| format!("创建专家包目录失败：{error}"))?;
    let package_path = package_root.join(format!("{package_id}.tar.gz"));
    if !package_path.exists() {
        let temporary_path =
            package_root.join(format!(".{package_id}.{}.tmp", uuid::Uuid::new_v4()));
        let result = write_normalized_archive(&temporary_path, &files).and_then(|_| {
            fs::rename(&temporary_path, &package_path).map_err(|error| error.to_string())
        });
        if result.is_err() {
            let _ = fs::remove_file(&temporary_path);
        }
        result.map_err(|error| format!("保存专家包失败：{error}"))?;
    }
    let compressed_size = fs::metadata(&package_path)
        .map_err(|error| error.to_string())?
        .len();
    Ok(StoredExpertPackage {
        package_id,
        package_path: package_path.to_string_lossy().into_owned(),
        sha256: digest,
        compressed_size,
        expanded_size,
    })
}

fn read_directory(root: &Path) -> Result<Vec<PackageFile>, String> {
    let canonical_root = root.canonicalize().map_err(|error| error.to_string())?;
    let mut pending = vec![canonical_root.clone()];
    let mut files = Vec::new();
    let mut expanded_size = 0u64;
    let mut paths = std::collections::HashSet::new();
    while let Some(directory) = pending.pop() {
        for item in
            fs::read_dir(&directory).map_err(|error| format!("读取专家目录失败：{error}"))?
        {
            let item = item.map_err(|error| error.to_string())?;
            let metadata = item.file_type().map_err(|error| error.to_string())?;
            if metadata.is_symlink() {
                return Err(format!(
                    "专家包包含符号链接，已拒绝：{}",
                    item.path().display()
                ));
            }
            let item_path = item.path();
            if metadata.is_dir() {
                pending.push(item_path);
                continue;
            }
            if !metadata.is_file() {
                continue;
            }
            let canonical_item = item_path
                .canonicalize()
                .map_err(|error| error.to_string())?;
            if !canonical_item.starts_with(&canonical_root) {
                return Err(format!(
                    "专家目录文件越出所选根目录，已拒绝：{}",
                    item_path.display()
                ));
            }
            let relative = item_path
                .strip_prefix(&canonical_root)
                .map_err(|error| error.to_string())?;
            let relative = safe_relative_path(relative)?;
            if !paths.insert(relative.to_ascii_lowercase()) {
                return Err(format!("专家目录包含重复文件路径：{relative}"));
            }
            let size = item.metadata().map_err(|error| error.to_string())?.len();
            check_file_limits(files.len(), expanded_size, size, &relative)?;
            let input = File::open(&item_path)
                .map_err(|error| format!("打开文件失败 {}：{error}", relative))?;
            let mut bytes = Vec::with_capacity(size as usize);
            std::io::Read::take(input, MAX_FILE_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|error| format!("读取文件失败 {}：{error}", relative))?;
            let actual_size = bytes.len() as u64;
            check_file_limits(files.len(), expanded_size, actual_size, &relative)?;
            expanded_size += actual_size;
            files.push(PackageFile {
                path: relative,
                bytes,
            });
        }
    }
    Ok(files)
}

fn read_archive(path: &Path) -> Result<Vec<PackageFile>, String> {
    let compressed_size = fs::metadata(path).map_err(|error| error.to_string())?.len();
    if compressed_size > MAX_ARCHIVE_BYTES {
        return Err("压缩包超过 64 MiB 限制".to_string());
    }
    let file = File::open(path).map_err(|error| format!("打开专家压缩包失败：{error}"))?;
    let decoder = GzDecoder::new(file);
    let mut archive = Archive::new(decoder);
    let entries = archive
        .entries()
        .map_err(|error| format!("读取 tar.gz 目录失败：{error}"))?;
    let mut files = Vec::new();
    let mut expanded_size = 0u64;
    let mut paths = std::collections::HashSet::new();
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取压缩包条目失败：{error}"))?;
        let entry_type = entry.header().entry_type();
        if entry_type.is_dir() {
            continue;
        }
        if entry_type != EntryType::Regular {
            return Err("专家压缩包包含链接或特殊文件，已拒绝".to_string());
        }
        let raw_path = entry
            .path()
            .map_err(|error| error.to_string())?
            .into_owned();
        let relative = safe_relative_path(&raw_path)?;
        if !paths.insert(relative.to_ascii_lowercase()) {
            return Err(format!("专家压缩包包含重复文件路径：{relative}"));
        }
        let size = entry.header().size().map_err(|error| error.to_string())?;
        check_file_limits(files.len(), expanded_size, size, &relative)?;
        let mut bytes = Vec::with_capacity(size as usize);
        entry
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        if bytes.len() as u64 != size {
            return Err(format!("压缩包文件长度不一致：{relative}"));
        }
        expanded_size += size;
        files.push(PackageFile {
            path: relative,
            bytes,
        });
    }
    Ok(files)
}

fn safe_relative_path(path: &Path) -> Result<String, String> {
    let mut components = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(value) => components.push(value.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return Err(format!("专家包包含不安全路径，已拒绝：{}", path.display())),
        }
    }
    if components.is_empty() {
        return Err("专家包包含空文件路径".to_string());
    }
    Ok(components.join("/"))
}

fn check_file_limits(file_count: usize, total: u64, size: u64, path: &str) -> Result<(), String> {
    if file_count >= MAX_FILES {
        return Err("专家包文件数量超过 1000 个限制".to_string());
    }
    if size > MAX_FILE_BYTES {
        return Err(format!("专家包单文件超过 16 MiB 限制：{path}"));
    }
    if total.saturating_add(size) > MAX_EXPANDED_BYTES {
        return Err("专家包解压后超过 128 MiB 限制".to_string());
    }
    Ok(())
}

fn package_digest(files: &[PackageFile]) -> String {
    let mut hasher = Sha256::new();
    for file in files {
        hasher.update((file.path.len() as u64).to_le_bytes());
        hasher.update(file.path.as_bytes());
        hasher.update((file.bytes.len() as u64).to_le_bytes());
        hasher.update(&file.bytes);
    }
    format!("{:x}", hasher.finalize())
}

fn is_preview_text(path: &str) -> bool {
    matches!(
        Path::new(path)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "md" | "markdown" | "json" | "yaml" | "yml" | "toml" | "txt"
    )
}

fn write_normalized_archive(path: &Path, files: &[PackageFile]) -> Result<(), String> {
    let output = File::create(path).map_err(|error| error.to_string())?;
    let encoder = GzEncoder::new(output, Compression::default());
    let mut archive = Builder::new(encoder);
    for file in files {
        let mut header = Header::new_gnu();
        header.set_size(file.bytes.len() as u64);
        header.set_mode(0o600);
        header.set_entry_type(EntryType::Regular);
        header.set_cksum();
        archive
            .append_data(&mut header, &file.path, file.bytes.as_slice())
            .map_err(|error| error.to_string())?;
    }
    let encoder = archive.into_inner().map_err(|error| error.to_string())?;
    let mut output = encoder.finish().map_err(|error| error.to_string())?;
    output.flush().map_err(|error| error.to_string())?;
    Ok(())
}
