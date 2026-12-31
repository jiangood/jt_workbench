use crate::task_service::{transfer_progress_text, BackgroundTask};
use crate::{baidu, store};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const BOOKS_DIR: &str = "书籍";
const FINISHED_DIR: &str = "书籍/已读完";
const COVERS_DIR: &str = ".db/书籍/covers";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CacheMeta {
    #[serde(default)]
    version: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    format: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    cached_at: i64,
}

fn short_sha1(input: &str, len: usize) -> String {
    let mut hasher = Sha1::new();
    hasher.update(input.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest[..len.min(digest.len())].to_string()
}

pub(crate) fn book_id_for_key(key: &str) -> String {
    format!("b{}", short_sha1(key, 20))
}

fn version_for(key: &str, size: u64, update_time: Option<&str>) -> String {
    format!(
        "baidu-{}",
        short_sha1(
            &format!("{key}:{size}:{}", update_time.unwrap_or("")),
            16
        )
    )
}

fn safe_id(id: &str) -> Result<String, String> {
    let value = id.trim();
    if value.is_empty()
        || value.len() > 80
        || !value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("书籍 ID 无效".into());
    }
    Ok(value.to_string())
}

fn format_of(path: &str) -> Result<String, String> {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".epub") {
        Ok("epub".into())
    } else if lower.ends_with(".pdf") {
        Ok("pdf".into())
    } else {
        Err("仅支持 EPUB 或 PDF 文件".into())
    }
}

fn split_book_path(path: &str) -> Result<(String, String, bool), String> {
    let rel = baidu::normalize_rel(path, false)?;
    let finished_prefix = format!("{FINISHED_DIR}/");
    let root_prefix = format!("{BOOKS_DIR}/");
    let (name, finished) = if let Some(name) = rel.strip_prefix(&finished_prefix) {
        (name.to_string(), true)
    } else if let Some(name) = rel.strip_prefix(&root_prefix) {
        (name.to_string(), false)
    } else {
        return Err("仅支持书籍目录下的文件".into());
    };
    if name.is_empty() || name.contains('/') {
        return Err("仅支持书籍目录下的文件".into());
    }
    if name.starts_with('.') {
        return Err("不支持隐藏文件".into());
    }
    Ok((rel, name, finished))
}

fn validate_book_path(path: &str) -> Result<(String, String), String> {
    let (rel, name, _) = split_book_path(path)?;
    let format = format_of(&name)?;
    Ok((rel, format))
}

fn book_key_for_rel(rel: &str) -> String {
    format!("baidu:{rel}")
}

fn book_rel_for(name: &str, finished: bool) -> String {
    if finished {
        format!("{FINISHED_DIR}/{name}")
    } else {
        format!("{BOOKS_DIR}/{name}")
    }
}

#[cfg(test)]
fn validate_bytes(bytes: &[u8], format: &str) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("下载的文件为空".into());
    }
    if format == "pdf" {
        if bytes.starts_with(b"%PDF-") {
            return Ok(());
        }
        return Err("下载的文件不是有效的 PDF".into());
    }
    let has_container = bytes
        .windows(b"META-INF/container.xml".len())
        .any(|window| window == b"META-INF/container.xml");
    if bytes.starts_with(b"PK") && has_container {
        Ok(())
    } else {
        Err("下载的文件不是有效的 EPUB".into())
    }
}

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取应用数据目录失败：{e}"))?
        .join("books-state");
    fs::create_dir_all(&dir).map_err(|e| format!("创建书籍状态目录失败：{e}"))?;
    Ok(dir)
}

fn meta_file(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    Ok(cache_dir(app)?.join(format!("{id}.meta.json")))
}

fn read_meta(app: &AppHandle, id: &str) -> Option<CacheMeta> {
    let path = meta_file(app, id).ok()?;
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<CacheMeta>(&raw).ok()
}

fn cover_file(app: &AppHandle, id: &str, version: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    store::sync_path(app, &cover_remote_rel(&id, version))
}

fn cover_available(app: &AppHandle, id: &str, version: &str) -> bool {
    let Ok(file) = cover_file(app, id, version) else {
        return false;
    };
    fs::metadata(&file)
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
}

fn is_cover_image(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0xff, 0xd8])
        || bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || (bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP")
}

fn cover_remote_name(id: &str, version: &str) -> String {
    format!("{id}__{}.jpg", version.trim())
}

fn cover_remote_rel(id: &str, version: &str) -> String {
    format!("{COVERS_DIR}/{}", cover_remote_name(id, version))
}

fn parse_cover_remote_name(name: &str) -> Option<(String, String)> {
    let stem = name.strip_suffix(".jpg")?;
    let (id, version) = stem.split_once("__")?;
    if safe_id(id).is_err() || version.trim().is_empty() {
        return None;
    }
    Some((id.trim().to_string(), version.trim().to_string()))
}

fn read_local_cover(app: &AppHandle, id: &str, version: &str) -> Option<Vec<u8>> {
    let normalized = version.trim();
    if normalized.is_empty() || !cover_available(app, id, normalized) {
        return None;
    }
    let bytes = fs::read(cover_file(app, id, normalized).ok()?).ok()?;
    if bytes.is_empty() || !is_cover_image(&bytes) {
        return None;
    }
    Some(bytes)
}

fn write_local_cover(app: &AppHandle, id: &str, version: &str, bytes: &[u8]) -> Result<(), String> {
    let normalized = version.trim();
    if normalized.is_empty() {
        return Err("书籍版本无效".into());
    }
    if crate::vfs::unified_storage_on_windows() {
        let rel = cover_remote_rel(id, normalized);
        let _ = crate::vfs::ensure_placeholder(app, &rel);
        crate::vfs::notify_remote_change(app, &[rel]);
        return Ok(());
    }
    write_atomic(&cover_file(app, id, normalized)?, bytes)
}

async fn upload_cover_remote(
    app: &AppHandle,
    id: &str,
    version: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let cfg = baidu::ensure_config(app, false)?;
    baidu::save_bytes_remote(app, &cfg, &cover_remote_rel(id, version), bytes).await
}

async fn fetch_remote_cover(
    app: &AppHandle,
    id: &str,
    version: &str,
) -> Result<Option<Vec<u8>>, String> {
    let normalized = version.trim();
    if normalized.is_empty() {
        return Ok(None);
    }
    let cfg = baidu::ensure_config(app, false)?;
    let Some(bytes) =
        baidu::read_bytes_remote(app, &cfg, &cover_remote_rel(id, normalized)).await?
    else {
        return Ok(None);
    };
    if bytes.is_empty() || !is_cover_image(&bytes) {
        return Ok(None);
    }
    write_local_cover(app, id, normalized, &bytes)?;
    Ok(Some(bytes))
}

async fn remote_cover_index(app: &AppHandle) -> Option<HashSet<(String, String)>> {
    match baidu::baidu_list_dir(app.clone(), COVERS_DIR.to_string()).await {
        Ok(listed) => {
            let mut index = HashSet::new();
            if let Some(entries) = listed.as_array() {
                for entry in entries {
                    if entry
                        .get("isDir")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    let name = entry
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if let Some(pair) = parse_cover_remote_name(name) {
                        index.insert(pair);
                    }
                }
            }
            Some(index)
        }
        Err(err) if err.contains("目录不存在") => Some(HashSet::new()),
        Err(_) => None,
    }
}

fn write_atomic(path: &PathBuf, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "缓存路径无效".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建书籍缓存目录失败：{e}"))?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("cache");
    let tmp = parent.join(format!(
        ".{name}.tmp-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("保存书籍缓存失败：{e}"))?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存书籍缓存失败：{e}")
    })
}

fn write_cache_meta(
    app: &AppHandle,
    id: &str,
    format: &str,
    rel: &str,
    version: &str,
    size: u64,
) -> Result<(), String> {
    let meta = CacheMeta {
        version: version.to_string(),
        size,
        format: format.to_string(),
        path: rel.to_string(),
        cached_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    };
    let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    write_atomic(&meta_file(app, id)?, &raw)?;
    Ok(())
}

pub(crate) fn validate_file_format(path: &Path, format: &str) -> Result<(), String> {
    let meta = fs::metadata(path).map_err(|e| format!("读取书籍文件失败：{e}"))?;
    if !meta.is_file() || meta.len() == 0 {
        return Err("下载的文件为空".into());
    }
    let mut file = fs::File::open(path).map_err(|e| format!("打开书籍文件失败：{e}"))?;
    let mut head = [0u8; 8];
    let n = file
        .read(&mut head)
        .map_err(|e| format!("读取书籍文件失败：{e}"))?;
    if format.eq_ignore_ascii_case("pdf") {
        if head[..n.min(5)] == *b"%PDF-" {
            return Ok(());
        }
        return Err("下载的文件不是有效的 PDF".into());
    }
    if !head[..n.min(2)] .eq(b"PK") {
        return Err("下载的文件不是有效的 EPUB".into());
    }
    let needle = b"META-INF/container.xml";
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("读取书籍文件失败：{e}"))?;
    let mut buffer = vec![0u8; 64 * 1024];
    let mut carry: Vec<u8> = Vec::new();
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|e| format!("读取书籍文件失败：{e}"))?;
        if count == 0 {
            break;
        }
        let mut window = Vec::with_capacity(carry.len() + count);
        window.extend_from_slice(&carry);
        window.extend_from_slice(&buffer[..count]);
        if window
            .windows(needle.len())
            .any(|window| window == needle)
        {
            return Ok(());
        }
        let keep = needle.len().saturating_sub(1);
        carry = if window.len() > keep {
            window[window.len() - keep..].to_vec()
        } else {
            window
        };
    }
    Err("下载的文件不是有效的 EPUB".into())
}

fn cache_info(app: &AppHandle, id: &str, rel: &str, format: &str, version: &str) -> Value {
    let Ok(file) = store::sync_path(app, rel) else {
        return json!({
            "cachedSize": 0,
            "cachedVersion": Value::Null,
            "cachedAt": Value::Null,
            "cacheStale": false,
        });
    };
    let size = fs::metadata(&file)
        .ok()
        .filter(|meta| meta.is_file() && meta.len() > 0)
        .map(|meta| meta.len())
        .unwrap_or(0);
    if size == 0 {
        return json!({
            "cachedSize": 0,
            "cachedVersion": Value::Null,
            "cachedAt": Value::Null,
            "cacheStale": false,
        });
    }
    let meta = read_meta(app, id)
        .filter(|meta| meta.path.trim() == rel.trim())
        .or_else(|| {
            let meta = CacheMeta {
                version: version.to_string(),
                size,
                format: format.to_string(),
                path: rel.to_string(),
                cached_at: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
            };
            let raw = serde_json::to_vec(&meta).ok()?;
            write_atomic(&meta_file(app, id).ok()?, &raw).ok()?;
            Some(meta)
        });
    let cached_version = meta
        .as_ref()
        .map(|m| m.version.trim().to_string())
        .filter(|v| !v.is_empty());
    let stale = cached_version
        .as_deref()
        .map(|v| v != version)
        .unwrap_or(true);
    json!({
        "cachedSize": size,
        "cachedVersion": cached_version,
        "cachedAt": meta.as_ref().map(|m| m.cached_at),
        "cacheStale": stale,
    })
}

fn build_book_item(
    app: &AppHandle,
    rel: &str,
    name: &str,
    format: &str,
    size: u64,
    mtime: i64,
    update_time: Option<String>,
    finished: bool,
) -> Value {
    let ext_len = format.len() + 1;
    let title = if name.len() > ext_len {
        name[..name.len() - ext_len].to_string()
    } else {
        name.to_string()
    };
    let key = book_key_for_rel(rel);
    let id = book_id_for_key(&key);
    let version = version_for(&key, size, update_time.as_deref());
    let info = cache_info(app, &id, rel, format, &version);
    let has_cover = cover_available(app, &id, &version);
    json!({
        "id": id,
        "title": if title.trim().is_empty() { name.to_string() } else { title },
        "format": format,
        "fmt": format,
        "filename": name,
        "path": rel,
        "r2Key": key,
        "finishedFolder": finished,
        "size": size,
        "version": version,
        "mtime": if mtime > 0 { json!(mtime) } else { Value::Null },
        "updateTime": update_time,
        "cachedSize": info.get("cachedSize").cloned().unwrap_or_else(|| json!(0)),
        "cachedVersion": info.get("cachedVersion").cloned().unwrap_or(Value::Null),
        "cachedAt": info.get("cachedAt").cloned().unwrap_or(Value::Null),
        "cacheStale": info.get("cacheStale").cloned().unwrap_or_else(|| json!(false)),
        "hasCover": has_cover,
    })
}

async fn collect_book_folder(
    app: &AppHandle,
    dir: &str,
    finished: bool,
    rows: &mut Vec<(i64, usize, String, Value)>,
) -> Result<(), String> {
    let listed = match baidu::baidu_list_dir(app.clone(), dir.to_string()).await {
        Ok(value) => value,
        Err(err) if err.contains("目录不存在") => return Ok(()),
        Err(err) => return Err(err),
    };
    let Some(entries) = listed.as_array() else {
        return Ok(());
    };
    for entry in entries {
        if entry
            .get("isDir")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        let Ok(format) = format_of(name) else {
            continue;
        };
        let rel = book_rel_for(name, finished);
        let size = entry.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
        let mtime = entry
            .get("mtime")
            .and_then(|v| v.as_i64())
            .unwrap_or_default();
        let update_time = entry
            .get("updateTime")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let item = build_book_item(app, &rel, name, &format, size, mtime, update_time, finished);
        rows.push((mtime, if finished { 1 } else { 0 }, name.to_ascii_lowercase(), item));
    }
    Ok(())
}

#[tauri::command]
pub async fn book_list(app: AppHandle) -> Result<Value, String> {
    let mut rows: Vec<(i64, usize, String, Value)> = Vec::new();
    collect_book_folder(&app, BOOKS_DIR, false, &mut rows).await?;
    collect_book_folder(&app, FINISHED_DIR, true, &mut rows).await?;
    rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
    if let Some(index) = remote_cover_index(&app).await {
        let mut pending_uploads: Vec<(String, String, Vec<u8>)> = Vec::new();
        for (_, _, _, item) in rows.iter_mut() {
            let id = item
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let version = item
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if id.is_empty() || version.is_empty() {
                continue;
            }
            if index.contains(&(id.clone(), version.clone())) {
                item["hasCover"] = json!(true);
            } else if item.get("hasCover").and_then(|v| v.as_bool()) == Some(true) {
                if let Some(bytes) = read_local_cover(&app, &id, &version) {
                    pending_uploads.push((id, version, bytes));
                }
            }
        }
        if !pending_uploads.is_empty() {
            let upload_app = app.clone();
            tauri::async_runtime::spawn(async move {
                for (id, version, bytes) in pending_uploads {
                    if let Err(err) =
                        upload_cover_remote(&upload_app, &id, &version, &bytes).await
                    {
                        eprintln!("同步书籍封面到网盘失败（{id}）：{err}");
                    }
                }
            });
        }
    }
    Ok(Value::Array(rows.into_iter().map(|(_, _, _, item)| item).collect()))
}

fn migrate_cache_after_move(
    app: &AppHandle,
    old_id: &str,
    new_id: &str,
    old_rel: &str,
    new_rel: &str,
    version: &str,
    old_cover_version: Option<&str>,
) {
    if old_id == new_id && old_rel == new_rel {
        return;
    }
    if old_rel != new_rel {
        let _ = store::sync_move_path(app, old_rel, new_rel);
    }
    let old_meta = meta_file(app, old_id).ok();
    if let Some(old_meta) = old_meta {
        if old_meta.is_file() {
            if let Ok(raw) = fs::read_to_string(&old_meta) {
                if let Ok(mut meta) = serde_json::from_str::<CacheMeta>(&raw) {
                    meta.version = version.to_string();
                    meta.path = new_rel.to_string();
                    if let Ok(bytes) = serde_json::to_vec(&meta) {
                        if let Ok(path) = meta_file(app, new_id) {
                            let _ = write_atomic(&path, &bytes);
                        }
                    }
                }
            }
            let _ = fs::remove_file(&old_meta);
        }
    }
    if old_id != new_id {
        if let Some(old_version) = old_cover_version {
            if let Ok(old_cover) = store::sync_path(app, &cover_remote_rel(old_id, old_version)) {
                if old_cover.is_file() {
                    if let Ok(new_cover) = store::sync_path(app, &cover_remote_rel(new_id, version)) {
                        if let Some(parent) = new_cover.parent() {
                            let _ = fs::create_dir_all(parent);
                        }
                        if new_cover.exists() {
                            let _ = fs::remove_file(&new_cover);
                        }
                        let _ = fs::rename(&old_cover, &new_cover);
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub async fn book_set_finished(
    app: AppHandle,
    path: String,
    finished: bool,
) -> Result<Value, String> {
    let (rel, name, _) = split_book_path(&path)?;
    let format = format_of(&name)?;
    let target_rel = book_rel_for(&name, finished);
    let old_key = book_key_for_rel(&rel);
    let new_key = book_key_for_rel(&target_rel);
    let old_id = book_id_for_key(&old_key);
    let new_id = book_id_for_key(&new_key);
    let mut old_cover_version = None;
    if rel != target_rel {
        if let Ok(Some(entry)) = baidu::stat_rel_entry(&app, &rel).await {
            let old_size = entry
                .get("size")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let old_update_time = entry
                .get("updateTime")
                .and_then(|v| v.as_str());
            old_cover_version = Some(version_for(&old_key, old_size, old_update_time));
        }
        baidu::move_rel(&app, &rel, &target_rel).await?;
    }
    let stat = baidu::stat_rel_entry(&app, &target_rel).await?;
    let size = stat
        .as_ref()
        .and_then(|entry| entry.get("size"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let mtime = stat
        .as_ref()
        .and_then(|entry| entry.get("mtime"))
        .and_then(|v| v.as_i64())
        .unwrap_or_default();
    let update_time = stat
        .as_ref()
        .and_then(|entry| entry.get("updateTime"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let version = version_for(&new_key, size, update_time.as_deref());
    if rel != target_rel {
        migrate_cache_after_move(
            &app,
            &old_id,
            &new_id,
            &rel,
            &target_rel,
            &version,
            old_cover_version.as_deref(),
        );
        if let Some(old_version) = old_cover_version {
            if old_id != new_id || old_version != version {
                let old_cover_rel = cover_remote_rel(&old_id, &old_version);
                let new_cover_rel = cover_remote_rel(&new_id, &version);
                if baidu::move_rel(&app, &old_cover_rel, &new_cover_rel)
                    .await
                    .is_err()
                {
                    if let Some(bytes) = read_local_cover(&app, &new_id, &version) {
                        let upload_app = app.clone();
                        let upload_id = new_id.clone();
                        let upload_version = version.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(err) = upload_cover_remote(
                                &upload_app,
                                &upload_id,
                                &upload_version,
                                &bytes,
                            )
                            .await
                            {
                                eprintln!("迁移书籍封面到网盘失败（{upload_id}）：{err}");
                            }
                        });
                    }
                }
            }
        }
    }
    Ok(build_book_item(
        &app,
        &target_rel,
        &name,
        &format,
        size,
        mtime,
        update_time,
        finished,
    ))
}

async fn ensure_book_cache_file(
    app: &AppHandle,
    id: &str,
    path: &str,
    version: &str,
    format: Option<String>,
    store_cache: bool,
    task: Option<&BackgroundTask>,
) -> Result<(PathBuf, String, bool), String> {
    let id = safe_id(id)?;
    let (rel, detected_format) = validate_book_path(path)?;
    let format = format
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| detected_format.clone());
    if format != detected_format {
        return Err("书籍格式与文件扩展名不一致".into());
    }
    let key = book_key_for_rel(&rel);
    if book_id_for_key(&key) != id {
        return Err("书籍 ID 不匹配".into());
    }
    let normalized_version = version.trim().to_string();
    if normalized_version.is_empty() {
        return Err("书籍版本无效".into());
    }
    if crate::vfs::unified_storage_on_windows() {
        let file = crate::vfs::ensure_placeholder(app, &rel)?;
        let size = fs::metadata(&file).map(|meta| meta.len()).unwrap_or(0);
        write_cache_meta(app, &id, &format, &rel, &normalized_version, size)?;
        return Ok((file, format, false));
    }
    let file = store::sync_path(app, &rel)?;
    let meta = read_meta(app, &id);
    let cache_current = meta
        .as_ref()
        .map(|m| {
            m.version == normalized_version
                && m.format == format
                && m.path.trim() == rel.trim()
        })
        .unwrap_or(false);
    if cache_current && validate_file_format(&file, &format).is_ok() {
        return Ok((file, format, false));
    }
    let cached_any = validate_file_format(&file, &format).is_ok();
    let cfg = match baidu::ensure_config(app, false) {
        Ok(cfg) => cfg,
        Err(err) => {
            if cached_any {
                return Ok((file, format, false));
            }
            return Err(err);
        }
    };
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp = if store_cache {
        let parent = file
            .parent()
            .ok_or_else(|| "本地同步盘路径无效".to_string())?;
        fs::create_dir_all(parent).map_err(|e| format!("创建本地同步盘目录失败：{e}"))?;
        parent.join(format!(".{}.{}.tmp-{}", id, format, nanos))
    } else {
        cache_dir(app)?.join(format!(".{}.{}.tmp-{}", id, format, nanos))
    };
    if let Some(task) = task {
        if task.progress(Some(0), "正在下载书籍…").await {
            return Err("已取消下载".into());
        }
    }
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut last_total: Option<u64> = None;
    let result = baidu::download_remote_to_file_advanced(
        app,
        &cfg,
        &rel,
        &temp,
        false,
        |received, total| {
            if total.is_some() {
                last_total = total;
            }
            let now = Instant::now();
            if now.duration_since(last_emit).as_millis() >= 150 {
                last_emit = now;
                let known_total = total.or(last_total);
                if let Some(task) = task {
                    let percent = known_total
                        .filter(|value| *value > 0)
                        .map(|value| {
                            ((received as f64 / value as f64) * 100.0)
                                .round()
                                .min(100.0) as u32
                        });
                    let message = transfer_progress_text("已下载", received, known_total);
                    if task.report(percent, message) {
                        return false;
                    }
                }
            }
            true
        },
    )
    .await;
    match result {
        Ok(Some(size)) => {
            if let Err(err) = validate_file_format(&temp, &format) {
                let _ = fs::remove_file(&temp);
                if cached_any {
                    return Ok((file, format, false));
                }
                return Err(err);
            }
            if store_cache {
                if file.exists() {
                    let _ = fs::remove_file(&file);
                }
                fs::rename(&temp, &file).map_err(|e| {
                    let _ = fs::remove_file(&temp);
                    format!("保存本地书籍文件失败：{e}")
                })?;
                write_cache_meta(app, &id, &format, &rel, &normalized_version, size)?;
                Ok((file, format, false))
            } else {
                Ok((temp, format, true))
            }
        }
        Ok(None) => {
            let _ = fs::remove_file(&temp);
            if cached_any {
                Ok((file, format, false))
            } else {
                Err(format!("百度网盘书籍不存在：{rel}"))
            }
        }
        Err(err) => {
            let _ = fs::remove_file(&temp);
            if cached_any {
                Ok((file, format, false))
            } else {
                Err(err)
            }
        }
    }
}

#[tauri::command]
pub async fn book_get_file(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
    cache: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    let label = path
        .rsplit('/')
        .next()
        .unwrap_or(path.as_str())
        .to_string();
    let store_cache = cache.unwrap_or(true);
    let task = if cache == Some(false) {
        None
    } else {
        Some(
            BackgroundTask::start(
                "book-load",
                &format!("读取书籍 {}", label),
                "正在准备书籍…",
                Some(0),
            )
            .await,
        )
    };
    let result: Result<Vec<u8>, String> = async {
        let (file_path, _fmt, temp) = ensure_book_cache_file(
            &app,
            &id,
            &path,
            &version,
            format,
            store_cache,
            task.as_ref(),
        )
        .await?;
        if let Some(task) = &task {
            if task.progress(None, "正在载入阅读内容…").await {
                if temp {
                    let _ = fs::remove_file(&file_path);
                }
                return Err("已取消下载".into());
            }
        }
        let read_path = file_path.clone();
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            fs::read(&read_path).map_err(|e| format!("读取书籍文件失败：{e}"))
        })
        .await
        .map_err(|e| format!("读取书籍文件失败：{e}"))??;
        if temp {
            let _ = fs::remove_file(&file_path);
        }
        Ok(bytes)
    }
    .await;
    match result {
        Ok(bytes) => {
            if let Some(task) = task {
                task.finish(true, "书籍已就绪").await;
            }
            Ok(tauri::ipc::Response::new(bytes))
        }
        Err(err) => {
            if let Some(task) = task {
                task.finish(false, &err).await;
            }
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn book_cache_file(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
) -> Result<Value, String> {
    let label = path
        .rsplit('/')
        .next()
        .unwrap_or(path.as_str())
        .to_string();
    let task = BackgroundTask::start(
        "book-cache",
        &format!("下载书籍 {} 到本地同步盘", label),
        "正在准备下载…",
        Some(0),
    )
    .await;
    let result: Result<(u64, String), String> = async {
        let (file_path, fmt, _) = ensure_book_cache_file(
            &app,
            &id,
            &path,
            &version,
            format,
            true,
            Some(&task),
        )
        .await?;
        if crate::vfs::unified_storage_on_windows() {
            let rel = validate_book_path(&path)?.0;
            let app_for_hydrate = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                crate::vfs::hydrate_rel(&app_for_hydrate, &rel)
            })
            .await
            .map_err(|e| format!("下载书籍到同步文件夹失败：{e}"))??;
        }
        let size = fs::metadata(&file_path)
            .map(|meta| meta.len())
            .map_err(|e| format!("读取书籍缓存失败：{e}"))?;
        Ok((size, fmt))
    }
    .await;
    match result {
        Ok((size, fmt)) => {
            task.finish(true, "书籍已保存到本地同步盘").await;
            let meta = read_meta(&app, &id);
            let cached_version = meta
                .as_ref()
                .map(|m| m.version.clone())
                .filter(|value| !value.trim().is_empty());
            Ok(json!({
                "cachedSize": size,
                "cachedVersion": cached_version,
                "cachedAt": meta.as_ref().map(|m| m.cached_at),
                "cacheStale": cached_version.as_deref().map(|v| v != version.trim()).unwrap_or(false),
                "format": fmt,
            }))
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn book_get_cover(
    app: AppHandle,
    id: String,
    version: String,
) -> Result<tauri::ipc::Response, String> {
    let id = safe_id(&id)?;
    let normalized_version = version.trim();
    if let Some(bytes) = read_local_cover(&app, &id, normalized_version) {
        return Ok(tauri::ipc::Response::new(bytes));
    }
    match fetch_remote_cover(&app, &id, normalized_version).await {
        Ok(Some(bytes)) => Ok(tauri::ipc::Response::new(bytes)),
        Ok(None) => Err("尚未抽取封面".into()),
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub fn book_save_cover(
    app: AppHandle,
    id: String,
    version: String,
    data_base64: String,
) -> Result<Value, String> {
    let id = safe_id(&id)?;
    let normalized_version = version.trim().to_string();
    if normalized_version.is_empty() {
        return Err("书籍版本无效".into());
    }
    let trimmed = data_base64.trim();
    let payload = trimmed
        .strip_prefix("data:")
        .and_then(|value| value.split_once(','))
        .map(|(_, body)| body)
        .unwrap_or(trimmed);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|_| "封面图片编码无效".to_string())?;
    if bytes.is_empty() {
        return Err("封面图片为空".into());
    }
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("封面图片过大".into());
    }
    if !is_cover_image(&bytes) {
        return Err("封面图片格式无效".into());
    }
    write_local_cover(&app, &id, &normalized_version, &bytes)?;
    let upload_app = app.clone();
    let upload_id = id.clone();
    let upload_version = normalized_version.clone();
    let upload_bytes = bytes.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(err) =
            upload_cover_remote(&upload_app, &upload_id, &upload_version, &upload_bytes).await
        {
            eprintln!("同步书籍封面到网盘失败（{upload_id}）：{err}");
        }
    });
    Ok(json!({"hasCover": true}))
}

fn remove_cache_files(app: &AppHandle, id: &str, rel: Option<&str>) -> Result<(), String> {
    let id = safe_id(id)?;
    let target_rel = rel
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| read_meta(app, &id).map(|meta| meta.path.trim().to_string()))
        .filter(|value| !value.is_empty());
    if let Some(rel) = target_rel {
        if crate::vfs::unified_storage_on_windows() {
            crate::vfs::dehydrate_rel(app, &rel)?;
        } else {
            store::sync_remove_path(app, &rel)?;
        }
    }
    let meta = meta_file(app, &id)?;
    if meta.is_file() {
        fs::remove_file(&meta).map_err(|e| format!("删除书籍本地状态失败：{e}"))?;
    }
    Ok(())
}

fn remove_local_cover_files(app: &AppHandle, id: &str) {
    if crate::vfs::unified_storage_on_windows() {
        return;
    }
    let Ok(covers) = store::sync_path(app, COVERS_DIR) else {
        return;
    };
    let prefix = format!("{id}__");
    if let Ok(entries) = fs::read_dir(&covers) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(&prefix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

#[tauri::command]
pub fn book_remove_cache(
    app: AppHandle,
    id: String,
    path: Option<String>,
) -> Result<(), String> {
    let rel = match path.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(validate_book_path(value)?.0),
        None => None,
    };
    remove_cache_files(&app, &id, rel.as_deref())
}

#[tauri::command]
pub fn book_cache_status(app: AppHandle) -> Result<Value, String> {
    let dir = cache_dir(&app)?;
    let mut map = serde_json::Map::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(id) = name.strip_suffix(".meta.json") else {
                continue;
            };
            if safe_id(id).is_err() {
                continue;
            }
            let Some(meta) = read_json_file::<CacheMeta>(&entry.path()) else {
                continue;
            };
            let Ok(file) = store::sync_path(&app, &meta.path) else {
                continue;
            };
            let size = fs::metadata(&file)
                .ok()
                .filter(|info| info.is_file() && info.len() > 0)
                .map(|info| info.len())
                .unwrap_or(0);
            if size == 0 {
                continue;
            }
            map.insert(
                id.to_string(),
                json!({
                    "cachedSize": size,
                    "cachedVersion": meta.version,
                    "cachedAt": meta.cached_at,
                    "cacheStale": false,
                }),
            );
        }
    }
    Ok(Value::Object(map))
}

fn read_json_file<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<T>(&raw).ok()
}

#[tauri::command]
pub async fn book_delete(
    app: AppHandle,
    path: String,
    id: String,
    version: String,
) -> Result<Value, String> {
    let rel = validate_book_path(&path)?.0;
    let id = safe_id(&id)?;
    let key = book_key_for_rel(&rel);
    if book_id_for_key(&key) != id {
        return Err("书籍 ID 不匹配".into());
    }
    let version = version.trim().to_string();
    let mut rels = vec![rel.clone()];
    if !version.is_empty() {
        rels.push(cover_remote_rel(&id, &version));
    }
    if let Some(index) = remote_cover_index(&app).await {
        for (cover_id, cover_version) in index {
            if cover_id == id {
                let cover_rel = cover_remote_rel(&cover_id, &cover_version);
                if !rels.contains(&cover_rel) {
                    rels.push(cover_rel);
                }
            }
        }
    }
    baidu::baidu_delete(app.clone(), rels).await?;
    if let Err(err) = remove_cache_files(&app, &id, Some(&rel)) {
        eprintln!("删除书籍本地文件失败（{id}）：{err}");
    }
    remove_local_cover_files(&app, &id);
    Ok(json!({"deleted": true, "id": id}))
}

// Keep store import used for default app data helpers if expanded later.
#[allow(dead_code)]
fn _store_marker(_: &store::AppConfig) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn book_id_and_version_are_stable() {
        let key = "baidu:书籍/测试之书.epub";
        let id = book_id_for_key(key);
        assert!(id.starts_with('b'));
        assert_eq!(id.len(), 21);
        assert_eq!(id, book_id_for_key(key));
        let v1 = version_for(key, 1234, Some("2026-12-21 08:00:00"));
        assert!(v1.starts_with("baidu-"));
        assert_eq!(v1.len(), 22);
        assert_ne!(v1, version_for(key, 1235, Some("2026-12-21 08:00:00")));
        assert_ne!(v1, version_for(key, 1234, Some("2026-12-21 08:00:01")));
    }

    #[test]
    fn validate_book_path_rejects_invalid_paths() {
        assert_eq!(
            validate_book_path("书籍/测试.epub").unwrap(),
            ("书籍/测试.epub".to_string(), "epub".to_string())
        );
        assert_eq!(
            validate_book_path("书籍/指南.PDF").unwrap(),
            ("书籍/指南.PDF".to_string(), "pdf".to_string())
        );
        assert_eq!(
            validate_book_path("书籍/已读完/测试.epub").unwrap(),
            ("书籍/已读完/测试.epub".to_string(), "epub".to_string())
        );
        assert!(validate_book_path("书籍/../secret.epub").is_err());
        assert!(validate_book_path("笔记/测试.epub").is_err());
        assert!(validate_book_path("书籍/sub/测试.epub").is_err());
        assert!(validate_book_path("书籍/已读完/sub/测试.epub").is_err());
        assert!(validate_book_path("书籍/.hidden.epub").is_err());
        assert!(validate_book_path("书籍/测试.txt").is_err());
    }

    #[test]
    fn validate_book_bytes_checks_signature_and_format() {
        let epub = b"PK\x03\x04....META-INF/container.xml....";
        assert!(validate_bytes(epub, "epub").is_ok());
        assert!(validate_bytes(b"not a zip", "epub").is_err());
        assert!(validate_bytes(b"%PDF-1.7\n", "pdf").is_ok());
        assert!(validate_bytes(b"PK\x03\x04", "pdf").is_err());
        assert!(validate_bytes(b"", "epub").is_err());
    }

    #[test]
    fn safe_id_rejects_path_characters() {
        assert!(safe_id("babc123").is_ok());
        assert!(safe_id("../x").is_err());
        assert!(safe_id("a/b").is_err());
        assert!(safe_id("").is_err());
    }

    #[test]
    fn cover_remote_name_roundtrips() {
        let id = book_id_for_key("baidu:书籍/测试之书.epub");
        let version = version_for("baidu:书籍/测试之书.epub", 1234, Some("2026-12-24 08:00:00"));
        let name = cover_remote_name(&id, &version);
        assert_eq!(name, format!("{id}__{version}.jpg"));
        assert_eq!(
            parse_cover_remote_name(&name),
            Some((id.clone(), version.clone()))
        );
        assert_eq!(
            cover_remote_rel(&id, &version),
            format!(".db/书籍/covers/{id}__{version}.jpg")
        );
        assert!(parse_cover_remote_name("invalid.jpg").is_none());
        assert!(parse_cover_remote_name("b123__x.png").is_none());
        assert!(parse_cover_remote_name("b123.png").is_none());
    }

    #[test]
    fn cover_image_signature_validation() {
        assert!(is_cover_image(&[0xff, 0xd8, 0xff]));
        assert!(is_cover_image(b"\x89PNG\r\n\x1a\nrest"));
        assert!(is_cover_image(b"RIFFxxxxWEBPrest"));
        assert!(!is_cover_image(b"GIF89a"));
        assert!(!is_cover_image(b""));
    }
}
