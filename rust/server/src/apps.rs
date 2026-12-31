use crate::config::{read_json_file, shanghai_now, write_json_private};
use crate::http::{json_response, AppState};
use crate::{log_info, log_warn};
use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, RANGE,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::stream::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom};

/// Android APK 发布目录（相对 `/data`）。
pub const ANDROID_DIR: &str = "apps/android";
/// Windows 安装包发布目录（相对 `/data`）。
pub const WINDOWS_DIR: &str = "apps/windows";
/// 单个安装包最大体积（512 MiB）。
pub const MAX_APK_BYTES: u64 = 512 * 1024 * 1024;
/// 保留的版本数量（含最新版本）：仅保留最新版本，上传后清理历史版本。
pub const KEEP_VERSIONS: usize = 1;

const LATEST_JSON: &str = "latest.json";
const LATEST_APK_PATH: &str = "/downloads/android/latest.apk";
const LATEST_METADATA_PATH: &str = "/downloads/android/latest.json";
const APK_CONTENT_TYPE: &str = "application/vnd.android.package-archive";
const LATEST_WINDOWS_PATH: &str = "/downloads/windows/latest.exe";
const LATEST_WINDOWS_METADATA_PATH: &str = "/downloads/windows/latest.json";
const WINDOWS_CONTENT_TYPE: &str = "application/vnd.microsoft.portable-executable";
const STREAM_CHUNK: usize = 64 * 1024;

#[derive(Clone, Copy)]
struct Platform {
    dir: &'static str,
    netdisk_prefix: &'static str,
    file_prefix: &'static str,
    file_suffix: &'static str,
    magic: &'static [u8],
    label: &'static str,
    code_prefix: &'static str,
    invalid_code: &'static str,
    invalid_message: &'static str,
    download_path: &'static str,
    metadata_path: &'static str,
    content_type: &'static str,
}

const ANDROID: Platform = Platform {
    dir: ANDROID_DIR,
    netdisk_prefix: "应用/android",
    file_prefix: "jt-workbench-",
    file_suffix: "-android-arm64.apk",
    magic: b"PK\x03\x04",
    label: "APK",
    code_prefix: "apk",
    invalid_code: "invalid_apk",
    invalid_message: "不是有效的 APK（缺少 ZIP 文件头）",
    download_path: LATEST_APK_PATH,
    metadata_path: LATEST_METADATA_PATH,
    content_type: APK_CONTENT_TYPE,
};

const WINDOWS: Platform = Platform {
    dir: WINDOWS_DIR,
    netdisk_prefix: "应用/windows",
    file_prefix: "jt-workbench-",
    file_suffix: "-windows-x64-setup.exe",
    magic: b"MZ",
    label: "Windows 安装包",
    code_prefix: "windows_installer",
    invalid_code: "invalid_installer",
    invalid_message: "不是有效的 Windows 安装包（缺少 MZ 文件头）",
    download_path: LATEST_WINDOWS_PATH,
    metadata_path: LATEST_WINDOWS_METADATA_PATH,
    content_type: WINDOWS_CONTENT_TYPE,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedRelease {
    pub version: String,
    #[serde(default)]
    pub notes: String,
    pub file_name: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default)]
    pub signature: String,
    pub published_at: String,
    #[serde(default = "default_download_path")]
    pub download_path: String,
}

fn default_download_path() -> String {
    LATEST_APK_PATH.to_string()
}

#[derive(Debug, Deserialize)]
pub struct UploadQuery {
    version: String,
    #[serde(default)]
    notes: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    signature: Option<String>,
}

pub fn android_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(ANDROID_DIR)
}

fn platform_dir(data_dir: &Path, platform: Platform) -> PathBuf {
    data_dir.join(platform.dir)
}

fn normalize_version(raw: &str) -> Option<String> {
    let value = raw.trim().trim_start_matches(['v', 'V']);
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    if parts
        .iter()
        .all(|part| !part.is_empty() && part.len() <= 9 && part.chars().all(|c| c.is_ascii_digit()))
    {
        Some(value.to_string())
    } else {
        None
    }
}

fn version_tuple(version: &str) -> (u64, u64, u64) {
    let mut parts = version
        .trim()
        .trim_start_matches(['v', 'V'])
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn normalize_sha256(raw: &str) -> Option<String> {
    let value = raw.trim().to_ascii_lowercase();
    if value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(value)
    } else {
        None
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

fn package_file_name(platform: Platform, version: &str) -> String {
    format!("{}{version}{}", platform.file_prefix, platform.file_suffix)
}

fn safe_file_name(name: &str) -> Option<&str> {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.starts_with('.')
    {
        None
    } else {
        Some(name)
    }
}

fn load_release_in(data_dir: &Path, platform: Platform) -> Result<Option<PublishedRelease>, String> {
    let path = platform_dir(data_dir, platform).join(LATEST_JSON);
    let Some(value) = read_json_file(&path) else {
        return Ok(None);
    };
    match serde_json::from_value::<PublishedRelease>(value) {
        Ok(release) => Ok(Some(release)),
        Err(err) => Err(format!("解析 {} 失败：{err}", path.display())),
    }
}

fn release_value(release: &PublishedRelease, platform: Platform) -> Value {
    json!({
        "version": release.version,
        "notes": release.notes,
        "fileName": release.file_name,
        "size": release.size,
        "sha256": release.sha256,
        "signature": release.signature,
        "publishedAt": release.published_at,
        "downloadPath": release.download_path,
        "metadataPath": platform.metadata_path,
    })
}

/// 清理历史 APK：按版本号保留最新 `KEEP_VERSIONS` 个以及当前发布文件。
async fn prune_old_versions(dir: &Path, current_file: &str, platform: Platform) {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return;
    };
    let mut apks: Vec<(String, (u64, u64, u64))> = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(platform.file_suffix) || name == current_file {
            continue;
        }
        let version = name
            .strip_prefix(platform.file_prefix)
            .and_then(|rest| rest.strip_suffix(platform.file_suffix));
        let key = version.map(version_tuple).unwrap_or((0, 0, 0));
        apks.push((name, key));
    }
    apks.sort_by(|a, b| b.1.cmp(&a.1));
    let keep_other = KEEP_VERSIONS.saturating_sub(1);
    for (name, _) in apks.into_iter().skip(keep_other) {
        let path = dir.join(&name);
        if let Err(err) = tokio::fs::remove_file(&path).await {
            log_warn!("清理旧{}失败 {}：{err}", platform.label, path.display());
        } else {
            log_info!("已清理旧{}：{name}", platform.label);
        }
    }
}

enum DecodeError {
    TooLarge,
    InvalidGzip(String),
    Io(String),
}

async fn receive_raw_upload(
    body: Body,
    tmp_path: &Path,
    platform: Platform,
) -> Result<(String, u64, Vec<u8>), Response> {
    let mut file = match tokio::fs::File::create(tmp_path).await {
        Ok(file) => file,
        Err(err) => {
            return Err(json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": format!("创建上传临时文件失败：{err}")}),
            ));
        }
    };
    let mut hasher = Sha256::new();
    let mut size: u64 = 0;
    let mut head = Vec::with_capacity(4);
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(err) => {
                let _ = tokio::fs::remove_file(tmp_path).await;
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    json!({"error": format!("读取上传数据失败：{err}")}),
                ));
            }
        };
        size += chunk.len() as u64;
        if size > MAX_APK_BYTES {
            let _ = tokio::fs::remove_file(tmp_path).await;
            return Err(json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({
                    "error": format!("{} 体积超过上限 {} MiB", platform.label, MAX_APK_BYTES / 1024 / 1024),
                    "code": format!("{}_too_large", platform.code_prefix),
                }),
            ));
        }
        if head.len() < 4 {
            let take = (4 - head.len()).min(chunk.len());
            head.extend_from_slice(&chunk[..take]);
        }
        hasher.update(chunk.as_ref());
        if let Err(err) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(tmp_path).await;
            return Err(json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": format!("写入{}失败：{err}", platform.label)}),
            ));
        }
    }
    if let Err(err) = file.sync_all().await {
        let _ = tokio::fs::remove_file(tmp_path).await;
        return Err(json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": format!("写入{}失败：{err}", platform.label)}),
        ));
    }
    drop(file);
    Ok((hex_encode(&hasher.finalize()), size, head))
}

async fn receive_gzip_upload(
    body: Body,
    gz_path: &Path,
    tmp_path: &Path,
    platform: Platform,
) -> Result<(String, u64, Vec<u8>), Response> {
    let mut file = match tokio::fs::File::create(gz_path).await {
        Ok(file) => file,
        Err(err) => {
            return Err(json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": format!("创建上传临时文件失败：{err}")}),
            ));
        }
    };
    let mut stream = body.into_data_stream();
    let mut compressed_size: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(err) => {
                let _ = tokio::fs::remove_file(gz_path).await;
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    json!({"error": format!("读取上传数据失败：{err}")}),
                ));
            }
        };
        compressed_size += chunk.len() as u64;
        if compressed_size > MAX_APK_BYTES {
            let _ = tokio::fs::remove_file(gz_path).await;
            return Err(json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({
                    "error": format!("{} 体积超过上限 {} MiB", platform.label, MAX_APK_BYTES / 1024 / 1024),
                    "code": format!("{}_too_large", platform.code_prefix),
                }),
            ));
        }
        if let Err(err) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(gz_path).await;
            return Err(json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": format!("写入{}失败：{err}", platform.label)}),
            ));
        }
    }
    if let Err(err) = file.sync_all().await {
        let _ = tokio::fs::remove_file(gz_path).await;
        return Err(json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": format!("写入{}失败：{err}", platform.label)}),
        ));
    }
    drop(file);
    if compressed_size == 0 {
        let _ = tokio::fs::remove_file(gz_path).await;
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": format!("{}内容为空", platform.label), "code": "empty_body"}),
        ));
    }

    let gz_path_owned = gz_path.to_path_buf();
    let out_path_owned = tmp_path.to_path_buf();
    let decoded = tokio::task::spawn_blocking(move || -> Result<(String, u64, Vec<u8>), DecodeError> {
        use std::io::{Read, Write};
        let gz_file = std::fs::File::open(&gz_path_owned)
            .map_err(|err| DecodeError::Io(format!("打开压缩临时文件失败：{err}")))?;
        let mut decoder = flate2::read::GzDecoder::new(std::io::BufReader::new(gz_file));
        let mut out = std::fs::File::create(&out_path_owned)
            .map_err(|err| DecodeError::Io(format!("创建{}临时文件失败：{err}", platform.label)))?;
        let mut hasher = Sha256::new();
        let mut size: u64 = 0;
        let mut head = Vec::with_capacity(4);
        let mut buf = [0u8; STREAM_CHUNK];
        loop {
            let read = decoder
                .read(&mut buf)
                .map_err(|err| DecodeError::InvalidGzip(format!("解压 gzip 失败：{err}")))?;
            if read == 0 {
                break;
            }
            size += read as u64;
            if size > MAX_APK_BYTES {
                return Err(DecodeError::TooLarge);
            }
            if head.len() < 4 {
                let take = (4 - head.len()).min(read);
                head.extend_from_slice(&buf[..take]);
            }
            hasher.update(&buf[..read]);
            out.write_all(&buf[..read])
                .map_err(|err| DecodeError::Io(format!("写入{}失败：{err}", platform.label)))?;
        }
        out.sync_all()
            .map_err(|err| DecodeError::Io(format!("写入{}失败：{err}", platform.label)))?;
        Ok((hex_encode(&hasher.finalize()), size, head))
    })
    .await;
    let _ = tokio::fs::remove_file(gz_path).await;
    match decoded {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(DecodeError::TooLarge)) => {
            let _ = tokio::fs::remove_file(tmp_path).await;
            Err(json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({
                    "error": format!("{} 体积超过上限 {} MiB", platform.label, MAX_APK_BYTES / 1024 / 1024),
                    "code": format!("{}_too_large", platform.code_prefix),
                }),
            ))
        }
        Ok(Err(DecodeError::InvalidGzip(message))) => {
            let _ = tokio::fs::remove_file(tmp_path).await;
            Err(json_response(
                StatusCode::BAD_REQUEST,
                json!({"error": message, "code": "invalid_gzip"}),
            ))
        }
        Ok(Err(DecodeError::Io(message))) => {
            let _ = tokio::fs::remove_file(tmp_path).await;
            Err(json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": message}),
            ))
        }
        Err(err) => {
            let _ = tokio::fs::remove_file(tmp_path).await;
            Err(json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": format!("解压任务失败：{err}")}),
            ))
        }
    }
}

/// PUT /api/v1/apps/{android|windows}?version=X.Y.Z[&notes=...][&sha256=...]
/// 请求体为安装包原始字节流，或带 Content-Encoding: gzip 的压缩流（公开接口，暂不需要鉴权）。
async fn upload_package(
    state: AppState,
    query: UploadQuery,
    headers: HeaderMap,
    body: Body,
    platform: Platform,
) -> Response {
    let label = platform.label;
    let Some(version) = normalize_version(&query.version) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "version 格式应为 X.Y.Z", "code": "invalid_version"}),
        );
    };
    let notes = query
        .notes
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| format!("跨端客户端 v{version}"));
    if notes.chars().count() > 4000 {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "notes 过长（最多 4000 字符）", "code": "notes_too_long"}),
        );
    }
    let signature = query
        .signature
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
        .to_string();
    if signature.len() > 8192 {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "signature 过长", "code": "signature_too_long"}),
        );
    }
    let expected_sha = match query.sha256.as_deref() {
        Some(raw) => match normalize_sha256(raw) {
            Some(value) => Some(value),
            None => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({"error": "sha256 应为 64 位十六进制", "code": "invalid_sha256"}),
                );
            }
        },
        None => None,
    };
    let content_encoding = headers
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let gzip = match content_encoding.as_str() {
        "" | "identity" => false,
        "gzip" => true,
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({
                    "error": "仅支持未压缩或 gzip 压缩的上传请求",
                    "code": "unsupported_content_encoding",
                }),
            );
        }
    };

    let _guard = state.android_upload_lock.lock().await;
    let dir = platform_dir(&state.data_dir, platform);
    if let Err(err) = tokio::fs::create_dir_all(&dir).await {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": format!("创建{label}目录失败：{err}")}),
        );
    }

    let previous_file_name = match load_release_in(&state.data_dir, platform) {
        Ok(Some(existing)) => {
            if version_tuple(&existing.version) > version_tuple(&version) {
                return json_response(
                    StatusCode::CONFLICT,
                    json!({
                        "error": format!("版本 {} 低于当前最新版本 {}，拒绝回退发布", version, existing.version),
                        "code": "version_downgrade",
                        "latestVersion": existing.version,
                    }),
                );
            }
            Some(existing.file_name)
        }
        Ok(None) => None,
        Err(err) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": err}),
            );
        }
    };

    let stamp = shanghai_now().timestamp_millis();
    let tmp_path = dir.join(format!(".upload-{}-{stamp}.tmp", std::process::id()));
    let gz_path = dir.join(format!(".upload-{}-{stamp}.gz.tmp", std::process::id()));
    let (sha256, size, head) = if gzip {
        match receive_gzip_upload(body, &gz_path, &tmp_path, platform).await {
            Ok(value) => value,
            Err(resp) => return resp,
        }
    } else {
        match receive_raw_upload(body, &tmp_path, platform).await {
            Ok(value) => value,
            Err(resp) => return resp,
        }
    };
    if size == 0 {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": format!("{label}内容为空"), "code": "empty_body"}),
        );
    }
    if !head.starts_with(platform.magic) {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": platform.invalid_message, "code": platform.invalid_code}),
        );
    }
    if let Some(expected) = expected_sha {
        if expected != sha256 {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({
                    "error": format!("sha256 校验失败：期望 {expected}，实际 {sha256}"),
                    "code": "sha256_mismatch",
                    "sha256": sha256,
                }),
            );
        }
    }

    let file_name = package_file_name(platform, &version);
    let final_path = dir.join(&file_name);
    if let Err(err) = tokio::fs::rename(&tmp_path, &final_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": format!("保存{label}失败：{err}")}),
        );
    }
    let release = PublishedRelease {
        version: version.clone(),
        notes,
        file_name: file_name.clone(),
        size,
        sha256: sha256.clone(),
        signature,
        published_at: shanghai_now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
        download_path: platform.download_path.to_string(),
    };
    let metadata = match serde_json::to_value(&release) {
        Ok(value) => value,
        Err(err) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": format!("序列化发布信息失败：{err}")}),
            );
        }
    };
    if let Err(err) = write_json_private(&dir.join(LATEST_JSON), &metadata) {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": format!("写入 latest.json 失败：{err}")}),
        );
    }
    prune_old_versions(&dir, &file_name, platform).await;
    let netdisk = backup_package_to_netdisk(
        &state,
        platform,
        &file_name,
        &final_path,
        &metadata,
        previous_file_name.as_deref(),
    )
    .await;
    log_info!("{label} 已发布：v{version}（{size} 字节，sha256 {sha256}）");
    json_response(
        StatusCode::CREATED,
        json!({"ok": true, "release": release_value(&release, platform), "netdisk": netdisk}),
    )
}

pub async fn upload_android_apk(
    State(state): State<AppState>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    upload_package(state, query, headers, body, ANDROID).await
}

pub async fn upload_windows_installer(
    State(state): State<AppState>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    upload_package(state, query, headers, body, WINDOWS).await
}

/// 发布新安装包时同时备份一份到百度网盘 `应用/<平台>/`，并清理上一版本网盘副本。
/// 网盘未授权或上传失败不影响本地发布（返回结果中标记 uploaded=false）。
async fn backup_package_to_netdisk(
    state: &AppState,
    platform: Platform,
    file_name: &str,
    local_path: &Path,
    metadata: &Value,
    previous_file_name: Option<&str>,
) -> Value {
    let label = platform.label;
    if !state.baidu.authorized() {
        log_info!("跳过{label}网盘备份：百度网盘未授权");
        return json!({"uploaded": false, "skipped": true});
    }
    let key = format!("{}/{file_name}", platform.netdisk_prefix);
    if let Err(err) = state.baidu.write_file(&key, local_path).await {
        log_warn!("{label}备份到百度网盘失败（{key}）：{err}");
        return json!({"uploaded": false, "path": key, "error": err});
    }
    let metadata_key = format!("{}/latest.json", platform.netdisk_prefix);
    let metadata_bytes = match serde_json::to_vec_pretty(metadata) {
        Ok(bytes) => bytes,
        Err(err) => {
            log_warn!("{label}元数据序列化失败：{err}");
            return json!({"uploaded": false, "path": key, "error": err.to_string()});
        }
    };
    if let Err(err) = state.baidu.write_bytes(&metadata_key, &metadata_bytes).await {
        log_warn!("{label}元数据写入百度网盘失败（{metadata_key}）：{err}");
        return json!({"uploaded": false, "path": key, "error": err});
    }
    log_info!("{label}已备份到百度网盘：{key}（{metadata_key}）");
    if let Some(previous) = previous_file_name.filter(|name| *name != file_name) {
        let old_key = format!("{}/{previous}", platform.netdisk_prefix);
        if let Err(err) = state.baidu.delete_paths(&[old_key.clone()]).await {
            log_warn!("清理旧版网盘{label}失败（{old_key}）：{err}");
        }
    }
    json!({"uploaded": true, "path": key})
}

fn get_release_for(state: &AppState, platform: Platform) -> Response {
    match load_release_in(&state.data_dir, platform) {
        Ok(Some(release)) => json_response(
            StatusCode::OK,
            json!({"configured": true, "release": release_value(&release, platform)}),
        ),
        Ok(None) => json_response(
            StatusCode::OK,
            json!({"configured": false, "release": Value::Null}),
        ),
        Err(err) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": err}),
        ),
    }
}

/// GET /api/v1/apps/android（公开）：查看当前发布信息。
pub async fn get_android_release(State(state): State<AppState>) -> Response {
    get_release_for(&state, ANDROID)
}

/// GET /api/v1/apps/windows（公开）：查看当前发布信息。
pub async fn get_windows_release(State(state): State<AppState>) -> Response {
    get_release_for(&state, WINDOWS)
}

fn download_metadata_for(state: &AppState, platform: Platform) -> Response {
    match load_release_in(&state.data_dir, platform) {
        Ok(Some(release)) => {
            let mut resp = json_response(StatusCode::OK, release_value(&release, platform));
            resp.headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            resp
        }
        Ok(None) => json_response(
            StatusCode::NOT_FOUND,
            json!({
                "error": format!("尚未发布{}", platform.label),
                "code": format!("{}_release_not_found", platform.code_prefix),
            }),
        ),
        Err(err) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": err}),
        ),
    }
}

/// GET /downloads/android/latest.json（公开）：客户端更新检查元数据。
pub async fn download_android_metadata(State(state): State<AppState>) -> Response {
    download_metadata_for(&state, ANDROID)
}

/// GET /downloads/windows/latest.json（公开）：Windows 安装包发布元数据。
pub async fn download_windows_metadata(State(state): State<AppState>) -> Response {
    download_metadata_for(&state, WINDOWS)
}

#[derive(Debug, PartialEq, Eq)]
enum ParsedRange {
    Full,
    Partial(u64, u64),
}

/// 解析单段 bytes Range；多段或未知单位按整文件响应。
fn parse_range(header: &str, len: u64) -> Result<ParsedRange, ()> {
    let Some(spec) = header.trim().strip_prefix("bytes=") else {
        return Ok(ParsedRange::Full);
    };
    let spec = spec.trim();
    if spec.contains(',') {
        return Ok(ParsedRange::Full);
    }
    if len == 0 {
        return Err(());
    }
    let Some((start_raw, end_raw)) = spec.split_once('-') else {
        return Err(());
    };
    if start_raw.is_empty() {
        let suffix: u64 = end_raw.trim().parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = len.saturating_sub(suffix);
        return Ok(ParsedRange::Partial(start, len - 1));
    }
    let start: u64 = start_raw.trim().parse().map_err(|_| ())?;
    if start >= len {
        return Err(());
    }
    let end = if end_raw.trim().is_empty() {
        len - 1
    } else {
        let end: u64 = end_raw.trim().parse().map_err(|_| ())?;
        if end < start {
            return Err(());
        }
        end.min(len - 1)
    };
    Ok(ParsedRange::Partial(start, end))
}

fn file_body(file: tokio::fs::File, remaining: u64) -> Body {
    let stream = futures_util::stream::unfold((file, remaining), |(mut file, remaining)| async move {
        if remaining == 0 {
            return None;
        }
        let want = remaining.min(STREAM_CHUNK as u64) as usize;
        let mut buf = vec![0u8; want];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((
                    Ok::<Bytes, std::io::Error>(Bytes::from(buf)),
                    (file, remaining - n as u64),
                ))
            }
            Err(err) => Some((Err(err), (file, 0))),
        }
    });
    Body::from_stream(stream)
}

fn range_not_satisfiable(len: u64) -> Response {
    let mut resp = json_response(
        StatusCode::RANGE_NOT_SATISFIABLE,
        json!({"error": "请求的下载范围无效", "code": "invalid_range"}),
    );
    if let Ok(value) = HeaderValue::from_str(&format!("bytes */{len}")) {
        resp.headers_mut().insert(CONTENT_RANGE, value);
    }
    resp
}

async fn download_package(state: &AppState, headers: &HeaderMap, platform: Platform) -> Response {
    let release = match load_release_in(&state.data_dir, platform) {
        Ok(Some(release)) => release,
        Ok(None) => {
            return json_response(
                StatusCode::NOT_FOUND,
                json!({
                    "error": format!("尚未发布{}", platform.label),
                    "code": format!("{}_release_not_found", platform.code_prefix),
                }),
            );
        }
        Err(err) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": err}),
            );
        }
    };
    let Some(file_name) = safe_file_name(&release.file_name) else {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": "发布信息中的文件名无效"}),
        );
    };
    let dir = platform_dir(&state.data_dir, platform);
    let path = dir.join(file_name);
    let meta = match tokio::fs::metadata(&path).await {
        Ok(meta) if meta.is_file() => meta,
        _ => {
            return json_response(
                StatusCode::NOT_FOUND,
                json!({
                    "error": format!("{}文件不存在", platform.label),
                    "code": format!("{}_not_found", platform.code_prefix),
                }),
            );
        }
    };
    let len = meta.len();
    let range = match headers.get(RANGE).and_then(|value| value.to_str().ok()) {
        Some(raw) => match parse_range(raw, len) {
            Ok(parsed) => parsed,
            Err(()) => return range_not_satisfiable(len),
        },
        None => ParsedRange::Full,
    };
    let (status, start, end) = match range {
        ParsedRange::Full => (StatusCode::OK, 0, len.saturating_sub(1)),
        ParsedRange::Partial(start, end) => (StatusCode::PARTIAL_CONTENT, start, end),
    };
    let body_len = if len == 0 { 0 } else { end - start + 1 };
    let mut file = match tokio::fs::File::open(&path).await {
        Ok(file) => file,
        Err(err) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": format!("打开{}失败：{err}", platform.label)}),
            );
        }
    };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": format!("读取{}失败", platform.label)}),
        );
    }
    let mut resp = file_body(file, body_len).into_response();
    *resp.status_mut() = status;
    let resp_headers = resp.headers_mut();
    resp_headers.insert(CONTENT_TYPE, HeaderValue::from_static(platform.content_type));
    resp_headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    resp_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    resp_headers.insert(
        "X-Content-Type-Options",
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(value) = HeaderValue::from_str(&body_len.to_string()) {
        resp_headers.insert(CONTENT_LENGTH, value);
    }
    if let Ok(value) = HeaderValue::from_str(&format!("attachment; filename=\"{file_name}\"")) {
        resp_headers.insert(CONTENT_DISPOSITION, value);
    }
    if status == StatusCode::PARTIAL_CONTENT {
        if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
            resp_headers.insert(CONTENT_RANGE, value);
        }
    }
    resp
}

/// GET /downloads/android/latest.apk（公开）：下载最新 APK，支持单段 Range。
pub async fn download_android_apk(State(state): State<AppState>, headers: HeaderMap) -> Response {
    download_package(&state, &headers, ANDROID).await
}

/// GET /downloads/windows/latest.exe（公开）：下载最新 Windows 安装包，支持单段 Range。
pub async fn download_windows_installer(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    download_package(&state, &headers, WINDOWS).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use axum::Router;
    use http_body_util::BodyExt;
    use std::sync::Arc;
    use std::time::Instant;
    use tokio::sync::Mutex;
    use tower::ServiceExt;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("jt-server-{tag}-{}-{nanos}", std::process::id()))
    }

    fn test_router(data_dir: &Path) -> Router {
        let client = crate::baidu::build_http_client();
        let state = AppState {
            data_dir: data_dir.to_path_buf(),
            started_at: Instant::now(),
            baidu: Arc::new(crate::baidu::BaiduRemote::new(
                data_dir.to_path_buf(),
                client,
            )),
            last_run: Arc::new(Mutex::new(None)),
            android_upload_lock: Arc::new(Mutex::new(())),
        };
        crate::http::router(state)
    }

    async fn collect(response: Response) -> (StatusCode, HeaderMap, Vec<u8>) {
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes()
            .to_vec();
        (status, headers, bytes)
    }

    fn put_request(uri: &str, auth: Option<&str>, body: &[u8]) -> Request<Body> {
        let mut builder = Request::builder().method("PUT").uri(uri);
        if let Some(token) = auth {
            builder = builder.header("Authorization", format!("Bearer {token}"));
        }
        builder.body(Body::from(body.to_vec())).expect("request")
    }

    #[test]
    fn normalize_version_and_range() {
        assert_eq!(normalize_version("v2.25.0").as_deref(), Some("2.25.0"));
        assert_eq!(normalize_version("2.25"), None);
        assert_eq!(normalize_version("2.25.0-beta"), None);
        assert_eq!(normalize_version("../2.25.0"), None);
        assert_eq!(parse_range("bytes=0-3", 10), Ok(ParsedRange::Partial(0, 3)));
        assert_eq!(parse_range("bytes=4-", 10), Ok(ParsedRange::Partial(4, 9)));
        assert_eq!(parse_range("bytes=-4", 10), Ok(ParsedRange::Partial(6, 9)));
        assert_eq!(parse_range("bytes=0-100", 10), Ok(ParsedRange::Partial(0, 9)));
        assert_eq!(parse_range("bytes=10-", 10), Err(()));
        assert_eq!(parse_range("bytes=5-2", 10), Err(()));
        assert_eq!(parse_range("items=0-3", 10), Ok(ParsedRange::Full));
        assert_eq!(parse_range("bytes=0-1,3-4", 10), Ok(ParsedRange::Full));
    }

    #[tokio::test]
    async fn upload_download_and_range_flow() {
        let dir = temp_dir("apk");
        let app = test_router(&dir);
        let apk = b"PK\x03\x04fake-apk-content-for-test";

        let (status, _, _) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/android/latest.json")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        let (status, _, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/api/v1/apps/android")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["configured"], false);

        let expected_sha = sha256_hex(apk);
        let uri = format!(
            "/api/v1/apps/android?version=2.25.0&notes=%E6%B5%8B%E8%AF%95%E7%89%88&sha256={expected_sha}"
        );
        let (status, _, body) = collect(
            app.clone()
                .oneshot(put_request(&uri, None, apk))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["release"]["version"], "2.25.0");
        assert_eq!(value["release"]["notes"], "测试版");
        assert_eq!(value["release"]["sha256"], expected_sha);
        assert_eq!(value["release"]["size"], apk.len());

        let (status, _, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/api/v1/apps/android")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["configured"], true);
        assert_eq!(value["release"]["version"], "2.25.0");

        let (status, headers, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/android/latest.json")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers.get(CACHE_CONTROL).and_then(|v| v.to_str().ok()),
            Some("no-cache")
        );
        let metadata: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(metadata["version"], "2.25.0");
        assert_eq!(metadata["downloadPath"], "/downloads/android/latest.apk");
        assert_eq!(metadata["sha256"], expected_sha);

        let (status, headers, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/android/latest.apk")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, apk);
        assert_eq!(
            headers.get(ACCEPT_RANGES).and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(
            headers
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(APK_CONTENT_TYPE)
        );
        assert_eq!(
            headers
                .get(CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok()),
            Some(apk.len().to_string().as_str())
        );

        let (status, headers, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/android/latest.apk")
                        .header("Range", "bytes=0-3")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(body, b"PK\x03\x04");
        assert_eq!(
            headers
                .get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
            Some(format!("bytes 0-3/{}", apk.len()).as_str())
        );

        let (status, _, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/android/latest.apk")
                        .header("Range", "bytes=4-")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(body, &apk[4..]);

        let (status, headers, _) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/android/latest.apk")
                        .header("Range", "bytes=9999-")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            headers
                .get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
            Some(format!("bytes */{}", apk.len()).as_str())
        );

        let (status, _, _) = collect(
            app.clone()
                .oneshot(put_request(
                    &format!("/api/v1/apps/android?version=2.26.0&sha256={}", "0".repeat(64)),
                    None,
                    apk,
                ))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _, _) = collect(
            app.clone()
                .oneshot(put_request(
                    "/api/v1/apps/android?version=bad",
                    None,
                    apk,
                ))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _, _) = collect(
            app.clone()
                .oneshot(put_request(
                    "/api/v1/apps/android?version=2.26.0",
                    None,
                    b"not-a-zip",
                ))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _, _) = collect(
            app.clone()
                .oneshot(put_request(
                    "/api/v1/apps/android?version=2.24.0",
                    None,
                    apk,
                ))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);

        // 发布新版本后仅保留最新 APK，历史版本被清理。
        for version in ["2.26.0", "2.27.0", "2.28.0"] {
            let (status, _, body) = collect(
                app.clone()
                    .oneshot(put_request(
                        &format!("/api/v1/apps/android?version={version}"),
                        None,
                        apk,
                    ))
                    .await
                    .unwrap(),
            )
            .await;
            assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        }
        let mut names: Vec<String> = std::fs::read_dir(android_dir(&dir))
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.ends_with(".apk"))
            .collect();
        names.sort();
        assert_eq!(names, vec!["jt-workbench-2.28.0-android-arm64.apk"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_gzip_apk_flow() {
        let dir = temp_dir("apk-gzip");
        let app = test_router(&dir);
        let apk = b"PK\x03\x04fake-apk-content-for-gzip-test";

        let mut encoder =
            flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        {
            use std::io::Write as _;
            encoder.write_all(apk).unwrap();
        }
        let gz = encoder.finish().unwrap();
        let expected_sha = sha256_hex(apk);
        let uri = format!("/api/v1/apps/android?version=2.30.0&sha256={expected_sha}");
        let request = Request::builder()
            .method("PUT")
            .uri(&uri)
            .header("Content-Encoding", "gzip")
            .body(Body::from(gz))
            .unwrap();
        let (status, _, body) = collect(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "{}",
            String::from_utf8_lossy(&body)
        );
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["release"]["version"], "2.30.0");
        assert_eq!(value["release"]["size"], apk.len());
        assert_eq!(value["release"]["sha256"], expected_sha);

        let (status, _, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/android/latest.apk")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, apk);

        let request = Request::builder()
            .method("PUT")
            .uri("/api/v1/apps/android?version=2.31.0")
            .header("Content-Encoding", "gzip")
            .body(Body::from(b"not-gzip".to_vec()))
            .unwrap();
        let (status, _, _) = collect(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let request = Request::builder()
            .method("PUT")
            .uri("/api/v1/apps/android?version=2.31.0")
            .header("Content-Encoding", "br")
            .body(Body::from(apk.to_vec()))
            .unwrap();
        let (status, _, _) = collect(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upload_and_download_windows_installer() {
        let dir = temp_dir("windows-installer");
        let app = test_router(&dir);
        let setup = b"MZfake-windows-installer-content";
        let expected_sha = sha256_hex(setup);

        let request = Request::builder()
            .method("PUT")
            .uri("/api/v1/apps/windows?version=bad")
            .body(Body::from(setup.to_vec()))
            .unwrap();
        let (status, _, _) = collect(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let request = Request::builder()
            .method("PUT")
            .uri("/api/v1/apps/windows?version=2.35.0")
            .body(Body::from(b"PK\x03\x04not-pe".to_vec()))
            .unwrap();
        let (status, _, _) = collect(app.clone().oneshot(request).await.unwrap()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let uri = format!("/api/v1/apps/windows?version=2.35.0&sha256={expected_sha}");
        let (status, _, body) = collect(
            app.clone()
                .oneshot(put_request(&uri, None, setup))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "{}",
            String::from_utf8_lossy(&body)
        );
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["release"]["version"], "2.35.0");
        assert_eq!(
            value["release"]["fileName"],
            "jt-workbench-2.35.0-windows-x64-setup.exe"
        );
        assert_eq!(value["release"]["downloadPath"], "/downloads/windows/latest.exe");
        assert_eq!(value["netdisk"]["skipped"], true);

        let (status, _, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/windows/latest.exe")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, setup);

        let (status, _, body) = collect(
            app.clone()
                .oneshot(
                    Request::builder()
                        .uri("/downloads/windows/latest.json")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let metadata: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(metadata["version"], "2.35.0");
        assert_eq!(metadata["metadataPath"], "/downloads/windows/latest.json");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
