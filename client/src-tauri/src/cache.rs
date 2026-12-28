use serde_json::{json, Value};
use crate::store;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

/// 界面/偏好类缓存文件，清理缓存时保留，避免重置用户的播放与阅读设置。
const PRESERVED_CACHE_FILES: &[&str] = &[
    "music_player_prefs.json",
    "music_audio_fx.json",
    "music_online_quality.json",
    "reader_prefs.json",
];

fn dir_stats(path: &Path) -> (u64, u64) {
    let mut bytes = 0u64;
    let mut files = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            let (child_bytes, child_files) = dir_stats(&entry_path);
            bytes += child_bytes;
            files += child_files;
        } else if meta.is_file() {
            let size = if crate::vfs::unified_storage_on_windows() {
                crate::vfs::placeholder_on_disk_size(&entry_path).unwrap_or(0)
            } else {
                meta.len()
            };
            if size > 0 {
                bytes += size;
                files += 1;
            }
        }
    }
    (bytes, files)
}

fn generic_cache_stats(path: &Path) -> (u64, u64) {
    let mut bytes = 0u64;
    let mut files = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return (0, 0);
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if PRESERVED_CACHE_FILES.contains(&name.as_str()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            bytes += meta.len();
            files += 1;
        }
    }
    (bytes, files)
}

fn app_data_subdir(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    Ok(crate::store::app_data_dir(app)?.join(name))
}

#[tauri::command]
pub fn app_cache_stats(app: AppHandle) -> Result<Value, String> {
    let (music_bytes, music_files) = store::sync_path(&app, "音乐")
        .map(|dir| dir_stats(&dir))
        .unwrap_or((0, 0));
    let (books_bytes, books_files) = store::sync_path(&app, "书籍")
        .map(|dir| dir_stats(&dir))
        .unwrap_or((0, 0));
    let (cache_bytes, cache_files) = generic_cache_stats(&app_data_subdir(&app, "cache")?);
    let (update_bytes, update_files) = crate::update::update_cache_stats(&app);
    let clearable_bytes = cache_bytes + update_bytes;
    Ok(json!({
        "totalBytes": clearable_bytes,
        "musicBytes": music_bytes,
        "musicCount": music_files,
        "booksBytes": books_bytes,
        "booksCount": books_files,
        "cacheBytes": cache_bytes,
        "cacheCount": cache_files,
        "updateBytes": update_bytes,
        "updateCount": update_files,
    }))
}

fn clear_generic_cache(app: &AppHandle) -> Result<u64, String> {
    let dir = app_data_subdir(app, "cache")?;
    let (bytes, _) = generic_cache_stats(&dir);
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(0);
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if PRESERVED_CACHE_FILES.contains(&name.as_str()) {
            continue;
        }
        let path = entry.path();
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(bytes)
}

/// 清理可重新获取的本机界面缓存与更新包；本地同步盘中的音乐、书籍、笔记不删除。
/// 保留百度授权、应用配置以及播放/阅读偏好，不清除网盘数据。
#[tauri::command]
pub async fn app_cache_clear(
    app: AppHandle,
    _keep_music_id: Option<String>,
) -> Result<Value, String> {
    let cache_bytes = clear_generic_cache(&app)?;
    let update = crate::update::clear_update_cache(app.clone()).await?;
    let update_bytes = update
        .get("freedBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let freed_bytes = cache_bytes + update_bytes;
    Ok(json!({
        "freedBytes": freed_bytes,
        "musicBytes": 0,
        "booksBytes": 0,
        "cacheBytes": cache_bytes,
        "updateBytes": update_bytes,
    }))
}
