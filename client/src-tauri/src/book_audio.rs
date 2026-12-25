//! 听书云端音频：读取百度网盘 `.db/书籍/audio/<书名>/manifest.json`，
//! 按章节下载并校验缓存到本机，并注册 `jtspeech` 协议供前端 Audio 播放。

use crate::baidu;
use crate::{book, store};
use serde_json::Value;
use sha1::{Digest as _, Sha1};
use sha2::Sha256;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tauri::http::{Request, Response};
use tauri::AppHandle;

const AUDIO_DIR: &str = ".db/书籍/audio";

fn short_sha1(input: &str, len: usize) -> String {
    let mut hasher = Sha1::new();
    hasher.update(input.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest[..len.min(digest.len())].to_string()
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use sha2::Digest as _;
    let mut file = fs::File::open(path).map_err(|e| format!("读取文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|e| format!("读取文件失败：{e}"))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// 云端音频目录使用书籍文件名（含扩展名），已读/未读移动目录不影响识别。
pub(crate) fn book_filename(path: &str) -> Result<String, String> {
    let rel = baidu::normalize_rel(path, false)?;
    let name = rel.rsplit('/').next().unwrap_or("").trim();
    if name.is_empty() || name.starts_with('.') || name.contains('\\') {
        return Err("书籍文件名无效".into());
    }
    let lower = name.to_ascii_lowercase();
    if !lower.ends_with(".epub") && !lower.ends_with(".pdf") {
        return Err("仅支持 EPUB 或 PDF 书籍的云端音频".into());
    }
    Ok(name.to_string())
}

fn validate_audio_rel(audio: &str) -> Result<String, String> {
    let rel = audio.trim().replace('\\', "/");
    if rel.is_empty() || rel.starts_with('/') || rel.contains("..") {
        return Err("云端音频路径无效".into());
    }
    for part in rel.split('/') {
        if part.is_empty() || part.starts_with('.') {
            return Err("云端音频路径无效".into());
        }
    }
    let ext = audio_extension(&rel);
    if !matches!(ext.as_str(), "wav" | "mp3" | "m4a" | "aac" | "ogg" | "opus") {
        return Err("云端音频格式不支持".into());
    }
    Ok(rel)
}

fn audio_extension(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, ext)| ext.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

fn audio_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = store::app_data_dir(app)?.join("books").join("audio");
    fs::create_dir_all(&dir).map_err(|e| format!("创建听书缓存目录失败：{e}"))?;
    Ok(dir)
}

fn manifest_remote_rel(filename: &str) -> String {
    format!("{AUDIO_DIR}/{filename}/manifest.json")
}

/// 读取网盘上当前书籍的云端音频 manifest；文件不存在、内容不匹配或校验失败时返回 null。
#[tauri::command]
pub async fn book_audio_manifest(
    app: AppHandle,
    path: String,
    version: Option<String>,
) -> Result<Value, String> {
    let _ = version;
    let filename = book_filename(&path)?;
    let cfg = match baidu::ensure_config(&app, false) {
        Ok(cfg) => cfg,
        Err(_) => return Ok(Value::Null),
    };
    let _ = &cfg;
    let Some(bytes) =
        baidu::read_bytes_remote(&app, &cfg, &manifest_remote_rel(&filename)).await?
    else {
        return Ok(Value::Null);
    };
    let Ok(manifest) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(Value::Null);
    };
    if manifest.get("schema").and_then(Value::as_i64).unwrap_or(0) != 1 {
        return Ok(Value::Null);
    }
    let book_info = manifest.get("book").cloned().unwrap_or(Value::Null);
    let manifest_name = book_info
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !manifest_name.eq_ignore_ascii_case(&filename) {
        return Ok(Value::Null);
    }
    let manifest_size = book_info
        .get("size")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let manifest_hash = book_info
        .get("sha256")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    // 优先用本机已缓存的书籍文件校验内容 hash；未缓存时用网盘 stat 校验大小。
    let mut local_file: Option<PathBuf> = None;
    let mut local_size: Option<u64> = None;
    if let Ok(Some((file, size))) = book::local_cached_book_file(&app, &path) {
        local_size = Some(size);
        local_file = Some(file);
    }
    if let Some(size) = local_size {
        if manifest_size > 0 && size != manifest_size {
            return Ok(Value::Null);
        }
        if !manifest_hash.is_empty() {
            if let Some(file) = local_file.as_ref() {
                match sha256_file(file) {
                    Ok(actual) if actual.eq_ignore_ascii_case(&manifest_hash) => {}
                    _ => return Ok(Value::Null),
                }
            }
        }
    } else if let Ok(Some(entry)) = baidu::stat_rel_entry(&app, &path).await {
        let remote_size = entry.get("size").and_then(Value::as_u64).unwrap_or(0);
        if manifest_size > 0 && remote_size > 0 && remote_size != manifest_size {
            return Ok(Value::Null);
        }
    }
    Ok(manifest)
}

/// 按需下载并校验某一章的云端音频到本机缓存，返回本地路径与 `jtspeech` 协议名。
#[tauri::command]
pub async fn book_audio_chapter(
    app: AppHandle,
    filename: String,
    audio: String,
    sha256: Option<String>,
) -> Result<Value, String> {
    let filename = book_filename(&filename)?;
    let audio_rel = validate_audio_rel(&audio)?;
    let expected_hash = sha256
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let ext = audio_extension(&audio_rel);
    let cache_name = format!(
        "{}-{}.{}",
        short_sha1(&filename, 20),
        short_sha1(&format!("{audio_rel}:{expected_hash}"), 12),
        ext
    );
    let dir = audio_cache_dir(&app)?;
    let target = dir.join(&cache_name);
    if target.is_file() {
        let valid = match fs::metadata(&target) {
            Ok(meta) if meta.len() > 0 => {
                if expected_hash.is_empty() {
                    true
                } else {
                    sha256_file(&target)
                        .map(|actual| actual.eq_ignore_ascii_case(&expected_hash))
                        .unwrap_or(false)
                }
            }
            _ => false,
        };
        if valid {
            let size = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
            return Ok(serde_json::json!({
                "cacheName": cache_name,
                "localPath": target.to_string_lossy(),
                "size": size,
            }));
        }
        let _ = fs::remove_file(&target);
    }

    let cfg = baidu::ensure_config(&app, false)?;
    let remote_rel = format!("{AUDIO_DIR}/{filename}/{audio_rel}");
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp = dir.join(format!(".{cache_name}.tmp-{nanos}"));
    let result = baidu::download_remote_to_file_advanced(
        &app,
        &cfg,
        &remote_rel,
        &temp,
        false,
        |_, _| true,
    )
    .await;
    match result {
        Ok(Some(_)) => {
            if !expected_hash.is_empty() {
                let actual = sha256_file(&temp)?;
                if !actual.eq_ignore_ascii_case(&expected_hash) {
                    let _ = fs::remove_file(&temp);
                    return Err("云端朗读音频校验失败，请重新生成".into());
                }
            }
            if target.exists() {
                let _ = fs::remove_file(&target);
            }
            fs::rename(&temp, &target).map_err(|e| {
                let _ = fs::remove_file(&temp);
                format!("保存云端朗读音频缓存失败：{e}")
            })?;
            let size = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
            Ok(serde_json::json!({
                "cacheName": cache_name,
                "localPath": target.to_string_lossy(),
                "size": size,
            }))
        }
        Ok(None) => {
            let _ = fs::remove_file(&temp);
            Err("云端朗读音频不存在，请重新生成".into())
        }
        Err(err) => {
            let _ = fs::remove_file(&temp);
            Err(err)
        }
    }
}

fn parse_byte_range(header: Option<&str>, size: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(text) = header.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let lower = text.to_ascii_lowercase();
    let Some(spec) = lower.strip_prefix("bytes=") else {
        return Err(());
    };
    let spec = spec.trim();
    if spec.is_empty() || spec.contains(',') || size == 0 {
        return Err(());
    }
    let Some((start_part, end_part)) = spec.split_once('-') else {
        return Err(());
    };
    let start_part = start_part.trim();
    let end_part = end_part.trim();
    if start_part.is_empty() {
        let suffix: u64 = end_part.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        return Ok(Some((size.saturating_sub(suffix), size - 1)));
    }
    let start: u64 = start_part.parse().map_err(|_| ())?;
    if start >= size {
        return Err(());
    }
    let end = if end_part.is_empty() {
        size - 1
    } else {
        let value: u64 = end_part.parse().map_err(|_| ())?;
        value.min(size - 1)
    };
    if end < start {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn protocol_response(
    status: u16,
    mime: &'static str,
    extra: Vec<(&'static str, String)>,
    body: Vec<u8>,
) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Accept-Ranges", "bytes")
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "private, max-age=31536000, immutable");
    for (key, value) in extra {
        builder = builder.header(key, value);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn not_found_response() -> Response<Vec<u8>> {
    protocol_response(
        404,
        "text/plain; charset=utf-8",
        Vec::new(),
        b"Not Found".to_vec(),
    )
}

fn speech_mime(name: &str) -> &'static str {
    match audio_extension(name).as_str() {
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "m4a" | "aac" => "audio/mp4",
        "ogg" | "opus" => "audio/ogg",
        _ => "application/octet-stream",
    }
}

/// 供前端 Audio 播放本机缓存的云端朗读音频，支持 HTTP Range。
pub async fn handle_speech_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let raw_name = request.uri().path().trim_start_matches('/');
    if raw_name.is_empty()
        || raw_name.len() > 160
        || raw_name.starts_with('.')
        || raw_name.contains("..")
        || !raw_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        || !raw_name.contains('.')
    {
        return not_found_response();
    }
    let Ok(dir) = audio_cache_dir(&app) else {
        return not_found_response();
    };
    let path = dir.join(raw_name);
    let Ok(meta) = fs::metadata(&path) else {
        return not_found_response();
    };
    if !meta.is_file() || meta.len() == 0 {
        return not_found_response();
    }
    let total = meta.len();
    let mime = speech_mime(raw_name);
    let range_header = request
        .headers()
        .get("range")
        .and_then(|value| value.to_str().ok());
    match parse_byte_range(range_header, total) {
        Ok(None) => match fs::read(&path) {
            Ok(bytes) => protocol_response(
                200,
                mime,
                vec![("Content-Length", total.to_string())],
                bytes,
            ),
            Err(_) => not_found_response(),
        },
        Ok(Some((start, end))) => {
            let length = end - start + 1;
            let Ok(len) = usize::try_from(length) else {
                return not_found_response();
            };
            let Ok(mut file) = fs::File::open(&path) else {
                return not_found_response();
            };
            if file.seek(SeekFrom::Start(start)).is_err() {
                return not_found_response();
            }
            let mut buffer = vec![0u8; len];
            if file.read_exact(&mut buffer).is_err() {
                return not_found_response();
            }
            protocol_response(
                206,
                mime,
                vec![
                    ("Content-Length", length.to_string()),
                    ("Content-Range", format!("bytes {start}-{end}/{total}")),
                ],
                buffer,
            )
        }
        Err(()) => protocol_response(
            416,
            "text/plain; charset=utf-8",
            vec![("Content-Range", format!("bytes */{total}"))],
            Vec::new(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_ranges_work() {
        assert_eq!(parse_byte_range(None, 100), Ok(None));
        assert_eq!(parse_byte_range(Some("bytes=0-9"), 100), Ok(Some((0, 9))));
        assert_eq!(parse_byte_range(Some("bytes=90-"), 100), Ok(Some((90, 99))));
        assert_eq!(
            parse_byte_range(Some("bytes=-10"), 100),
            Ok(Some((90, 99)))
        );
        assert!(parse_byte_range(Some("bytes=100-"), 100).is_err());
    }

    #[test]
    fn audio_relative_paths_are_validated() {
        assert!(validate_audio_rel("chapters/0001.wav").is_ok());
        assert!(validate_audio_rel("../secret.wav").is_err());
        assert!(validate_audio_rel("/abs.wav").is_err());
        assert!(validate_audio_rel("chapters/0001.exe").is_err());
    }
}
