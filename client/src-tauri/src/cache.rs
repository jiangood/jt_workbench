use serde_json::{json, Value};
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
            bytes += meta.len();
            files += 1;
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
    let (music_bytes, music_files) = dir_stats(&app_data_subdir(&app, "music")?);
    let (books_bytes, books_files) = dir_stats(&app_data_subdir(&app, "books")?);
    let (cache_bytes, cache_files) = generic_cache_stats(&app_data_subdir(&app, "cache")?);
    let (update_bytes, update_files) = crate::update::update_cache_stats(&app);
    let total_bytes = music_bytes + books_bytes + cache_bytes + update_bytes;
    Ok(json!({
        "totalBytes": total_bytes,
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

fn clear_books_cache(app: &AppHandle) -> Result<u64, String> {
    let dir = app_data_subdir(app, "books")?;
    let (bytes, _) = dir_stats(&dir);
    if !dir.is_dir() {
        return Ok(0);
    }
    let entries = fs::read_dir(&dir).map_err(|e| format!("读取书籍缓存目录失败：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(bytes)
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

/// 清理本机可重新获取的缓存：音乐缓存、书籍离线缓存、界面缓存与更新包。
/// 保留百度授权、应用配置、AI 配置以及播放/阅读偏好，不清除网盘数据。
#[tauri::command]
pub async fn app_cache_clear(app: AppHandle, keep_music_id: Option<String>) -> Result<Value, String> {
    let music = crate::music::music_cache_clear(app.clone(), keep_music_id)?;
    let music_bytes = music
        .get("removedBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let books_bytes = clear_books_cache(&app)?;
    let cache_bytes = clear_generic_cache(&app)?;
    let update = crate::update::clear_update_cache(app.clone()).await?;
    let update_bytes = update
        .get("freedBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let freed_bytes = music_bytes + books_bytes + cache_bytes + update_bytes;
    Ok(json!({
        "freedBytes": freed_bytes,
        "musicBytes": music_bytes,
        "booksBytes": books_bytes,
        "cacheBytes": cache_bytes,
        "updateBytes": update_bytes,
    }))
}
