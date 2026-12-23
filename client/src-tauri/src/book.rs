use crate::{baidu, store};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const BOOKS_DIR: &str = "书籍";
const FINISHED_DIR: &str = "书籍/已读完";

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

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CoverMeta {
    #[serde(default)]
    version: String,
    #[serde(default)]
    updated_at: i64,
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
        .join("books");
    fs::create_dir_all(&dir).map_err(|e| format!("创建书籍缓存目录失败：{e}"))?;
    Ok(dir)
}

fn cache_file(app: &AppHandle, id: &str, format: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    let ext = if format.eq_ignore_ascii_case("pdf") {
        "pdf"
    } else {
        "epub"
    };
    Ok(cache_dir(app)?.join(format!("{id}.{ext}")))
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

fn covers_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = cache_dir(app)?.join("covers");
    fs::create_dir_all(&dir).map_err(|e| format!("创建封面缓存目录失败：{e}"))?;
    Ok(dir)
}

fn cover_file(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    Ok(covers_dir(app)?.join(format!("{id}.jpg")))
}

fn cover_meta_file(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    Ok(covers_dir(app)?.join(format!("{id}.json")))
}

fn read_cover_meta(app: &AppHandle, id: &str) -> Option<CoverMeta> {
    let path = cover_meta_file(app, id).ok()?;
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<CoverMeta>(&raw).ok()
}

fn cover_available(app: &AppHandle, id: &str, version: &str) -> bool {
    let Ok(file) = cover_file(app, id) else {
        return false;
    };
    if !file.is_file() || fs::metadata(&file).map(|m| m.len()).unwrap_or(0) == 0 {
        return false;
    }
    read_cover_meta(app, id)
        .map(|meta| !meta.version.trim().is_empty() && meta.version.trim() == version.trim())
        .unwrap_or(false)
}

fn read_cache_file(path: &PathBuf, format: &str) -> Option<Vec<u8>> {
    let bytes = fs::read(path).ok()?;
    if validate_bytes(&bytes, format).is_ok() {
        Some(bytes)
    } else {
        None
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

fn write_cache(
    app: &AppHandle,
    id: &str,
    format: &str,
    rel: &str,
    version: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let file = cache_file(app, id, format)?;
    write_atomic(&file, bytes)?;
    let meta = CacheMeta {
        version: version.to_string(),
        size: bytes.len() as u64,
        format: format.to_string(),
        path: rel.to_string(),
        cached_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    };
    let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    write_atomic(&meta_file(app, id)?, &raw)?;
    // 换格式（例如同名书籍由 epub 换成 pdf）时清理另一份旧缓存。
    let other_ext = if format.eq_ignore_ascii_case("pdf") {
        "epub"
    } else {
        "pdf"
    };
    let other = cache_dir(app)?.join(format!("{}.{}", safe_id(id)?, other_ext));
    if other.is_file() {
        let _ = fs::remove_file(other);
    }
    Ok(())
}

fn cache_info(app: &AppHandle, id: &str, format: &str, version: &str) -> Value {
    let Ok(file) = cache_file(app, id, format) else {
        return json!({
            "cachedSize": 0,
            "cachedVersion": Value::Null,
            "cachedAt": Value::Null,
            "cacheStale": false,
        });
    };
    if !file.is_file() {
        return json!({
            "cachedSize": 0,
            "cachedVersion": Value::Null,
            "cachedAt": Value::Null,
            "cacheStale": false,
        });
    }
    let size = fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
    if size == 0 {
        return json!({
            "cachedSize": 0,
            "cachedVersion": Value::Null,
            "cachedAt": Value::Null,
            "cacheStale": false,
        });
    }
    let meta = read_meta(app, id);
    let cached_version = meta
        .as_ref()
        .map(|m| m.version.trim().to_string())
        .filter(|v| !v.is_empty());
    let stale = cached_version
        .as_deref()
        .map(|v| v != version)
        .unwrap_or(false);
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
    let info = cache_info(app, &id, format, &version);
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
    Ok(Value::Array(rows.into_iter().map(|(_, _, _, item)| item).collect()))
}

fn migrate_cache_after_move(
    app: &AppHandle,
    old_id: &str,
    new_id: &str,
    rel: &str,
    version: &str,
) {
    if old_id == new_id {
        return;
    }
    let Ok(dir) = cache_dir(app) else {
        return;
    };
    for ext in ["epub", "pdf"] {
        let old_file = dir.join(format!("{old_id}.{ext}"));
        if !old_file.is_file() {
            continue;
        }
        let new_file = dir.join(format!("{new_id}.{ext}"));
        if new_file.exists() {
            let _ = fs::remove_file(&new_file);
        }
        let _ = fs::rename(&old_file, &new_file);
    }
    let old_meta = dir.join(format!("{old_id}.meta.json"));
    if old_meta.is_file() {
        if let Ok(raw) = fs::read_to_string(&old_meta) {
            if let Ok(mut meta) = serde_json::from_str::<CacheMeta>(&raw) {
                meta.version = version.to_string();
                meta.path = rel.to_string();
                if let Ok(bytes) = serde_json::to_vec(&meta) {
                    let _ = write_atomic(&dir.join(format!("{new_id}.meta.json")), &bytes);
                }
            }
        }
        let _ = fs::remove_file(&old_meta);
    }
    let covers = dir.join("covers");
    let old_cover = covers.join(format!("{old_id}.jpg"));
    if old_cover.is_file() {
        let new_cover = covers.join(format!("{new_id}.jpg"));
        if new_cover.exists() {
            let _ = fs::remove_file(&new_cover);
        }
        let _ = fs::rename(&old_cover, &new_cover);
    }
    let old_cover_meta = covers.join(format!("{old_id}.json"));
    if old_cover_meta.is_file() {
        let meta = read_cover_meta(app, old_id).unwrap_or_default();
        let next = CoverMeta {
            version: version.to_string(),
            updated_at: if meta.updated_at > 0 {
                meta.updated_at
            } else {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0)
            },
        };
        if let Ok(raw) = serde_json::to_vec(&next) {
            let _ = write_atomic(&covers.join(format!("{new_id}.json")), &raw);
        }
        let _ = fs::remove_file(&old_cover_meta);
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
    if rel != target_rel {
        baidu::move_rel(&app, &rel, &target_rel).await?;
    }
    let old_key = book_key_for_rel(&rel);
    let new_key = book_key_for_rel(&target_rel);
    let old_id = book_id_for_key(&old_key);
    let new_id = book_id_for_key(&new_key);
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
        migrate_cache_after_move(&app, &old_id, &new_id, &target_rel, &version);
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

async fn load_book_bytes(
    app: &AppHandle,
    id: &str,
    path: &str,
    version: &str,
    format: Option<String>,
    store_cache: bool,
) -> Result<(Vec<u8>, String), String> {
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
    let file = cache_file(app, &id, &format)?;
    let meta = read_meta(app, &id);
    let cache_current = meta
        .as_ref()
        .map(|m| m.version == normalized_version && m.format == format)
        .unwrap_or(false);
    if cache_current {
        if let Some(bytes) = read_cache_file(&file, &format) {
            return Ok((bytes, format));
        }
    }
    let cached_any = || read_cache_file(&file, &format);
    let cfg = match baidu::ensure_config(app, false) {
        Ok(cfg) => cfg,
        Err(err) => {
            if let Some(bytes) = cached_any() {
                return Ok((bytes, format));
            }
            return Err(err);
        }
    };
    match baidu::read_bytes_remote(app, &cfg, &rel).await {
        Ok(Some(bytes)) => {
            validate_bytes(&bytes, &format)?;
            if store_cache {
                write_cache(app, &id, &format, &rel, &normalized_version, &bytes)?;
            }
            Ok((bytes, format))
        }
        Ok(None) => {
            if let Some(bytes) = cached_any() {
                return Ok((bytes, format));
            }
            Err(format!("百度网盘书籍不存在：{rel}"))
        }
        Err(err) => {
            if let Some(bytes) = cached_any() {
                return Ok((bytes, format));
            }
            Err(err)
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
    let (bytes, _) = load_book_bytes(
        &app,
        &id,
        &path,
        &version,
        format,
        cache.unwrap_or(true),
    )
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn book_cache_file(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
) -> Result<Value, String> {
    let (bytes, fmt) = load_book_bytes(&app, &id, &path, &version, format, true).await?;
    let size = bytes.len() as u64;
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

#[tauri::command]
pub fn book_get_cover(
    app: AppHandle,
    id: String,
    version: String,
) -> Result<tauri::ipc::Response, String> {
    let id = safe_id(&id)?;
    let normalized_version = version.trim();
    let meta = read_cover_meta(&app, &id).ok_or_else(|| "尚未抽取封面".to_string())?;
    if normalized_version.is_empty() || meta.version.trim() != normalized_version {
        return Err("封面已过期，请重新抽取".into());
    }
    let path = cover_file(&app, &id)?;
    let bytes = fs::read(&path).map_err(|e| format!("读取封面失败：{e}"))?;
    if bytes.is_empty() {
        return Err("封面文件为空".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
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
    let is_image = bytes.starts_with(&[0xff, 0xd8])
        || bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || (bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP");
    if !is_image {
        return Err("封面图片格式无效".into());
    }
    write_atomic(&cover_file(&app, &id)?, &bytes)?;
    let meta = CoverMeta {
        version: normalized_version,
        updated_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    };
    let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    write_atomic(&cover_meta_file(&app, &id)?, &raw)?;
    Ok(json!({"hasCover": true}))
}

#[tauri::command]
pub fn book_remove_cache(app: AppHandle, id: String) -> Result<(), String> {
    let id = safe_id(&id)?;
    let dir = cache_dir(&app)?;
    for ext in ["epub", "pdf"] {
        let path = dir.join(format!("{id}.{ext}"));
        if path.is_file() {
            fs::remove_file(&path).map_err(|e| format!("删除书籍缓存失败：{e}"))?;
        }
    }
    let meta = dir.join(format!("{id}.meta.json"));
    if meta.is_file() {
        fs::remove_file(&meta).map_err(|e| format!("删除书籍缓存信息失败：{e}"))?;
    }
    Ok(())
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
}
