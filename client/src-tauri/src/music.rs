use crate::task_service::BackgroundTask;
use crate::{ai, baidu, music_online, store};
use encoding_rs::{BIG5, GB18030};
use lofty::config::WriteOptions;
use lofty::file::{AudioFile, FileType, TaggedFile, TaggedFileExt};
use lofty::prelude::Accessor;
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag, TagType};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::http::{Request, Response};
use tauri::{AppHandle, Emitter};

const MUSIC_DIR: &str = "音乐";
const KEY_PREFIX: &str = "baidu:音乐/";
const INDEX_VERSION: u32 = 2;
const MAX_MUSIC_DIRS: usize = 500;
const MAX_MUSIC_DEPTH: usize = 8;
const AUDIO_EXTS: [&str; 11] = [
    "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "wma", "ape", "aif", "aiff",
];
const TAG_EDITABLE_EXTS: [&str; 10] = [
    "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "ape", "aif", "aiff",
];
const STREAM_CHUNK_SIZE: u64 = 1024 * 1024;
const STREAM_SESSION_TTL_MS: i64 = 6 * 60 * 60 * 1000;
const CACHE_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

static AUTO_CACHE_RUNNING: AtomicBool = AtomicBool::new(false);
static AUTO_CACHE_STOP: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone)]
struct StreamSession {
    id: String,
    path: String,
    format: String,
    dlink: String,
    size: u64,
    last_used_ms: i64,
}

fn stream_sessions() -> &'static Mutex<HashMap<String, StreamSession>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, StreamSession>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cleanup_stream_sessions(now_ms: i64) {
    if let Ok(mut sessions) = stream_sessions().lock() {
        sessions.retain(|_, session| now_ms - session.last_used_ms <= STREAM_SESSION_TTL_MS);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AudioCacheMeta {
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
struct LrcCacheMeta {
    #[serde(default)]
    version: String,
    #[serde(default)]
    cached_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileEntry {
    size: u64,
    mtime_ms: i64,
    mtime_secs: i64,
    update_time: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct AudioQualityInfo {
    #[serde(default)]
    codec: String,
    #[serde(default)]
    bitrate: Option<u32>,
    #[serde(default)]
    sample_rate: Option<u32>,
    #[serde(default)]
    bit_depth: Option<u8>,
    #[serde(default)]
    channels: Option<u8>,
    #[serde(default)]
    lossless: bool,
    #[serde(default)]
    tier: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MetaFields {
    #[serde(default)]
    version: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    artist: Option<String>,
    #[serde(default)]
    album: Option<String>,
    #[serde(default)]
    duration: Option<i64>,
    #[serde(default)]
    has_tags: bool,
    #[serde(default)]
    audio_quality: Option<AudioQualityInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MusicIndex {
    #[serde(default = "default_index_version")]
    version: u32,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    metas: HashMap<String, MetaFields>,
    #[serde(default)]
    tracks: Vec<Value>,
}

fn default_index_version() -> u32 {
    INDEX_VERSION
}

impl Default for MusicIndex {
    fn default() -> Self {
        Self {
            version: INDEX_VERSION,
            updated_at: 0,
            metas: HashMap::new(),
            tracks: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
struct Draft {
    rel_dir: String,
    name: String,
    ext: String,
    title: String,
    artist: Option<String>,
    size: u64,
    mtime_ms: i64,
    mtime_secs: i64,
    update_time: Option<String>,
    lrc_name: Option<String>,
    lrc_size: Option<u64>,
    lrc_mtime_secs: i64,
}

impl Draft {
    fn rel_in_music(&self, filename: &str) -> String {
        if self.rel_dir.is_empty() {
            filename.to_string()
        } else {
            format!("{}/{}", self.rel_dir, filename)
        }
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn short_sha1(input: &str, len: usize) -> String {
    let mut hasher = Sha1::new();
    hasher.update(input.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest[..len.min(digest.len())].to_string()
}

pub(crate) fn music_id_for_key(key: &str) -> String {
    format!("m{}", short_sha1(key, 20))
}

/// 曲库对象键：`baidu:音乐/<相对 音乐 目录的路径>`。
fn music_key_for_rel_in_music(rel_in_music: &str) -> String {
    let rel = rel_in_music.trim().trim_start_matches('/');
    format!("{KEY_PREFIX}{rel}")
}

/// 曲库对象键：入参可带 `音乐/` 前缀，统一去掉后拼到 `KEY_PREFIX`。
fn music_key_for_rel(rel: &str) -> String {
    let rel = rel.trim().trim_start_matches('/');
    let rel_in_music = rel
        .strip_prefix(MUSIC_DIR)
        .and_then(|rest| rest.strip_prefix('/'))
        .unwrap_or(rel);
    music_key_for_rel_in_music(rel_in_music)
}

fn is_music_rel(rel: &str) -> bool {
    rel.trim()
        .trim_start_matches('/')
        .starts_with(&format!("{MUSIC_DIR}/"))
}

fn version_for(prefix: &str, key: &str, size: u64, mtime_secs: i64) -> String {
    format!(
        "{prefix}-{}",
        short_sha1(&format!("{key}:{size}:{}", mtime_secs.max(0)), 16)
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
        return Err("音乐 ID 无效".into());
    }
    Ok(value.to_string())
}

fn extension_of(value: &str) -> String {
    let text = value.trim();
    if let Some((_, ext)) = text.rsplit_once('.') {
        ext.trim().to_ascii_lowercase()
    } else {
        String::new()
    }
}

fn is_audio_ext(ext: &str) -> bool {
    AUDIO_EXTS.contains(&ext)
}

fn stem_of(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem.to_string(),
        _ => name.to_string(),
    }
}

fn sidecar_rel(name: &str, suffix: &str) -> String {
    let trimmed = name.trim().replace('\\', "/");
    let trimmed = trimmed.trim_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    let (parent, base) = match trimmed.rsplit_once('/') {
        Some((parent, base)) => (parent, base),
        None => ("", trimmed),
    };
    let file = format!("{}{}", stem_of(base), suffix);
    let rel = if parent.is_empty() {
        file
    } else {
        format!("{parent}/{file}")
    };
    if rel.starts_with(&format!("{MUSIC_DIR}/")) {
        rel
    } else {
        format!("{MUSIC_DIR}/{rel}")
    }
}

pub(crate) fn title_artist_from_filename(filename: &str) -> (String, Option<String>) {
    let base = stem_of(filename.trim()).trim().to_string();
    if base.is_empty() {
        return ("未命名音乐".into(), None);
    }
    // 统一约定：`歌名 - 歌手`；无 ` - ` 时整个文件名作为歌名。
    if let Some((title, artist)) = base.split_once(" - ") {
        let title = title.trim();
        let artist = artist.trim();
        if !title.is_empty() {
            return (
                title.to_string(),
                if artist.is_empty() {
                    None
                } else {
                    Some(artist.to_string())
                },
            );
        }
    }
    (base, None)
}

fn strip_audio_extension(value: &str) -> &str {
    if let Some((stem, ext)) = value.rsplit_once('.') {
        if !stem.trim().is_empty() && is_audio_ext(ext) {
            return stem;
        }
    }
    value
}

fn metadata_separator(ch: char) -> bool {
    matches!(
        ch,
        '-' | '－' | '–' | '—' | '_' | ':' | '：' | '·' | '|' | '/' | '／'
    )
}

/// 去掉文件名/标签中常见的曲目序号前缀，如 `054.`、`07 - `、`03、`。
fn strip_leading_track_number(value: &str) -> &str {
    let trimmed = value.trim_start();
    let digits_len = trimmed.chars().take_while(char::is_ascii_digit).count();
    if digits_len == 0 || digits_len > 3 {
        return value;
    }
    let after_digits = &trimmed[digits_len..];
    let Some(first) = after_digits.chars().next() else {
        return value;
    };
    let rest = &after_digits[first.len_utf8()..];
    let remainder = if matches!(first, '.' | '．' | '。' | '、' | '﹒') || metadata_separator(first)
    {
        rest.trim_start()
    } else if digits_len <= 2 && trimmed.starts_with('0') && first.is_whitespace() {
        rest.trim_start()
    } else {
        return value;
    };
    if remainder.is_empty() {
        value
    } else {
        remainder
    }
}

fn artist_name_tokens(artist: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let whole = artist.trim();
    if !whole.is_empty() {
        tokens.push(whole.to_string());
    }
    for piece in whole
        .split(|ch: char| matches!(ch, '/' | '／' | '&' | ',' | '，' | '、' | ';' | '；' | '|'))
    {
        let piece = piece.trim();
        if !piece.is_empty() && !tokens.iter().any(|item| item == piece) {
            tokens.push(piece.to_string());
        }
    }
    tokens.sort_by_key(|item| std::cmp::Reverse(item.chars().count()));
    tokens
}

fn separator_remainder(value: &str) -> Option<&str> {
    let first = value.chars().next()?;
    if !metadata_separator(first) {
        return None;
    }
    let remainder = value[first.len_utf8()..]
        .trim_start_matches(|ch: char| metadata_separator(ch) || ch.is_whitespace());
    if remainder.is_empty() {
        None
    } else {
        Some(remainder)
    }
}

fn strip_artist_prefix<'a>(value: &'a str, token: &str) -> Option<&'a str> {
    let rest = value.strip_prefix(token)?;
    separator_remainder(rest.trim_start())
}

fn strip_artist_suffix<'a>(value: &'a str, token: &str) -> Option<&'a str> {
    let before = value.strip_suffix(token)?.trim_end();
    let last = before.chars().next_back()?;
    if !metadata_separator(last) {
        return None;
    }
    let base = before[..before.len() - last.len_utf8()]
        .trim_end_matches(|ch: char| metadata_separator(ch) || ch.is_whitespace());
    if base.is_empty() {
        None
    } else {
        Some(base)
    }
}

fn strip_artist_parenthetical<'a>(value: &'a str, token: &str) -> Option<&'a str> {
    let trimmed = value.trim_end();
    for (open, close) in [('(', ')'), ('（', '）'), ('[', ']'), ('【', '】')] {
        let suffix = format!("{open}{token}{close}");
        if let Some(base) = trimmed.strip_suffix(&suffix) {
            let base = base.trim_end();
            if !base.is_empty() {
                return Some(base);
            }
        }
    }
    None
}

/// 规范化歌名与歌手：剥离曲目编号、音频扩展名，以及标题中重复出现的歌手名。
fn normalize_song_identity(title: &str, artist: Option<&str>) -> (String, Option<String>) {
    let cleaned_artist = artist.and_then(clean_meta_text_str);
    let original = clean_meta_text_str(title).unwrap_or_else(|| "未命名音乐".to_string());
    let tokens = cleaned_artist
        .as_deref()
        .map(artist_name_tokens)
        .unwrap_or_default();
    let mut current = strip_audio_extension(original.as_str()).trim();
    for _ in 0..4 {
        let stripped = strip_leading_track_number(current);
        if stripped != current {
            current = stripped.trim();
            continue;
        }
        let mut next = None;
        for token in &tokens {
            next = strip_artist_prefix(current, token)
                .or_else(|| strip_artist_suffix(current, token))
                .or_else(|| strip_artist_parenthetical(current, token));
            if next.is_some() {
                break;
            }
        }
        match next {
            Some(value) => current = value.trim(),
            None => break,
        }
    }
    let title = clean_meta_text_str(current)
        .or_else(|| clean_meta_text_str(&original))
        .unwrap_or_else(|| "未命名音乐".to_string());
    (title, cleaned_artist)
}

/// 纠正曲目名称时优先采用音频自身标签，缺失字段再回退到文件名解析结果。
fn corrected_name_fields(
    filename: &str,
    tags: Option<&MetaFields>,
) -> (String, Option<String>, Option<String>, bool) {
    let (file_title, file_artist) = title_artist_from_filename(filename);
    let title = tags
        .and_then(|meta| meta.title.clone())
        .and_then(|value| clean_meta_text_str(&value))
        .unwrap_or(file_title);
    let artist = tags
        .and_then(|meta| meta.artist.clone())
        .and_then(|value| clean_meta_text_str(&value))
        .or(file_artist);
    let album = tags
        .and_then(|meta| meta.album.clone())
        .and_then(|value| clean_meta_text_str(&value));
    let (title, artist) = normalize_song_identity(&title, artist.as_deref());
    let has_tags = tags.map(|meta| meta.has_tags).unwrap_or(false);
    (title, artist, album, has_tags)
}

fn sanitize_filename_part(value: &str) -> String {
    value
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            ch if ch.is_control() => '_',
            ch => ch,
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|ch: char| ch == '.' || ch == ' ')
        .to_string()
}

fn corrected_music_filename(filename: &str, title: &str, artist: Option<&str>) -> String {
    let title = sanitize_filename_part(title);
    let artist = artist
        .map(sanitize_filename_part)
        .filter(|value| !value.is_empty());
    let stem = match (title.is_empty(), artist) {
        (false, Some(artist)) => format!("{title} - {artist}"),
        (false, None) => title,
        (true, Some(artist)) => artist,
        (true, None) => "未命名音乐".to_string(),
    };
    let ext = extension_of(filename);
    if ext.is_empty() {
        stem
    } else {
        format!("{stem}.{ext}")
    }
}

fn validate_music_path(path: &str) -> Result<(String, String), String> {
    let rel = baidu::normalize_rel(path, false)?;
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() < 2 || parts[0] != MUSIC_DIR {
        return Err("仅支持音乐目录下的文件".into());
    }
    if parts[1..].iter().any(|segment| segment.starts_with('.')) {
        return Err("不支持隐藏文件或目录".into());
    }
    let name = parts[parts.len() - 1];
    let ext = extension_of(name);
    if !is_audio_ext(&ext) {
        return Err(format!("仅支持音频文件：{}", AUDIO_EXTS.join("、")));
    }
    Ok((rel, ext))
}

fn validate_lrc_path(path: &str) -> Result<String, String> {
    let rel = baidu::normalize_rel(path, false)?;
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() < 2 || parts[0] != MUSIC_DIR {
        return Err("仅支持音乐目录下的歌词文件".into());
    }
    if parts[1..].iter().any(|segment| segment.starts_with('.')) {
        return Err("不支持隐藏文件或目录".into());
    }
    let name = parts[parts.len() - 1];
    if !name.to_ascii_lowercase().ends_with(".lrc") {
        return Err("仅支持 .lrc 歌词文件".into());
    }
    Ok(rel)
}

fn mime_for_filename(name: &str) -> &'static str {
    match extension_of(name).as_str() {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "opus" => "audio/ogg",
        "wma" => "audio/x-ms-wma",
        "ape" => "audio/x-ape",
        "aif" | "aiff" => "audio/aiff",
        _ => "application/octet-stream",
    }
}

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = store::app_data_dir(app)?.join("music");
    fs::create_dir_all(&dir).map_err(|e| format!("创建音乐缓存目录失败：{e}"))?;
    Ok(dir)
}

fn read_json_file<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<T>(&raw).ok()
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| "缓存路径无效".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建音乐缓存目录失败：{e}"))?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("cache");
    let tmp = parent.join(format!(".{name}.tmp-{}", now_nanos()));
    fs::write(&tmp, bytes).map_err(|e| format!("保存音乐缓存失败：{e}"))?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存音乐缓存失败：{e}")
    })
}

fn find_audio_cache(dir: &Path, id: &str) -> Option<(PathBuf, String, u64)> {
    for ext in AUDIO_EXTS {
        let path = dir.join(format!("{id}.{ext}"));
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_file() && meta.len() > 0 {
                return Some((path, ext.to_string(), meta.len()));
            }
        }
    }
    None
}

fn prune_audio_cache(dir: &Path, keep_ids: &[String]) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<(String, PathBuf, u64, i64)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let ext = extension_of(&name);
        if !is_audio_ext(&ext) {
            continue;
        }
        let Some(id) = name.split('.').next().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        let cached_at = read_json_file::<AudioCacheMeta>(&dir.join(format!("{id}.audio.json")))
            .map(|m| m.cached_at)
            .filter(|value| *value > 0)
            .unwrap_or_else(|| {
                meta.modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0)
            });
        files.push((id.to_string(), entry.path(), meta.len(), cached_at));
    }
    let mut remaining: u64 = files.iter().map(|(_, _, size, _)| *size).sum();
    if remaining <= CACHE_MAX_BYTES {
        return Vec::new();
    }
    files.sort_by_key(|(_, _, _, cached_at)| *cached_at);
    let mut evicted = Vec::new();
    for (id, path, size, _) in files {
        if remaining <= CACHE_MAX_BYTES {
            break;
        }
        if keep_ids.iter().any(|keep| keep == &id) {
            continue;
        }
        if fs::remove_file(&path).is_ok() {
            remaining = remaining.saturating_sub(size);
            evicted.push(id.clone());
        }
        for suffix in ["audio.json", "lrc", "lrc.json"] {
            let sidecar = dir.join(format!("{id}.{suffix}"));
            if sidecar.is_file() {
                let _ = fs::remove_file(sidecar);
            }
        }
    }
    evicted
}

fn cache_snapshot(
    app: &AppHandle,
    id: &str,
    remote_version: Option<&str>,
    remote_format: Option<&str>,
) -> Value {
    let dir = match cache_dir(app) {
        Ok(dir) => dir,
        Err(_) => {
            return json!({
                "cachedSize": 0,
                "cachedVersion": Value::Null,
                "cachedAt": Value::Null,
                "cacheStale": false,
                "cachedFilename": Value::Null,
                "cachedFormat": remote_format,
                "lyricCached": false,
                "lyricCachedVersion": Value::Null,
            })
        }
    };
    let meta: Option<AudioCacheMeta> = read_json_file(&dir.join(format!("{id}.audio.json")));
    let found = find_audio_cache(&dir, id);
    let mut cached_size = 0u64;
    let mut cached_filename: Option<String> = None;
    let mut cached_format = meta
        .as_ref()
        .map(|m| m.format.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| remote_format.map(|s| s.to_string()));
    if let Some((path, ext, size)) = found {
        cached_size = size;
        cached_filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(str::to_string);
        if cached_format.is_none() {
            cached_format = Some(ext);
        }
    }
    let cached_version = meta
        .as_ref()
        .map(|m| m.version.trim().to_string())
        .filter(|v| !v.is_empty());
    let cached_at = meta.as_ref().map(|m| m.cached_at).filter(|v| *v > 0);
    let stale = if cached_size > 0 {
        match (cached_version.as_deref(), remote_version) {
            (Some(v), Some(remote)) if !remote.trim().is_empty() => v != remote.trim(),
            _ => false,
        }
    } else {
        false
    };
    if cached_size == 0 {
        cached_filename = None;
        if remote_format.is_some() {
            cached_format = remote_format.map(str::to_string);
        }
    }
    let lrc_file = dir.join(format!("{id}.lrc"));
    let lyric_cached = fs::metadata(&lrc_file)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    let lrc_meta: Option<LrcCacheMeta> = read_json_file(&dir.join(format!("{id}.lrc.json")));
    let lyric_cached_version = lrc_meta
        .as_ref()
        .map(|m| m.version.trim().to_string())
        .filter(|v| !v.is_empty());
    json!({
        "cachedSize": cached_size,
        "cachedVersion": cached_version,
        "cachedAt": cached_at,
        "cacheStale": stale,
        "cachedFilename": cached_filename,
        "cachedFormat": cached_format,
        "lyricCached": lyric_cached,
        "lyricCachedVersion": lyric_cached_version,
    })
}

fn cache_response(
    app: &AppHandle,
    id: &str,
    version: &str,
    format: &str,
    offline: bool,
    error: Option<&str>,
) -> Value {
    let mut value = cache_snapshot(app, id, Some(version), Some(format));
    if let Some(obj) = value.as_object_mut() {
        obj.insert("offline".into(), json!(offline));
        obj.insert("error".into(), json!(error));
        if offline && obj.get("cachedSize").and_then(Value::as_u64).unwrap_or(0) == 0 {
            obj.insert("cacheStale".into(), json!(false));
        }
    }
    if let Ok(dir) = cache_dir(app) {
        if let Some((path, _, _)) = find_audio_cache(&dir, id) {
            if let Some(tags) = meta_fields_from_audio(&path, version) {
                if let Some(obj) = value.as_object_mut() {
                    if let Some(title) = tags.title {
                        obj.insert("title".into(), json!(title));
                    }
                    if let Some(artist) = tags.artist {
                        obj.insert("artist".into(), json!(artist));
                    }
                    if let Some(album) = tags.album {
                        obj.insert("album".into(), json!(album));
                    }
                    if let Some(duration) = tags.duration {
                        obj.insert("duration".into(), json!(duration));
                    }
                    if let Some(quality) = tags.audio_quality {
                        obj.insert("audioQuality".into(), json!(quality));
                    }
                    obj.insert("hasTags".into(), json!(tags.has_tags));
                }
            }
        }
    }
    value
}

fn clean_meta_text_str(value: &str) -> Option<String> {
    let text = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        None
    } else {
        Some(text.chars().take(256).collect())
    }
}

fn decode_lrc_bytes(bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("歌词文件为空".into());
    }
    if bytes.len() > 2 * 1024 * 1024 {
        return Err("歌词文件过大".into());
    }
    let text = if let Ok(text) = std::str::from_utf8(bytes) {
        Some(text.to_string())
    } else {
        let (gb, _, had_errors) = GB18030.decode(bytes);
        if !had_errors {
            Some(gb.into_owned())
        } else {
            let (big5, _, had_errors) = BIG5.decode(bytes);
            if !had_errors {
                Some(big5.into_owned())
            } else {
                None
            }
        }
    };
    let Some(text) = text else {
        return Err("歌词文件编码不支持，请使用 UTF-8".into());
    };
    let normalized = text
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\u{feff}', "");
    let normalized = normalized.trim().to_string();
    if normalized.is_empty() {
        return Err("歌词文件为空".into());
    }
    if normalized.contains('\0') {
        return Err("歌词文件包含非法字符".into());
    }
    if normalized.chars().count() > 500_000 {
        return Err("歌词内容过长".into());
    }
    Ok(normalized)
}

fn index_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(cache_dir(app)?.join("index.json"))
}

fn load_music_index(app: &AppHandle) -> MusicIndex {
    let Ok(path) = index_path(app) else {
        return MusicIndex::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return MusicIndex::default();
    };
    match serde_json::from_str::<MusicIndex>(&raw) {
        Ok(index) if index.version == INDEX_VERSION => index,
        _ => MusicIndex::default(),
    }
}

fn clean_audio_text(value: Option<std::borrow::Cow<'_, str>>) -> Option<String> {
    value.and_then(|text| clean_meta_text_str(text.as_ref()))
}

fn is_lossless_audio_format(ext: &str) -> bool {
    matches!(
        ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str(),
        "flac" | "wav" | "aiff" | "aif" | "ape" | "wv" | "dsf" | "dff"
    )
}

fn quality_tier(
    lossless: bool,
    bitrate: Option<u32>,
    sample_rate: Option<u32>,
    bit_depth: Option<u8>,
) -> &'static str {
    if lossless {
        if sample_rate.unwrap_or(0) > 48000 || bit_depth.unwrap_or(0) > 16 {
            "hires"
        } else {
            "lossless"
        }
    } else {
        match bitrate.unwrap_or(0) {
            0 => "unknown",
            value if value >= 192 => "high",
            value if value >= 96 => "standard",
            _ => "low",
        }
    }
}

fn quality_from_tagged(tagged: &TaggedFile, ext: &str) -> AudioQualityInfo {
    let props = tagged.properties();
    let file_type = tagged.file_type();
    let ext_lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let codec = match file_type {
        FileType::Aac => "AAC".to_string(),
        FileType::Aiff => "AIFF".to_string(),
        FileType::Ape => "APE".to_string(),
        FileType::Dff => "DFF".to_string(),
        FileType::Dsf => "DSF".to_string(),
        FileType::Flac => "FLAC".to_string(),
        FileType::Mpeg => "MP3".to_string(),
        FileType::Mp4 => {
            if ext_lower == "alac" {
                "ALAC".to_string()
            } else {
                "M4A".to_string()
            }
        }
        FileType::Mpc => "MPC".to_string(),
        FileType::Opus => "OPUS".to_string(),
        FileType::Vorbis => "OGG".to_string(),
        FileType::Speex => "SPEEX".to_string(),
        FileType::Wav => "WAV".to_string(),
        FileType::WavPack => "WV".to_string(),
        _ => {
            if ext_lower.is_empty() {
                "AUDIO".to_string()
            } else {
                ext_lower.to_ascii_uppercase()
            }
        }
    };
    let bitrate = props
        .audio_bitrate()
        .filter(|value| *value > 0)
        .or_else(|| props.overall_bitrate().filter(|value| *value > 0));
    let sample_rate = props.sample_rate().filter(|value| *value > 0);
    let bit_depth = props.bit_depth().filter(|value| *value > 0);
    let channels = props.channels().filter(|value| *value > 0);
    let lossless = is_lossless_audio_format(&ext_lower)
        || matches!(
            file_type,
            FileType::Flac
                | FileType::Wav
                | FileType::Aiff
                | FileType::Ape
                | FileType::WavPack
                | FileType::Dff
                | FileType::Dsf
        );
    let tier = quality_tier(lossless, bitrate, sample_rate, bit_depth).to_string();
    AudioQualityInfo {
        codec,
        bitrate,
        sample_rate,
        bit_depth,
        channels,
        lossless,
        tier,
    }
}

fn meta_fields_from_audio(path: &Path, version: &str) -> Option<MetaFields> {
    let probe = Probe::open(path).ok()?.guess_file_type().ok()?;
    let tagged = probe.read().ok()?;
    let duration = {
        let secs = tagged.properties().duration().as_secs() as i64;
        if secs > 0 {
            Some(secs)
        } else {
            None
        }
    };
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());
    let title = clean_audio_text(tag.and_then(|t| t.title()));
    let artist = clean_audio_text(tag.and_then(|t| t.artist()));
    let album = clean_audio_text(tag.and_then(|t| t.album()));
    let has_tags = title.is_some() || artist.is_some() || album.is_some();
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let audio_quality = Some(quality_from_tagged(&tagged, ext));
    Some(MetaFields {
        version: version.to_string(),
        title,
        artist,
        album,
        duration,
        has_tags,
        audio_quality,
    })
}

fn write_audio_tags(
    path: &Path,
    title: &str,
    artist: Option<&str>,
    album: Option<&str>,
    lyrics: Option<&str>,
) -> Result<(), String> {
    let probe = Probe::open(path)
        .map_err(|e| format!("读取音频文件失败：{e}"))?
        .guess_file_type()
        .map_err(|e| format!("识别音频格式失败：{e}"))?;
    let mut tagged = probe
        .read()
        .map_err(|e| format!("解析音频元数据失败：{e}"))?;
    let tag_type = tagged.file_type().primary_tag_type();
    if tagged.primary_tag().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "当前音频格式暂不支持写入标签".to_string())?;
    tag.set_title(title.to_string());
    // None 表示保持原值；Some("") 表示清除该标签。
    match artist {
        Some(value) if !value.trim().is_empty() => tag.set_artist(value.trim().to_string()),
        Some(_) => tag.remove_artist(),
        None => {}
    }
    match album {
        Some(value) if !value.trim().is_empty() => tag.set_album(value.trim().to_string()),
        Some(_) => tag.remove_album(),
        None => {}
    }
    let lyrics_key = if tag_type == TagType::Id3v2 {
        ItemKey::UnsyncLyrics
    } else {
        ItemKey::Lyrics
    };
    match lyrics {
        Some(value) if !value.trim().is_empty() => {
            tag.insert_text(lyrics_key, value.to_string());
        }
        Some(_) => tag.remove_key(lyrics_key),
        None => {}
    }
    tagged
        .save_to_path(path, WriteOptions::default())
        .map_err(|e| format!("写入音频标签失败：{e}"))
}

fn tag_editable_ext(ext: &str) -> bool {
    TAG_EDITABLE_EXTS.contains(&ext)
}

fn tag_unsupported_message(ext: &str) -> String {
    format!(
        "当前音频格式（{}）暂不支持编辑标签，请使用 MP3、FLAC、WAV、M4A、AAC、OGG、OPUS、AIFF 或 APE",
        ext.to_uppercase()
    )
}

fn read_audio_tag_fields(path: &Path) -> Result<Value, String> {
    let probe = Probe::open(path)
        .map_err(|e| format!("读取音频文件失败：{e}"))?
        .guess_file_type()
        .map_err(|e| format!("识别音频格式失败：{e}"))?;
    let tagged = probe.read().map_err(|e| format!("解析音频标签失败：{e}"))?;
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());
    let duration = {
        let secs = tagged.properties().duration().as_secs() as i64;
        if secs > 0 {
            Some(secs)
        } else {
            None
        }
    };
    Ok(json!({
        "title": clean_audio_text(tag.and_then(|t| t.title())).unwrap_or_default(),
        "artist": clean_audio_text(tag.and_then(|t| t.artist())).unwrap_or_default(),
        "album": clean_audio_text(tag.and_then(|t| t.album())).unwrap_or_default(),
        "duration": duration,
    }))
}

async fn ensure_audio_cache_file(
    app: &AppHandle,
    cfg: &store::AppConfig,
    id: &str,
    rel: &str,
    version: &str,
    ext: &str,
) -> Result<PathBuf, String> {
    let dir = cache_dir(app)?;
    let target = dir.join(format!("{id}.{ext}"));
    if cached_current(app, id, ext, version) {
        return Ok(target);
    }
    let temp = dir.join(format!(".{id}.{ext}.tmp-{}", now_nanos()));
    let app_for_progress = app.clone();
    let id_for_progress = id.to_string();
    let mut last_emit = Instant::now() - std::time::Duration::from_secs(1);
    let mut last_total: Option<u64> = None;
    let result = baidu::download_remote_to_file(app, cfg, rel, &temp, |received, total| {
        if total.is_some() {
            last_total = total;
        }
        let now = Instant::now();
        if now.duration_since(last_emit).as_millis() >= 120 {
            last_emit = now;
            let known_total = total.or(last_total);
            let percent = known_total
                .filter(|t| *t > 0)
                .map(|t| ((received as f64 / t as f64) * 100.0).round().min(100.0) as u32);
            let _ = app_for_progress.emit(
                "music-cache-progress",
                json!({
                    "id": id_for_progress.as_str(),
                    "received": received,
                    "total": known_total,
                    "percent": percent,
                }),
            );
        }
    })
    .await;
    match result {
        Ok(Some(size)) => {
            if target.exists() {
                let _ = fs::remove_file(&target);
            }
            if let Err(err) = fs::rename(&temp, &target) {
                let _ = fs::remove_file(&temp);
                return Err(format!("保存音乐缓存失败：{err}"));
            }
            for other in AUDIO_EXTS {
                if other != ext {
                    let path = dir.join(format!("{id}.{other}"));
                    if path.is_file() {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
            let meta = AudioCacheMeta {
                version: version.to_string(),
                size,
                format: ext.to_string(),
                path: rel.to_string(),
                cached_at: now_millis(),
            };
            let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
            write_atomic(&dir.join(format!("{id}.audio.json")), &raw)?;
            prune_audio_cache(&dir, &[id.to_string()]);
            Ok(target)
        }
        Ok(None) => {
            let _ = fs::remove_file(&temp);
            Err(format!("百度网盘音乐不存在：{rel}"))
        }
        Err(err) => {
            let _ = fs::remove_file(&temp);
            Err(err)
        }
    }
}

fn write_audio_cache_after_edit(
    app: &AppHandle,
    id: &str,
    rel: &str,
    ext: &str,
    bytes: &[u8],
    version: &str,
) -> Result<Value, String> {
    let dir = cache_dir(app)?;
    let target = dir.join(format!("{id}.{ext}"));
    write_atomic(&target, bytes)?;
    for other in AUDIO_EXTS {
        if other != ext {
            let path = dir.join(format!("{id}.{other}"));
            if path.is_file() {
                let _ = fs::remove_file(&path);
            }
        }
    }
    let meta = AudioCacheMeta {
        version: version.to_string(),
        size: bytes.len() as u64,
        format: ext.to_string(),
        path: rel.to_string(),
        cached_at: now_millis(),
    };
    let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    write_atomic(&dir.join(format!("{id}.audio.json")), &raw)?;
    prune_audio_cache(&dir, &[id.to_string()]);
    Ok(cache_response(app, id, version, ext, false, None))
}

fn record_music_meta(app: &AppHandle, rel: &str, fields: MetaFields) {
    let mut music_index = load_music_index(app);
    music_index.metas.insert(rel.to_string(), fields);
    music_index.updated_at = now_millis();
    if let (Ok(raw), Ok(path)) = (serde_json::to_vec(&music_index), index_path(app)) {
        let _ = write_atomic(&path, &raw);
    }
}

fn sidecar_version(prefix: &str, rel_in_music: &str, size: Option<u64>, mtime_secs: i64) -> String {
    version_for(
        prefix,
        &music_key_for_rel_in_music(rel_in_music),
        size.unwrap_or(0),
        mtime_secs,
    )
}

/// 递归扫描 `音乐/` 目录（含子文件夹），按目录返回其中的普通文件。
async fn scan_music_folders(
    app: &AppHandle,
) -> Result<Vec<(String, HashMap<String, FileEntry>)>, String> {
    let mut folders: Vec<(String, HashMap<String, FileEntry>)> = Vec::new();
    let mut pending: Vec<(String, usize)> = vec![(MUSIC_DIR.to_string(), 0)];
    let mut visited = 0usize;
    while let Some((dir_rel, depth)) = pending.pop() {
        visited += 1;
        if visited > MAX_MUSIC_DIRS {
            return Err(format!(
                "音乐子文件夹数量过多（最多支持 {MAX_MUSIC_DIRS} 个目录）"
            ));
        }
        let listed = match baidu::baidu_list_dir(app.clone(), dir_rel.clone()).await {
            Ok(value) => value,
            Err(err) if err.contains("目录不存在") => {
                if depth == 0 {
                    return Ok(Vec::new());
                }
                continue;
            }
            Err(err) => return Err(err),
        };
        let Some(entries) = listed.as_array() else {
            continue;
        };
        let mut files: HashMap<String, FileEntry> = HashMap::new();
        let mut subdirs: Vec<String> = Vec::new();
        for entry in entries {
            let is_dir = entry.get("isDir").and_then(Value::as_bool).unwrap_or(false);
            let name = entry
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty()
                || name == "."
                || name == ".."
                || name.starts_with('.')
                || name.contains('/')
                || name.contains('\\')
            {
                continue;
            }
            if is_dir {
                if depth < MAX_MUSIC_DEPTH {
                    subdirs.push(format!("{dir_rel}/{name}"));
                }
                continue;
            }
            let size = entry.get("size").and_then(Value::as_u64).unwrap_or(0);
            let mtime_ms = entry.get("mtime").and_then(Value::as_i64).unwrap_or(0);
            let mtime_secs = if mtime_ms > 0 { mtime_ms / 1000 } else { 0 };
            let update_time = entry
                .get("updateTime")
                .and_then(Value::as_str)
                .map(str::to_string);
            files.insert(
                name,
                FileEntry {
                    size,
                    mtime_ms,
                    mtime_secs,
                    update_time,
                },
            );
        }
        if !files.is_empty() {
            folders.push((dir_rel.clone(), files));
        }
        for sub in subdirs.into_iter().rev() {
            pending.push((sub, depth + 1));
        }
    }
    Ok(folders)
}

async fn music_list_core(app: AppHandle) -> Result<Value, String> {
    baidu::ensure_config(&app, false)?;
    let scanned = scan_music_folders(&app).await?;
    let index = load_music_index(&app);

    let mut drafts: Vec<Draft> = Vec::new();
    for (dir_rel, files) in scanned {
        let rel_dir = dir_rel
            .strip_prefix(MUSIC_DIR)
            .unwrap_or("")
            .trim_start_matches('/')
            .to_string();
        let mut lrc_by_stem: HashMap<String, String> = HashMap::new();
        for name in files.keys() {
            if name.to_lowercase().ends_with(".lrc") {
                lrc_by_stem.insert(stem_of(name).to_lowercase(), name.clone());
            }
        }
        for (name, entry) in &files {
            let ext = extension_of(name);
            if !is_audio_ext(&ext) {
                continue;
            }
            let (title, artist) = title_artist_from_filename(name);
            let stem_key = stem_of(name).to_lowercase();
            let lrc_name = lrc_by_stem.get(&stem_key).cloned();
            let lrc_entry = lrc_name.as_ref().and_then(|n| files.get(n));
            drafts.push(Draft {
                rel_dir: rel_dir.clone(),
                name: name.clone(),
                ext,
                title,
                artist,
                size: entry.size,
                mtime_ms: entry.mtime_ms,
                mtime_secs: entry.mtime_secs,
                update_time: entry.update_time.clone(),
                lrc_name,
                lrc_size: lrc_entry.map(|e| e.size),
                lrc_mtime_secs: lrc_entry.map(|e| e.mtime_secs).unwrap_or(0),
            });
        }
    }

    struct Row {
        mtime_ms: i64,
        path_lower: String,
        base: Value,
        snapshot: Value,
    }
    let mut next_metas: HashMap<String, MetaFields> = HashMap::new();
    let mut rows: Vec<Row> = Vec::new();
    let cache_root = cache_dir(&app).ok();
    for draft in drafts.into_iter() {
        let rel_audio = draft.rel_in_music(&draft.name);
        let key = music_key_for_rel_in_music(&rel_audio);
        let id = music_id_for_key(&key);
        let version = version_for("m", &key, draft.size, draft.mtime_secs);
        let folder = draft.rel_dir.clone();
        let remote_path = format!("{MUSIC_DIR}/{rel_audio}");
        let meta_fields = index
            .metas
            .get(&remote_path)
            .filter(|meta| meta.version == version)
            .cloned()
            .or_else(|| {
                if !cached_current(&app, &id, &draft.ext, &version) {
                    return None;
                }
                let path = cache_root.as_ref()?.join(format!("{id}.{}", draft.ext));
                meta_fields_from_audio(&path, &version)
            });
        let mut title = draft.title.clone();
        let mut artist = draft.artist.clone();
        let mut album: Option<String> = None;
        let mut duration: Option<i64> = None;
        let mut has_tags = false;
        let mut audio_quality: Option<AudioQualityInfo> = None;
        if let Some(meta) = meta_fields.as_ref() {
            if let Some(value) = meta.title.clone() {
                title = value;
            }
            if let Some(value) = meta.artist.clone() {
                artist = Some(value);
            }
            album = meta.album.clone();
            duration = meta.duration;
            has_tags = meta.has_tags;
            audio_quality = meta.audio_quality.clone();
            next_metas.insert(remote_path.clone(), meta.clone());
        }
        let lrc_rel_in_music = draft.lrc_name.as_ref().map(|n| draft.rel_in_music(n));
        let lrc_path = lrc_rel_in_music
            .as_ref()
            .map(|rel| format!("{MUSIC_DIR}/{rel}"));
        let lrc_version = lrc_rel_in_music
            .as_ref()
            .map(|rel| sidecar_version("lrc", rel, draft.lrc_size, draft.lrc_mtime_secs));
        let snapshot = cache_snapshot(&app, &id, Some(&version), Some(&draft.ext));
        let base = json!({
            "id": id,
            "title": if title.trim().is_empty() { "未命名音乐" } else { title.trim() },
            "artist": artist,
            "album": album,
            "duration": duration,
            "format": draft.ext,
            "r2Key": key,
            "version": version,
            "filename": draft.name,
            "folder": folder,
            "size": draft.size,
            "updateTime": draft.update_time,
            "mtime": if draft.mtime_ms > 0 { json!(draft.mtime_ms) } else { Value::Null },
            "path": remote_path.clone(),
            "remotePath": remote_path,
            "hasLrc": draft.lrc_name.is_some(),
            "lrcFilename": draft.lrc_name,
            "lrcSize": draft.lrc_size,
            "lrcVersion": lrc_version,
            "lrcPath": lrc_path,
            "hasTags": has_tags,
            "audioQuality": audio_quality,
        });
        rows.push(Row {
            mtime_ms: draft.mtime_ms,
            path_lower: rel_audio.to_lowercase(),
            base,
            snapshot,
        });
    }
    rows.sort_by(|a, b| {
        b.mtime_ms
            .cmp(&a.mtime_ms)
            .then_with(|| b.path_lower.cmp(&a.path_lower))
    });

    let mut tracks: Vec<Value> = Vec::with_capacity(rows.len());
    let mut output: Vec<Value> = Vec::with_capacity(rows.len());
    for row in rows {
        tracks.push(row.base.clone());
        let mut item = row.base;
        if let (Some(obj), Some(extra)) = (item.as_object_mut(), row.snapshot.as_object()) {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        output.push(item);
    }
    let payload = MusicIndex {
        version: INDEX_VERSION,
        updated_at: now_millis(),
        metas: next_metas,
        tracks,
    };
    if let (Ok(raw), Ok(path)) = (serde_json::to_vec(&payload), index_path(&app)) {
        let _ = write_atomic(&path, &raw);
    }
    Ok(Value::Array(output))
}

#[tauri::command]
pub async fn music_list(app: AppHandle) -> Result<Value, String> {
    let task = BackgroundTask::start(
        "music-scan",
        "扫描音乐曲库",
        "正在读取网盘音乐目录…",
        None,
    )
    .await;
    let result = music_list_core(app).await;
    match result {
        Ok(value) => {
            let count = value.as_array().map(|items| items.len()).unwrap_or(0);
            task.finish(true, &format!("曲库扫描完成：共 {} 首", count))
                .await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

fn validate_track_request(
    id: &str,
    path: &str,
    version: &str,
    format: Option<&str>,
) -> Result<(String, String), String> {
    let id = safe_id(id)?;
    let (rel, ext) = validate_music_path(path)?;
    if let Some(fmt) = format.map(str::trim).filter(|s| !s.is_empty()) {
        if fmt.to_ascii_lowercase() != ext {
            return Err("音乐格式与文件扩展名不一致".into());
        }
    }
    let key = music_key_for_rel(&rel);
    if music_id_for_key(&key) != id {
        return Err("音乐 ID 不匹配".into());
    }
    if version.trim().is_empty() {
        return Err("音乐版本无效".into());
    }
    Ok((id, ext))
}

fn cached_current(app: &AppHandle, id: &str, ext: &str, version: &str) -> bool {
    let Ok(dir) = cache_dir(app) else {
        return false;
    };
    let file = dir.join(format!("{id}.{ext}"));
    let file_ok = fs::metadata(&file)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    if !file_ok {
        return false;
    }
    let meta: Option<AudioCacheMeta> = read_json_file(&dir.join(format!("{id}.audio.json")));
    meta.map(|m| m.version.trim() == version.trim() && m.format.trim() == ext)
        .unwrap_or(false)
}

async fn music_cache_file_core(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
    keep_ids: Option<Vec<String>>,
    task: Option<&BackgroundTask>,
) -> Result<Value, String> {
    let (id, ext) = validate_track_request(&id, &path, &version, format.as_deref())?;
    let rel = validate_music_path(&path)?.0;
    let version = version.trim().to_string();
    if cached_current(&app, &id, &ext, &version) {
        return Ok(cache_response(&app, &id, &version, &ext, false, None));
    }
    let cfg = match baidu::ensure_config(&app, false) {
        Ok(cfg) => cfg,
        Err(err) => {
            let snapshot = cache_response(&app, &id, &version, &ext, true, Some(&err));
            if snapshot
                .get("cachedSize")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            {
                return Ok(snapshot);
            }
            return Err(err);
        }
    };
    let dir = cache_dir(&app)?;
    let temp = dir.join(format!(".{id}.{ext}.tmp-{}", now_nanos()));
    let app_for_progress = app.clone();
    let id_for_progress = id.clone();
    let mut last_emit = Instant::now() - std::time::Duration::from_secs(1);
    let mut last_total: Option<u64> = None;
    let result = baidu::download_remote_to_file_advanced(
        &app,
        &cfg,
        &rel,
        &temp,
        false,
        |received, total| {
            if total.is_some() {
                last_total = total;
            }
            let now = Instant::now();
            if now.duration_since(last_emit).as_millis() >= 120 {
                last_emit = now;
                let known_total = total.or(last_total);
                let percent = known_total
                    .filter(|t| *t > 0)
                    .map(|t| ((received as f64 / t as f64) * 100.0).round().min(100.0) as u32);
                let _ = app_for_progress.emit(
                    "music-cache-progress",
                    json!({
                        "id": id_for_progress.as_str(),
                        "received": received,
                        "total": known_total,
                        "percent": percent,
                    }),
                );
                if let Some(task) = task {
                    let message = match known_total {
                        Some(value) if value > 0 => format!("已缓存 {} / {}", received, value),
                        _ => format!("已缓存 {}", received),
                    };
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
            let target = dir.join(format!("{id}.{ext}"));
            if target.exists() {
                let _ = fs::remove_file(&target);
            }
            if let Err(err) = fs::rename(&temp, &target) {
                let _ = fs::remove_file(&temp);
                return Err(format!("保存音乐缓存失败：{err}"));
            }
            for other in AUDIO_EXTS {
                if other != ext {
                    let path = dir.join(format!("{id}.{other}"));
                    if path.is_file() {
                        let _ = fs::remove_file(path);
                    }
                }
            }
            let meta = AudioCacheMeta {
                version: version.clone(),
                size,
                format: ext.clone(),
                path: rel.clone(),
                cached_at: now_millis(),
            };
            let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
            if let Err(err) = write_atomic(&dir.join(format!("{id}.audio.json")), &raw) {
                return Err(err);
            }
            let _ = app.emit(
                "music-cache-progress",
                json!({
                    "id": id,
                    "received": size,
                    "total": size,
                    "percent": 100,
                    "done": true,
                }),
            );
            let mut keep: Vec<String> = keep_ids
                .unwrap_or_default()
                .into_iter()
                .filter_map(|value| safe_id(&value).ok())
                .collect();
            keep.push(id.clone());
            let evicted = prune_audio_cache(&dir, &keep);
            let mut response = cache_response(&app, &id, &version, &ext, false, None);
            if !evicted.is_empty() {
                if let Some(obj) = response.as_object_mut() {
                    obj.insert("evictedIds".into(), json!(evicted));
                }
            }
            Ok(response)
        }
        Ok(None) => {
            let _ = fs::remove_file(&temp);
            let message = format!("百度网盘音乐不存在：{rel}");
            let snapshot = cache_response(&app, &id, &version, &ext, true, Some(&message));
            if snapshot
                .get("cachedSize")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            {
                return Ok(snapshot);
            }
            Err(message)
        }
        Err(err) => {
            let _ = fs::remove_file(&temp);
            let snapshot = cache_response(&app, &id, &version, &ext, true, Some(&err));
            if snapshot
                .get("cachedSize")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0
            {
                return Ok(snapshot);
            }
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn music_cache_file(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
    keep_ids: Option<Vec<String>>,
) -> Result<Value, String> {
    let label = path
        .rsplit('/')
        .next()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("音乐")
        .to_string();
    let task = BackgroundTask::start(
        "music-cache",
        &format!("缓存音乐 {}", label),
        "准备下载…",
        Some(0),
    )
    .await;
    let result = music_cache_file_core(
        app,
        id,
        path,
        version,
        format,
        keep_ids,
        Some(&task),
    )
    .await;
    match result {
        Ok(value) => {
            let offline = value.get("offline").and_then(Value::as_bool).unwrap_or(false);
            let cached = value
                .get("cachedSize")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                > 0;
            let message = if offline {
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("已使用本机离线缓存")
                    .to_string()
            } else {
                "音乐已缓存".to_string()
            };
            task.finish(cached, &message).await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn music_auto_cache_start(
    app: AppHandle,
    tracks: Vec<Value>,
    current_id: Option<String>,
) -> Result<Value, String> {
    if AUTO_CACHE_RUNNING.swap(true, Ordering::SeqCst) {
        return Ok(json!({"started": false, "running": true}));
    }
    AUTO_CACHE_STOP.store(false, Ordering::SeqCst);
    let current_id = current_id.unwrap_or_default();
    tauri::async_runtime::spawn(async move {
        run_auto_cache_task(app, tracks, current_id).await;
    });
    Ok(json!({"started": true, "running": true}))
}

#[tauri::command]
pub fn music_auto_cache_cancel() -> Value {
    AUTO_CACHE_STOP.store(true, Ordering::SeqCst);
    json!({"cancelled": AUTO_CACHE_RUNNING.load(Ordering::SeqCst)})
}

async fn run_auto_cache_task(app: AppHandle, tracks: Vec<Value>, current_id: String) {
    let mut valid: Vec<(String, String, String, Option<String>, String, Option<String>, Option<String>, String)> = Vec::new();
    for item in tracks {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let path = item.get("path").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let version = item.get("version").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let format = item.get("format").and_then(Value::as_str).map(|v| v.to_string());
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .map(|v| v.to_string())
            .unwrap_or_default();
        if id.is_empty() || path.is_empty() || version.is_empty() || id == current_id {
            continue;
        }
        let has_lrc = item.get("hasLrc").and_then(Value::as_bool).unwrap_or(false);
        let lrc_path = item
            .get("lrcPath")
            .and_then(Value::as_str)
            .map(|v| v.to_string());
        let lrc_version = item
            .get("lrcVersion")
            .and_then(Value::as_str)
            .map(|v| v.to_string());
        valid.push((id, path, version, format, title, has_lrc.then_some(lrc_path).flatten(), lrc_version, String::new()));
    }
    let total = valid.len();
    let task = BackgroundTask::start(
        "music-auto-cache",
        &format!("后台缓存音乐（{} 首）", total),
        "准备开始缓存…",
        Some(0),
    )
    .await;
    let mut failures = 0usize;
    let mut done = 0usize;
    let mut completed: Vec<String> = Vec::new();
    for (id, path, version, format, title, lrc_path, lrc_version, _) in valid {
        if AUTO_CACHE_STOP.load(Ordering::SeqCst) || task.is_cancelled() {
            break;
        }
        let percent = if total > 0 {
            Some(((done as f64 / total as f64) * 100.0).round().min(100.0) as u32)
        } else {
            None
        };
        let label = if title.trim().is_empty() { &id } else { &title };
        if task.progress(percent, &format!("正在缓存 {}（{}/{}）", label, done + 1, total)).await {
            break;
        }
        let keep_ids = if current_id.is_empty() {
            Vec::new()
        } else {
            vec![current_id.clone()]
        };
        let result = music_cache_file_core(
            app.clone(),
            id.clone(),
            path,
            version,
            format,
            Some(keep_ids),
            Some(&task),
        )
        .await;
        match result {
            Ok(value) => {
                let cached = value
                    .get("cachedSize")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    > 0;
                if !cached {
                    failures += 1;
                    if failures >= 2 {
                        break;
                    }
                } else {
                    failures = 0;
                    done += 1;
                    completed.push(id.clone());
                    let mut lyric_cached = false;
                    let mut lyric_cached_version: Option<String> = None;
                    if let (Some(lrc_path), Some(lrc_version)) = (lrc_path, lrc_version.clone()) {
                        if music_get_lrc_inner(&app, id.clone(), lrc_path, lrc_version.clone())
                            .await
                            .is_ok()
                        {
                            lyric_cached = true;
                            lyric_cached_version = Some(lrc_version);
                        }
                    }
                    let mut payload = json!({
                        "id": id,
                        "result": value,
                        "lyricCached": lyric_cached,
                        "lyricCachedVersion": lyric_cached_version,
                        "done": done,
                        "total": total,
                    });
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("title".into(), json!(title));
                    }
                    let _ = app.emit("music-auto-cache-item", payload);
                }
            }
            Err(err) => {
                if task.is_cancelled() || AUTO_CACHE_STOP.load(Ordering::SeqCst) {
                    break;
                }
                failures += 1;
                if failures >= 2 {
                    let _ = app.emit(
                        "music-auto-cache-item",
                        json!({"id": id, "error": err, "title": title, "done": done, "total": total}),
                    );
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    AUTO_CACHE_RUNNING.store(false, Ordering::SeqCst);
    let cancelled = AUTO_CACHE_STOP.load(Ordering::SeqCst) || task.is_cancelled();
    let _ = app.emit(
        "music-auto-cache-finished",
        json!({
            "done": done,
            "total": total,
            "cancelled": cancelled,
            "completed": completed,
        }),
    );
    if cancelled {
        task.finish(false, "已取消后台缓存").await;
    } else {
        task.finish(true, &format!("已缓存 {} 首音乐", done)).await;
    }
}

fn remove_cached_track_files(app: &AppHandle, id: &str) {
    let Ok(dir) = cache_dir(app) else {
        return;
    };
    for ext in AUDIO_EXTS {
        let path = dir.join(format!("{id}.{ext}"));
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
    for suffix in ["audio.json", "lrc", "lrc.json"] {
        let path = dir.join(format!("{id}.{suffix}"));
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(&format!(".{id}.")) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

#[tauri::command]
pub fn music_remove_cache(app: AppHandle, id: String) -> Result<(), String> {
    let id = safe_id(&id)?;
    remove_cached_track_files(&app, &id);
    Ok(())
}

#[tauri::command]
pub fn music_cache_stats(app: AppHandle) -> Result<Value, String> {
    let dir = cache_dir(&app)?;
    let mut audio_bytes = 0u64;
    let mut audio_count = 0u64;
    let mut lyric_count = 0u64;
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            if name.to_lowercase().ends_with(".lrc") {
                lyric_count += 1;
            } else if is_audio_ext(&extension_of(&name)) && meta.len() > 0 {
                audio_count += 1;
                audio_bytes += meta.len();
            }
        }
    }
    Ok(json!({
        "audioBytes": audio_bytes,
        "audioCount": audio_count,
        "lyricCount": lyric_count,
    }))
}

#[tauri::command]
pub fn music_cache_clear(app: AppHandle, keep_id: Option<String>) -> Result<Value, String> {
    let keep = keep_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(safe_id)
        .transpose()?;
    let dir = cache_dir(&app)?;
    let mut removed_ids = std::collections::HashSet::new();
    let mut removed_bytes = 0u64;
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            if name.starts_with('.') {
                // 清理中断下载遗留的临时文件
                let _ = fs::remove_file(&path);
                continue;
            }
            let track_id = name.split('.').next().unwrap_or("");
            if keep.as_deref() == Some(track_id) {
                continue;
            }
            let is_cache_entry = is_audio_ext(&extension_of(&name))
                || name.ends_with(".lrc")
                || name.ends_with(".audio.json")
                || name.ends_with(".lrc.json");
            if !is_cache_entry {
                continue;
            }
            if fs::remove_file(&path).is_ok() {
                removed_bytes += meta.len();
                if !track_id.is_empty() {
                    removed_ids.insert(track_id.to_string());
                }
            }
        }
    }
    Ok(json!({
        "removedCount": removed_ids.len(),
        "removedBytes": removed_bytes,
        "keptId": keep,
    }))
}

#[tauri::command]
pub async fn music_stream_open(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
) -> Result<Value, String> {
    let (id, ext) = validate_track_request(&id, &path, &version, format.as_deref())?;
    let rel = validate_music_path(&path)?.0;
    let cfg = baidu::ensure_config(&app, false)?;
    let Some((dlink, size)) = baidu::resolve_dlink(&app, &cfg, &rel).await? else {
        return Err(format!("百度网盘音乐不存在：{rel}"));
    };
    if size == 0 {
        return Err("音乐文件为空".into());
    }
    let now = now_millis();
    cleanup_stream_sessions(now);
    let token = uuid::Uuid::new_v4().simple().to_string();
    if let Ok(mut sessions) = stream_sessions().lock() {
        sessions.insert(
            token.clone(),
            StreamSession {
                id,
                path: rel,
                format: ext.clone(),
                dlink,
                size,
                last_used_ms: now,
            },
        );
    }
    Ok(json!({
        "token": token,
        "filename": format!("stream-{token}.{ext}"),
        "size": size,
        "format": ext,
    }))
}

#[tauri::command]
pub fn music_stream_close(token: String) -> Result<(), String> {
    let token = token.trim();
    if token.is_empty() {
        return Ok(());
    }
    if let Ok(mut sessions) = stream_sessions().lock() {
        sessions.remove(token);
    }
    Ok(())
}

#[tauri::command]
pub async fn music_get_lrc(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
) -> Result<Option<String>, String> {
    music_get_lrc_inner(&app, id, path, version).await
}

async fn music_get_lrc_inner(
    app: &AppHandle,
    id: String,
    path: String,
    version: String,
) -> Result<Option<String>, String> {
    let id = safe_id(&id)?;
    let rel = validate_lrc_path(&path)?;
    let version = version.trim().to_string();
    let dir = cache_dir(&app)?;
    let lrc_file = dir.join(format!("{id}.lrc"));
    let lrc_meta_file = dir.join(format!("{id}.lrc.json"));
    let cached_text = fs::read_to_string(&lrc_file)
        .ok()
        .filter(|text| !text.trim().is_empty());
    let cached_meta: Option<LrcCacheMeta> = read_json_file(&lrc_meta_file);
    let cached_current = cached_text.is_some()
        && if version.is_empty() {
            true
        } else {
            cached_meta
                .as_ref()
                .map(|m| m.version.trim() == version)
                .unwrap_or(false)
        };
    if cached_current {
        return Ok(cached_text);
    }
    let cfg = baidu::ensure_config(&app, false)?;
    match baidu::read_bytes_remote(&app, &cfg, &rel).await {
        Ok(Some(bytes)) => {
            let text = decode_lrc_bytes(&bytes)?;
            write_atomic(&lrc_file, text.as_bytes())?;
            let meta = LrcCacheMeta {
                version: version.clone(),
                cached_at: now_millis(),
            };
            if let Ok(raw) = serde_json::to_vec(&meta) {
                let _ = write_atomic(&lrc_meta_file, &raw);
            }
            Ok(Some(text))
        }
        Ok(None) => Ok(cached_text),
        Err(err) => {
            if cached_text.is_some() {
                Ok(cached_text)
            } else {
                Err(err)
            }
        }
    }
}

#[tauri::command]
pub fn music_cached_bytes(
    app: AppHandle,
    id: String,
    filename: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    let id = safe_id(&id)?;
    let dir = cache_dir(&app)?;
    let path = if let Some(name) = filename.filter(|s| !s.trim().is_empty()) {
        let name = name.trim();
        if name.len() > 160
            || !name.starts_with(&format!("{id}."))
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        {
            return Err("缓存文件名无效".into());
        }
        if !is_audio_ext(&extension_of(name)) {
            return Err("缓存文件不是音频".into());
        }
        dir.join(name)
    } else {
        find_audio_cache(&dir, &id)
            .map(|(path, _, _)| path)
            .ok_or_else(|| "本地音乐缓存不存在".to_string())?
    };
    let bytes = fs::read(&path).map_err(|_| "本地音乐缓存不存在".to_string())?;
    if bytes.is_empty() {
        return Err("本地音乐缓存为空".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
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
        let start = size.saturating_sub(suffix);
        return Ok(Some((start, size - 1)));
    }
    let start: u64 = start_part.parse().map_err(|_| ())?;
    if start >= size {
        return Err(());
    }
    let end = if end_part.is_empty() {
        size - 1
    } else {
        end_part.parse::<u64>().map_err(|_| ())?.min(size - 1)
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
        .header("Cache-Control", "no-store");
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

fn text_response(status: u16, message: &str) -> Response<Vec<u8>> {
    protocol_response(
        status,
        "text/plain; charset=utf-8",
        Vec::new(),
        message.as_bytes().to_vec(),
    )
}

/// 在线流式播放：按浏览器 Range 请求从百度网盘拉取 1MB 片段并透传。
async fn handle_stream_protocol(
    app: &AppHandle,
    raw_name: &str,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Some(stem) = raw_name.strip_suffix(&format!(".{}", extension_of(raw_name))) else {
        return not_found_response();
    };
    let token = match stem.strip_prefix("stream-") {
        Some(value)
            if !value.is_empty()
                && value
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') =>
        {
            value
        }
        _ => return not_found_response(),
    };
    let session = {
        let Ok(mut sessions) = stream_sessions().lock() else {
            return not_found_response();
        };
        let Some(session) = sessions.get(token).cloned() else {
            return not_found_response();
        };
        if let Some(current) = sessions.get_mut(token) {
            current.last_used_ms = now_millis();
        }
        session
    };
    let total = session.size;
    if total == 0 {
        return not_found_response();
    }
    let range_header = request
        .headers()
        .get("range")
        .and_then(|value| value.to_str().ok());
    let requested = match parse_byte_range(range_header, total) {
        Ok(value) => value,
        Err(()) => {
            return protocol_response(
                416,
                "text/plain; charset=utf-8",
                vec![("Content-Range", format!("bytes */{total}"))],
                Vec::new(),
            );
        }
    };
    let (start, requested_end) = match requested {
        Some((start, end)) => (start, end),
        None => (0, total - 1),
    };
    let end = requested_end.min(start.saturating_add(STREAM_CHUNK_SIZE - 1));
    let mut result = match baidu::fetch_remote_range(app, &session.dlink, start, end, false).await {
        Ok(value) => value,
        Err(err) => return text_response(502, &err),
    };
    if result.status == 401 || result.status == 403 {
        // 直链或令牌过期：重新解析直链并强制刷新令牌后重试一次
        let mut retry_dlink = session.dlink.clone();
        if let Ok(cfg) = baidu::ensure_config(app, false) {
            if let Ok(Some((fresh_dlink, _))) = baidu::resolve_dlink(app, &cfg, &session.path).await
            {
                retry_dlink = fresh_dlink;
                if let Ok(mut sessions) = stream_sessions().lock() {
                    if let Some(current) = sessions.get_mut(token) {
                        current.dlink = retry_dlink.clone();
                    }
                }
            }
        }
        result = match baidu::fetch_remote_range(app, &retry_dlink, start, end, true).await {
            Ok(value) => value,
            Err(err) => return text_response(502, &err),
        };
    }
    if result.status == 401 || result.status == 403 {
        return text_response(502, "百度网盘音频流授权已失效，请重新授权");
    }
    if result.status >= 400 {
        return text_response(
            502,
            &format!("百度网盘音频流请求失败：HTTP {}", result.status),
        );
    }
    if result.status == 200 && start > 0 {
        return text_response(502, "百度网盘未按 Range 返回音频片段");
    }
    if result.bytes.is_empty() {
        return text_response(502, "百度网盘返回空音频片段");
    }
    let bytes = result.bytes;
    let actual_end = start.saturating_add(bytes.len() as u64).saturating_sub(1);
    let length = bytes.len() as u64;
    let mime = mime_for_filename(&session.path);
    let mut extra = vec![("Content-Length", length.to_string())];
    let status = if start == 0 && length == total {
        200
    } else {
        extra.push((
            "Content-Range",
            format!("bytes {start}-{actual_end}/{total}"),
        ));
        206
    };
    let _ = (&session.id, &session.format);
    protocol_response(status, mime, extra, bytes)
}

/// 供 WebView 音频元素直接读取本地缓存或在线流式音频，支持单段 HTTP Range。
pub async fn handle_audio_protocol(app: AppHandle, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let raw_name = request.uri().path().trim_start_matches('/');
    if raw_name.is_empty()
        || raw_name.len() > 160
        || !raw_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        || !raw_name.contains('.')
        || !is_audio_ext(&extension_of(raw_name))
    {
        return not_found_response();
    }
    if raw_name.starts_with("stream-") {
        return handle_stream_protocol(&app, raw_name, &request).await;
    }
    let raw_name = raw_name.to_string();
    handle_local_audio_protocol(&app, &raw_name, &request)
}

fn handle_local_audio_protocol(
    app: &AppHandle,
    raw_name: &str,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Ok(dir) = cache_dir(app) else {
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
    let mime = mime_for_filename(raw_name);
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

fn auto_failure_title(item: &Value) -> String {
    let title = item
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("未命名音乐");
    match item
        .get("artist")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(artist) => format!("{artist} - {title}"),
        None => title.to_string(),
    }
}

fn is_auth_error(message: &str) -> bool {
    message.contains("授权") || message.contains("access_token") || message.contains("重新授权")
}

fn item_audio_path(item: &Value) -> String {
    item.get("path")
        .and_then(Value::as_str)
        .or_else(|| item.get("remotePath").and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            item.get("filename")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("")
        .to_string()
}

#[tauri::command]
pub async fn music_auto_lyrics(
    app: AppHandle,
    id: Option<String>,
    overwrite: Option<bool>,
) -> Result<Value, String> {
    let cfg = baidu::ensure_config(&app, false)?;
    let overwrite = overwrite.unwrap_or(false);
    let all = music_list_core(app.clone()).await?;
    let targets: Vec<Value> =
        if let Some(target_id) = id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let found = all
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .find(|item| item.get("id").and_then(Value::as_str) == Some(target_id))
                })
                .cloned()
                .ok_or_else(|| "音乐不存在".to_string())?;
            vec![found]
        } else {
            let targets = all.as_array().cloned().unwrap_or_default();
            if targets.is_empty() {
                return Err("未找到要处理的音乐".into());
            }
            if targets.len() > 500 {
                return Err("一次最多处理 500 首音乐".into());
            }
            targets
        };
    let total = targets.len();
    let task = BackgroundTask::start(
        "music-lyrics",
        "自动匹配音乐歌词",
        "正在准备匹配歌词…",
        Some(0),
    )
    .await;
    let mut cancelled = false;
    let mut success = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut failures: Vec<Value> = Vec::new();
    for (index, item) in targets.iter().enumerate() {
        if task.is_cancelled() {
            cancelled = true;
            break;
        }
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("未命名音乐")
            .to_string();
        let percent = if total > 0 {
            Some(((index as f64 / total as f64) * 100.0).round().min(100.0) as u32)
        } else {
            None
        };
        let stage_title = if let Some(artist_value) = item.get("artist").and_then(Value::as_str) {
            format!("{} - {}", artist_value, title)
        } else {
            title.clone()
        };
        if task
            .progress(
                percent,
                &format!("正在匹配歌词 {}（{}/{}）", stage_title, index + 1, total),
            )
            .await
        {
            cancelled = true;
            break;
        }
        let artist = item
            .get("artist")
            .and_then(Value::as_str)
            .map(str::to_string);
        let duration = item.get("duration").and_then(Value::as_i64);
        let has_lrc = item.get("hasLrc").and_then(Value::as_bool).unwrap_or(false);
        let id_value = item
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let _ = app.emit(
            "music-auto-progress",
            json!({
                "kind": "lyrics",
                "done": index,
                "total": total,
                "title": format!("{}{}", if artist.is_some() { format!("{} - ", artist.clone().unwrap_or_default()) } else { String::new() }, title),
            }),
        );
        if has_lrc && !overwrite {
            skipped += 1;
            continue;
        }
        let audio_path = item_audio_path(item);
        if audio_path.is_empty() {
            failed += 1;
            failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": "音乐文件缺少网盘路径"}));
            continue;
        }
        let lrc_rel = item
            .get("lrcPath")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| sidecar_rel(&audio_path, ".lrc"));
        match music_online::search_lyrics(&title, artist.as_deref(), duration).await {
            Ok(Some(track)) => {
                let lyrics = track.lyrics.unwrap_or_default().trim().to_string();
                if lyrics.is_empty() {
                    failed += 1;
                    failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": "未找到匹配的歌词"}));
                    continue;
                }
                match baidu::save_bytes_remote(&app, &cfg, &lrc_rel, lyrics.as_bytes()).await {
                    Ok(()) => success += 1,
                    Err(err) => {
                        if is_auth_error(&err) {
                            return Err(err);
                        }
                        failed += 1;
                        failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": err}));
                    }
                }
            }
            Ok(None) => {
                failed += 1;
                failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": "未找到匹配的歌词"}));
            }
            Err(err) => {
                failed += 1;
                failures.push(
                    json!({"id": id_value, "title": auto_failure_title(item), "message": err}),
                );
            }
        }
    }
    let _ = app.emit(
        "music-auto-progress",
        json!({"kind": "lyrics", "done": total, "total": total, "title": ""}),
    );
    let finish_message = if cancelled {
        "已取消歌词匹配".to_string()
    } else {
        format!("歌词匹配完成：成功 {} 首", success)
    };
    task.finish(!cancelled, &finish_message).await;
    Ok(json!({
        "total": total,
        "success": success,
        "skipped": skipped,
        "failed": failed,
        "failures": failures,
        "cancelled": cancelled,
    }))
}

#[tauri::command]
pub async fn music_auto_metadata(
    app: AppHandle,
    id: Option<String>,
    overwrite: Option<bool>,
    write_lyrics: Option<bool>,
) -> Result<Value, String> {
    let cfg = baidu::ensure_config(&app, false)?;
    let overwrite = overwrite.unwrap_or(false);
    let write_lyrics = write_lyrics.unwrap_or(true);
    let all = music_list_core(app.clone()).await?;
    let targets: Vec<Value> =
        if let Some(target_id) = id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let found = all
                .as_array()
                .and_then(|arr| {
                    arr.iter()
                        .find(|item| item.get("id").and_then(Value::as_str) == Some(target_id))
                })
                .cloned()
                .ok_or_else(|| "音乐不存在".to_string())?;
            vec![found]
        } else {
            let targets = all.as_array().cloned().unwrap_or_default();
            if targets.is_empty() {
                return Err("未找到要处理的音乐".into());
            }
            if targets.len() > 200 {
                return Err("一次最多处理 200 首音乐".into());
            }
            targets
        };
    let cache = cache_dir(&app)?;
    let total = targets.len();
    let task = BackgroundTask::start(
        "music-metadata",
        "自动匹配音乐信息",
        "正在准备匹配曲目信息…",
        Some(0),
    )
    .await;
    let mut cancelled = false;
    let mut success = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut failures: Vec<Value> = Vec::new();
    for (index, item) in targets.iter().enumerate() {
        if task.is_cancelled() {
            cancelled = true;
            break;
        }
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("未命名音乐")
            .to_string();
        let percent = if total > 0 {
            Some(((index as f64 / total as f64) * 100.0).round().min(100.0) as u32)
        } else {
            None
        };
        let stage_title = if let Some(artist_value) = item.get("artist").and_then(Value::as_str) {
            format!("{} - {}", artist_value, title)
        } else {
            title.clone()
        };
        if task
            .progress(
                percent,
                &format!("正在匹配曲目信息 {}（{}/{}）", stage_title, index + 1, total),
            )
            .await
        {
            cancelled = true;
            break;
        }
        let artist = item
            .get("artist")
            .and_then(Value::as_str)
            .map(str::to_string);
        let duration = item.get("duration").and_then(Value::as_i64);
        let has_lrc = item.get("hasLrc").and_then(Value::as_bool).unwrap_or(false);
        let has_tags = item
            .get("hasTags")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let id_value = item
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let _ = app.emit(
            "music-auto-progress",
            json!({
                "kind": "metadata",
                "done": index,
                "total": total,
                "title": format!("{}{}", if artist.is_some() { format!("{} - ", artist.clone().unwrap_or_default()) } else { String::new() }, title),
            }),
        );
        if has_tags && !overwrite {
            skipped += 1;
            continue;
        }
        let audio_path = item_audio_path(item);
        if audio_path.is_empty() {
            failed += 1;
            failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": "音乐文件缺少网盘路径"}));
            continue;
        }
        let (_, ext) = match validate_music_path(&audio_path) {
            Ok(value) => value,
            Err(err) => {
                failed += 1;
                failures.push(
                    json!({"id": id_value, "title": auto_failure_title(item), "message": err}),
                );
                continue;
            }
        };
        let mut track =
            match music_online::find_track(&title, artist.as_deref(), duration, false).await {
                Ok(found) => found,
                Err(err) => {
                    failed += 1;
                    failures.push(
                        json!({"id": id_value, "title": auto_failure_title(item), "message": err}),
                    );
                    continue;
                }
            };
        if track.is_none() && write_lyrics {
            match music_online::find_track(&title, artist.as_deref(), duration, true).await {
                Ok(found) => track = found,
                Err(err) => {
                    failed += 1;
                    failures.push(
                        json!({"id": id_value, "title": auto_failure_title(item), "message": err}),
                    );
                    continue;
                }
            }
        }
        let Some(track) = track else {
            failed += 1;
            failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": "未找到匹配的在线曲目信息"}));
            continue;
        };
        let next_title = clean_meta_text_str(&track.title)
            .or_else(|| clean_meta_text_str(&title))
            .ok_or_else(|| "在线元数据缺少歌名".to_string());
        let next_title = match next_title {
            Ok(value) => value,
            Err(err) => {
                failed += 1;
                failures.push(
                    json!({"id": id_value, "title": auto_failure_title(item), "message": err}),
                );
                continue;
            }
        };
        let next_artist = track
            .artist
            .as_deref()
            .and_then(clean_meta_text_str)
            .or_else(|| artist.as_deref().and_then(clean_meta_text_str));
        let next_album = track.album.as_deref().and_then(clean_meta_text_str);
        let next_duration = track.duration.filter(|v| *v > 0);
        let lyrics = track.lyrics.clone().unwrap_or_default().trim().to_string();
        let temp_name = format!(
            ".{}.tag-{}.{}",
            safe_id(&id_value).unwrap_or_else(|_| "music".to_string()),
            now_nanos(),
            ext
        );
        let temp = cache.join(temp_name);
        match baidu::download_remote_to_file(&app, &cfg, &audio_path, &temp, |_, _| {}).await {
            Ok(Some(_)) => {}
            Ok(None) => {
                let _ = fs::remove_file(&temp);
                failed += 1;
                failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": format!("百度网盘音乐不存在：{audio_path}")}));
                continue;
            }
            Err(err) => {
                let _ = fs::remove_file(&temp);
                if is_auth_error(&err) {
                    return Err(err);
                }
                failed += 1;
                failures.push(
                    json!({"id": id_value, "title": auto_failure_title(item), "message": err}),
                );
                continue;
            }
        }
        if let Err(err) = write_audio_tags(
            &temp,
            &next_title,
            next_artist.as_deref(),
            next_album.as_deref(),
            if lyrics.is_empty() {
                None
            } else {
                Some(lyrics.as_str())
            },
        ) {
            let _ = fs::remove_file(&temp);
            failed += 1;
            failures
                .push(json!({"id": id_value, "title": auto_failure_title(item), "message": err}));
            continue;
        }
        let bytes = match fs::read(&temp) {
            Ok(bytes) => bytes,
            Err(err) => {
                let _ = fs::remove_file(&temp);
                failed += 1;
                failures.push(json!({"id": id_value, "title": auto_failure_title(item), "message": format!("读取修改后的音频失败：{err}")}));
                continue;
            }
        };
        if let Err(err) = baidu::save_bytes_remote(&app, &cfg, &audio_path, &bytes).await {
            let _ = fs::remove_file(&temp);
            if is_auth_error(&err) {
                return Err(err);
            }
            failed += 1;
            failures
                .push(json!({"id": id_value, "title": auto_failure_title(item), "message": err}));
            continue;
        }
        if let Ok(Some(entry)) = baidu::stat_rel_entry(&app, &audio_path).await {
            let size = entry
                .get("size")
                .and_then(Value::as_u64)
                .unwrap_or(bytes.len() as u64);
            let mtime_ms = entry.get("mtime").and_then(Value::as_i64).unwrap_or(0);
            let mtime_secs = if mtime_ms > 0 { mtime_ms / 1000 } else { 0 };
            let key = music_key_for_rel(&audio_path);
            let version = version_for("m", &key, size, mtime_secs);
            if let Ok(track_id) = safe_id(&id_value) {
                let target = cache.join(format!("{track_id}.{ext}"));
                if write_atomic(&target, &bytes).is_ok() {
                    for other in AUDIO_EXTS {
                        if other != ext {
                            let path = cache.join(format!("{track_id}.{other}"));
                            if path.is_file() {
                                let _ = fs::remove_file(&path);
                            }
                        }
                    }
                    let meta = AudioCacheMeta {
                        version: version.clone(),
                        size: bytes.len() as u64,
                        format: ext.clone(),
                        path: audio_path.clone(),
                        cached_at: now_millis(),
                    };
                    if let Ok(raw) = serde_json::to_vec(&meta) {
                        let _ = write_atomic(&cache.join(format!("{track_id}.audio.json")), &raw);
                    }
                    let mut keep = vec![track_id.clone()];
                    keep.extend(
                        item.get("id")
                            .and_then(Value::as_str)
                            .and_then(|value| safe_id(value).ok()),
                    );
                    prune_audio_cache(&cache, &keep);
                }
            }
            let audio_quality = meta_fields_from_audio(&temp, "")
                .and_then(|meta| meta.audio_quality);
            let mut music_index = load_music_index(&app);
            music_index.metas.insert(
                audio_path.clone(),
                MetaFields {
                    version,
                    title: clean_meta_text_str(&next_title),
                    artist: next_artist.as_deref().and_then(clean_meta_text_str),
                    album: next_album.as_deref().and_then(clean_meta_text_str),
                    duration: next_duration,
                    has_tags: true,
                    audio_quality,
                },
            );
            music_index.updated_at = now_millis();
            if let (Ok(raw), Ok(path)) = (serde_json::to_vec(&music_index), index_path(&app)) {
                let _ = write_atomic(&path, &raw);
            }
        }
        let _ = fs::remove_file(&temp);
        if write_lyrics && !lyrics.is_empty() && (overwrite || !has_lrc) {
            let lrc_rel = item
                .get("lrcPath")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| sidecar_rel(&audio_path, ".lrc"));
            let _ = baidu::save_bytes_remote(&app, &cfg, &lrc_rel, lyrics.as_bytes()).await;
        }
        success += 1;
    }
    let _ = app.emit(
        "music-auto-progress",
        json!({"kind": "metadata", "done": total, "total": total, "title": ""}),
    );
    let finish_message = if cancelled {
        "已取消歌曲信息匹配".to_string()
    } else {
        format!("歌曲信息匹配完成：成功 {} 首", success)
    };
    task.finish(!cancelled, &finish_message).await;
    Ok(json!({
        "total": total,
        "success": success,
        "skipped": skipped,
        "failed": failed,
        "failures": failures,
        "cancelled": cancelled,
    }))
}

fn apply_online_metadata_match(
    title: &mut String,
    artist: &mut Option<String>,
    album: &mut Option<String>,
    source: &mut Option<String>,
    score: &mut Option<f64>,
    found: &music_online::OnlineMetadataMatch,
) {
    let track = &found.track;
    if let Some(value) = clean_meta_text_str(&track.title) {
        *title = value;
    }
    if let Some(value) = track.artist.as_deref().and_then(clean_meta_text_str) {
        *artist = Some(value);
    }
    if let Some(value) = track.album.as_deref().and_then(clean_meta_text_str) {
        *album = Some(value);
    }
    *source = track.source.clone();
    *score = Some(found.score);
}

async fn preview_fix_name_impl(
    app: AppHandle,
    cfg: &store::AppConfig,
    id: &str,
    path: &str,
    version: &str,
    format: Option<&str>,
) -> Result<Value, String> {
    let (safe_track_id, ext) = validate_track_request(id, path, version, format)?;
    let (rel, _) = validate_music_path(path)?;
    let version = version.trim().to_string();
    let cache_path =
        ensure_audio_cache_file(&app, cfg, &safe_track_id, &rel, &version, &ext).await?;
    let filename = rel.rsplit('/').next().unwrap_or(rel.as_str()).to_string();
    let tags = meta_fields_from_audio(&cache_path, &version);
    let (base_title, base_artist, base_album, has_tags) =
        corrected_name_fields(&filename, tags.as_ref());
    let duration = tags.as_ref().and_then(|meta| meta.duration);
    let current_title = tags.as_ref().and_then(|meta| meta.title.clone());
    let current_artist = tags.as_ref().and_then(|meta| meta.artist.clone());
    let current_album = tags.as_ref().and_then(|meta| meta.album.clone());

    let mut ai_used = false;
    let mut ai_error: Option<String> = None;
    let mut query_title = base_title.clone();
    let mut query_artist = base_artist.clone();
    let mut query_album = base_album.clone();
    let mut title = base_title.clone();
    let mut artist = base_artist.clone();
    let mut album = base_album.clone();
    let mut online_source: Option<String> = None;
    let mut online_error: Option<String> = None;
    let mut online_score: Option<f64> = None;
    let mut weak_online_match: Option<music_online::OnlineMetadataMatch> = None;
    let mut confident_online = false;

    // 先尝试用本地解析结果直接匹配音乐网站；高质量命中时无需消耗 AI 额度。
    match music_online::find_best_metadata(&base_title, base_artist.as_deref(), duration).await {
        Ok(Some(found)) => {
            if found.score >= 150.0 && found.track.album.is_some() {
                apply_online_metadata_match(
                    &mut title,
                    &mut artist,
                    &mut album,
                    &mut online_source,
                    &mut online_score,
                    &found,
                );
                confident_online = true;
            } else {
                weak_online_match = Some(found);
            }
        }
        Ok(None) => {}
        Err(err) => online_error = Some(err),
    }

    if !confident_online {
        match ai::suggest_music_metadata_for_app(
            &app,
            &filename,
            &base_title,
            base_artist.as_deref(),
            base_album.as_deref(),
            duration,
        )
        .await
        {
            Ok(info) => {
                ai_used = true;
                let mut query_changed = false;
                if let Some(value) = info.title.and_then(|v| clean_meta_text_str(&v)) {
                    if value != query_title {
                        query_changed = true;
                        query_title = value;
                    }
                }
                if let Some(value) = info.artist.and_then(|v| clean_meta_text_str(&v)) {
                    if query_artist.as_deref() != Some(value.as_str()) {
                        query_changed = true;
                        query_artist = Some(value);
                    }
                }
                if let Some(value) = info.album.and_then(|v| clean_meta_text_str(&v)) {
                    if query_album.as_deref() != Some(value.as_str()) {
                        query_changed = true;
                        query_album = Some(value);
                    }
                }
                title = query_title.clone();
                artist = query_artist.clone();
                album = query_album.clone();
                if query_changed {
                    match music_online::find_best_metadata(
                        &query_title,
                        query_artist.as_deref(),
                        duration,
                    )
                    .await
                    {
                        Ok(Some(found)) => {
                            online_error = None;
                            apply_online_metadata_match(
                                &mut title,
                                &mut artist,
                                &mut album,
                                &mut online_source,
                                &mut online_score,
                                &found,
                            );
                        }
                        Ok(None) => {}
                        Err(err) => online_error = Some(err),
                    }
                } else if let Some(found) = weak_online_match.as_ref() {
                    apply_online_metadata_match(
                        &mut title,
                        &mut artist,
                        &mut album,
                        &mut online_source,
                        &mut online_score,
                        found,
                    );
                }
            }
            Err(err) => {
                ai_error = Some(err);
                if let Some(found) = weak_online_match.as_ref() {
                    apply_online_metadata_match(
                        &mut title,
                        &mut artist,
                        &mut album,
                        &mut online_source,
                        &mut online_score,
                        found,
                    );
                }
            }
        }
    }

    let (title, artist) = normalize_song_identity(&title, artist.as_deref());
    let artist = artist.as_deref().and_then(clean_meta_text_str);
    let album = album.as_deref().and_then(clean_meta_text_str);
    let next_filename = corrected_music_filename(&filename, &title, artist.as_deref());
    let filename_changed = next_filename != filename;
    let tags_changed = current_title.as_deref() != Some(title.as_str())
        || current_artist != artist
        || current_album != album;
    let online_confident = online_score.is_some_and(|score| score >= 150.0);
    let reliable = ai_used || online_confident;
    Ok(json!({
        "id": safe_track_id,
        "title": title,
        "artist": artist.unwrap_or_default(),
        "album": album.unwrap_or_default(),
        "duration": duration,
        "hasTags": has_tags,
        "aiUsed": ai_used,
        "aiError": ai_error,
        "onlineSource": online_source,
        "onlineError": online_error,
        "onlineScore": online_score,
        "onlineConfident": online_confident,
        "reliable": reliable,
        "currentTitle": current_title.unwrap_or_default(),
        "currentArtist": current_artist.unwrap_or_default(),
        "currentAlbum": current_album.unwrap_or_default(),
        "currentFilename": filename,
        "filename": next_filename,
        "filenameChanged": filename_changed,
        "tagsChanged": tags_changed,
        "changed": filename_changed || tags_changed,
    }))
}

#[tauri::command]
pub async fn music_preview_fix_name(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
) -> Result<Value, String> {
    let cfg = baidu::ensure_config(&app, false)?;
    preview_fix_name_impl(app, &cfg, &id, &path, &version, format.as_deref()).await
}

#[tauri::command]
pub async fn music_ai_fix_all(app: AppHandle) -> Result<Value, String> {
    let cfg = baidu::ensure_config(&app, false)?;
    let all = music_list_core(app.clone()).await?;
    let targets = all.as_array().cloned().unwrap_or_default();
    if targets.is_empty() {
        return Err("未找到要处理的音乐".into());
    }
    let total = targets.len();
    let task = BackgroundTask::start(
        "music-ai-fix",
        "AI 纠正全部歌曲信息",
        "正在准备批量纠正…",
        Some(0),
    )
    .await;
    let mut cancelled = false;
    let mut success = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;
    let mut failures: Vec<Value> = Vec::new();
    for (index, item) in targets.iter().enumerate() {
        if task.is_cancelled() {
            cancelled = true;
            break;
        }
        let display_title = auto_failure_title(item);
        let percent = if total > 0 {
            Some(((index as f64 / total as f64) * 100.0).round().min(100.0) as u32)
        } else {
            None
        };
        if task
            .progress(
                percent,
                &format!("正在纠正 {}（{}/{}）", display_title, index + 1, total),
            )
            .await
        {
            cancelled = true;
            break;
        }
        let _ = app.emit(
            "music-auto-progress",
            json!({"kind": "fix", "done": index, "total": total, "title": display_title}),
        );
        let id_value = item
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let audio_path = item_audio_path(item);
        if audio_path.is_empty() {
            failed += 1;
            failures.push(json!({"id": id_value, "title": display_title, "message": "音乐文件缺少网盘路径"}));
            continue;
        }
        let version = item
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let format = item
            .get("format")
            .and_then(Value::as_str)
            .map(str::to_string);
        let preview = match preview_fix_name_impl(
            app.clone(),
            &cfg,
            &id_value,
            &audio_path,
            &version,
            format.as_deref(),
        )
        .await
        {
            Ok(value) => value,
            Err(err) => {
                if is_auth_error(&err) {
                    return Err(err);
                }
                failed += 1;
                failures.push(json!({"id": id_value, "title": display_title, "message": err}));
                continue;
            }
        };
        if !preview
            .get("changed")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            skipped += 1;
            continue;
        }
        let reliable = preview
            .get("reliable")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !reliable {
            let message = match preview
                .get("aiError")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
            {
                Some(err) => format!("未匹配到可靠的歌曲信息（{err}）"),
                None => "未匹配到可靠的歌曲信息".into(),
            };
            failed += 1;
            failures.push(json!({"id": id_value, "title": display_title, "message": message}));
            continue;
        }
        let next_title = preview
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let next_artist = preview
            .get("artist")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
            .map(str::to_string);
        let next_album = preview
            .get("album")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
            .map(str::to_string);
        match apply_fix_impl(
            app.clone(),
            &cfg,
            &id_value,
            &audio_path,
            &version,
            format.as_deref(),
            &next_title,
            next_artist.as_deref(),
            next_album.as_deref(),
            None,
        )
        .await
        {
            Ok(_) => success += 1,
            Err(err) => {
                if is_auth_error(&err) {
                    return Err(err);
                }
                failed += 1;
                failures.push(json!({"id": id_value, "title": display_title, "message": err}));
            }
        }
    }
    let _ = app.emit(
        "music-auto-progress",
        json!({"kind": "fix", "done": total, "total": total, "title": ""}),
    );
    let finish_message = if cancelled {
        "已取消批量纠正".to_string()
    } else {
        format!("批量纠正完成：成功 {} 首", success)
    };
    task.finish(!cancelled, &finish_message).await;
    Ok(json!({
        "total": total,
        "success": success,
        "skipped": skipped,
        "failed": failed,
        "failures": failures,
        "cancelled": cancelled,
    }))
}

#[tauri::command]
pub async fn music_apply_fix(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
    title: String,
    artist: Option<String>,
    album: Option<String>,
) -> Result<Value, String> {
    let cfg = baidu::ensure_config(&app, false)?;
    let task = BackgroundTask::start(
        "music-fix",
        &format!("应用歌曲信息 {}", title.trim()),
        "正在准备音频…",
        None,
    )
    .await;
    let result = apply_fix_impl(
        app,
        &cfg,
        &id,
        &path,
        &version,
        format.as_deref(),
        &title,
        artist.as_deref(),
        album.as_deref(),
        Some(&task),
    )
    .await;
    match result {
        Ok(value) => {
            task.finish(true, "歌曲信息已更新").await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

async fn apply_fix_impl(
    app: AppHandle,
    cfg: &store::AppConfig,
    id: &str,
    path: &str,
    version: &str,
    format: Option<&str>,
    title: &str,
    artist: Option<&str>,
    album: Option<&str>,
    task: Option<&BackgroundTask>,
) -> Result<Value, String> {
    let (old_id, ext) = validate_track_request(id, path, version, format)?;
    let (rel, _) = validate_music_path(path)?;
    let version = version.trim().to_string();
    let (title, artist_clean) = normalize_song_identity(title, artist);
    let title = clean_meta_text_str(&title).ok_or_else(|| "歌名不能为空".to_string())?;
    let album_clean = album.and_then(clean_meta_text_str);
    let filename = rel.rsplit('/').next().unwrap_or(rel.as_str()).to_string();
    let next_filename = corrected_music_filename(&filename, &title, artist_clean.as_deref());
    let parent = rel
        .rsplit_once('/')
        .map(|(parent, _)| parent.to_string())
        .unwrap_or_default();
    let new_rel = if parent.is_empty() {
        next_filename.clone()
    } else {
        format!("{parent}/{next_filename}")
    };
    let renamed = new_rel != rel;
    if renamed && baidu::stat_rel_entry(&app, &new_rel).await?.is_some() {
        return Err(format!("已存在同名文件或文件夹：{next_filename}"));
    }
    if let Some(task) = task {
        if task.progress(Some(0), "正在准备音频文件…").await {
            return Err("已取消操作".into());
        }
    }
    let cache_path = ensure_audio_cache_file(&app, cfg, &old_id, &rel, &version, &ext).await?;
    let old_tags = meta_fields_from_audio(&cache_path, &version);
    let duration = old_tags.as_ref().and_then(|meta| meta.duration);
    let old_has_tags = old_tags.as_ref().map(|meta| meta.has_tags).unwrap_or(false);
    let tag_editable = tag_editable_ext(&ext);
    let mut warnings: Vec<String> = Vec::new();
    let mut bytes = fs::read(&cache_path).map_err(|err| format!("读取音频缓存失败：{err}"))?;
    if bytes.is_empty() {
        return Err("音频缓存文件为空".into());
    }
    if tag_editable {
        let dir = cache_dir(&app)?;
        let temp = dir.join(format!(".{old_id}.{ext}.fix-{}", now_nanos()));
        fs::copy(&cache_path, &temp).map_err(|err| format!("准备音频文件失败：{err}"))?;
        if let Err(err) = write_audio_tags(
            &temp,
            &title,
            artist_clean.as_deref(),
            Some(album_clean.as_deref().unwrap_or("")),
            None,
        ) {
            let _ = fs::remove_file(&temp);
            return Err(err);
        }
        bytes = match fs::read(&temp) {
            Ok(value) if !value.is_empty() => value,
            Ok(_) => {
                let _ = fs::remove_file(&temp);
                return Err("修改后的音频文件为空".into());
            }
            Err(err) => {
                let _ = fs::remove_file(&temp);
                return Err(format!("读取修改后的音频失败：{err}"));
            }
        };
        if let Some(task) = task {
            let _ = task.progress(None, "正在上传更新后的音频…").await;
        }
        let upload_result = baidu::save_file_remote_with_progress(
            &app,
            cfg,
            &rel,
            &temp,
            |received, total| {
                if let Some(task) = task {
                    let percent = if total > 0 {
                        Some(((received as f64 / total as f64) * 100.0).round().min(100.0) as u32)
                    } else {
                        None
                    };
                    return !task.report(percent, format!("已上传 {} / {}", received, total));
                }
                true
            },
        )
        .await;
        let _ = fs::remove_file(&temp);
        if let Err(err) = upload_result {
            return Err(err);
        }
    } else {
        warnings.push(format!(
            "当前音频格式（{}）暂不支持编辑标签，本次仅重命名文件",
            ext.to_uppercase()
        ));
    }

    let final_rel = if renamed {
        match baidu::baidu_rename(app.clone(), rel.clone(), next_filename.clone()).await {
            Ok(_) => new_rel.clone(),
            Err(err) => {
                if is_auth_error(&err) {
                    return Err(err);
                }
                return Err(format!("音频标签已处理，但重命名失败：{err}"));
            }
        }
    } else {
        rel.clone()
    };

    if renamed {
        let old_lrc = sidecar_rel(&rel, ".lrc");
        let new_lrc = sidecar_rel(&final_rel, ".lrc");
        if old_lrc != new_lrc {
            match baidu::stat_rel_entry(&app, &old_lrc).await {
                Ok(Some(_)) => {
                    let lrc_name = new_lrc
                        .rsplit('/')
                        .next()
                        .unwrap_or(new_lrc.as_str())
                        .to_string();
                    if let Err(err) =
                        baidu::baidu_rename(app.clone(), old_lrc.clone(), lrc_name).await
                    {
                        if is_auth_error(&err) {
                            return Err(err);
                        }
                        warnings.push(format!("歌词重命名失败：{err}"));
                    }
                }
                Ok(None) => {}
                Err(err) => warnings.push(format!("歌词重命名失败：{err}")),
            }
        }
    }

    let key = music_key_for_rel(&final_rel);
    let new_id = music_id_for_key(&key);
    let (size, mtime_secs) = match baidu::stat_rel_entry(&app, &final_rel).await {
        Ok(Some(entry)) => {
            let size = entry
                .get("size")
                .and_then(Value::as_u64)
                .unwrap_or(bytes.len() as u64);
            let mtime_ms = entry.get("mtime").and_then(Value::as_i64).unwrap_or(0);
            let mtime_secs = if mtime_ms > 0 {
                mtime_ms / 1000
            } else {
                now_millis() / 1000
            };
            (size, mtime_secs)
        }
        _ => (bytes.len() as u64, now_millis() / 1000),
    };
    let new_version = version_for("m", &key, size, mtime_secs);
    let dir = cache_dir(&app)?;
    if new_id != old_id {
        for other in AUDIO_EXTS {
            let path = dir.join(format!("{old_id}.{other}"));
            if path.is_file() {
                let _ = fs::remove_file(&path);
            }
        }
        for suffix in ["audio.json", "lrc", "lrc.json"] {
            let path = dir.join(format!("{old_id}.{suffix}"));
            if path.is_file() {
                let _ = fs::remove_file(&path);
            }
        }
    }
    let mut payload =
        write_audio_cache_after_edit(&app, &new_id, &final_rel, &ext, &bytes, &new_version)?;
    let fields = MetaFields {
        version: new_version.clone(),
        title: Some(title.clone()),
        artist: artist_clean.clone(),
        album: album_clean.clone(),
        duration,
        has_tags: tag_editable || old_has_tags,
        audio_quality: old_tags.as_ref().and_then(|meta| meta.audio_quality.clone()),
    };
    let mut music_index = load_music_index(&app);
    if final_rel != rel {
        music_index.metas.remove(&rel);
    }
    music_index.metas.insert(final_rel.clone(), fields);
    music_index.updated_at = now_millis();
    if let (Ok(raw), Ok(index_path)) = (serde_json::to_vec(&music_index), index_path(&app)) {
        let _ = write_atomic(&index_path, &raw);
    }
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("id".into(), json!(new_id));
        obj.insert("oldId".into(), json!(old_id));
        obj.insert("path".into(), json!(final_rel));
        obj.insert("filename".into(), json!(next_filename));
        obj.insert("title".into(), json!(title));
        obj.insert("artist".into(), json!(artist_clean));
        obj.insert("album".into(), json!(album_clean));
        obj.insert("duration".into(), json!(duration));
        obj.insert("version".into(), json!(new_version));
        obj.insert("hasTags".into(), json!(tag_editable || old_has_tags));
        obj.insert("renamed".into(), json!(renamed));
        obj.insert("tagsUpdated".into(), json!(tag_editable));
        obj.insert(
            "warning".into(),
            if warnings.is_empty() {
                Value::Null
            } else {
                json!(warnings.join("；"))
            },
        );
    }
    Ok(payload)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OrganizeCurrent {
    #[serde(default)]
    index: usize,
    #[serde(default)]
    title: String,
    #[serde(default)]
    stage: String,
    #[serde(default)]
    stage_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OrganizeItemResult {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    filename: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    actions: Vec<String>,
    #[serde(default)]
    warnings: Vec<String>,
    #[serde(default)]
    error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OrganizeSnapshot {
    #[serde(default)]
    running: bool,
    #[serde(default)]
    cancelled: bool,
    #[serde(default)]
    cancel_requested: bool,
    #[serde(default)]
    started_at: i64,
    #[serde(default)]
    finished_at: i64,
    #[serde(default)]
    total: usize,
    #[serde(default)]
    done: usize,
    #[serde(default)]
    success: usize,
    #[serde(default)]
    skipped: usize,
    #[serde(default)]
    failed: usize,
    #[serde(default)]
    current: Option<OrganizeCurrent>,
    #[serde(default)]
    items: Vec<OrganizeItemResult>,
    #[serde(default)]
    error: String,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    interrupted: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeOptions {
    #[serde(default)]
    track_id: Option<String>,
    #[serde(default)]
    overwrite_lyrics: Option<bool>,
    #[serde(default)]
    upgrade_quality: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OrganizeProgress {
    #[serde(default)]
    scope: String,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    total: usize,
    #[serde(default)]
    items: Vec<OrganizeItemResult>,
}

fn organize_state() -> &'static Mutex<OrganizeSnapshot> {
    static STATE: OnceLock<Mutex<OrganizeSnapshot>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(OrganizeSnapshot::default()))
}

fn organize_progress_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(store::app_data_dir(app)?.join("music-organize-progress.json"))
}

fn load_organize_progress(app: &AppHandle) -> Option<OrganizeProgress> {
    let path = organize_progress_path(app).ok()?;
    let raw = fs::read_to_string(path).ok()?;
    let progress = serde_json::from_str::<OrganizeProgress>(&raw).ok()?;
    if progress.items.is_empty() {
        None
    } else {
        Some(progress)
    }
}

fn save_organize_progress(app: &AppHandle, progress: &OrganizeProgress) {
    let Ok(path) = organize_progress_path(app) else {
        return;
    };
    let Ok(bytes) = serde_json::to_vec(progress) else {
        return;
    };
    let _ = write_atomic(&path, &bytes);
}

fn clear_organize_progress(app: &AppHandle) {
    if let Ok(path) = organize_progress_path(app) {
        let _ = fs::remove_file(path);
    }
}

fn organize_key(path: Option<&str>, id: Option<&str>) -> String {
    if let Some(path) = path.map(str::trim).filter(|value| !value.is_empty()) {
        return format!("path:{path}");
    }
    if let Some(id) = id.map(str::trim).filter(|value| !value.is_empty()) {
        return format!("id:{id}");
    }
    String::new()
}

fn organize_target_key(item: &Value) -> String {
    organize_key(
        item.get("path")
            .or_else(|| item.get("remotePath"))
            .and_then(Value::as_str),
        item.get("id").and_then(Value::as_str),
    )
}

fn organize_result_key(item: &OrganizeItemResult) -> String {
    organize_key(Some(item.path.as_str()), Some(item.id.as_str()))
}

fn organize_progress_snapshot(progress: OrganizeProgress) -> OrganizeSnapshot {
    let mut snapshot = OrganizeSnapshot {
        total: progress.total.max(progress.items.len()),
        done: progress.items.len(),
        items: progress.items,
        finished_at: progress.updated_at,
        scope: progress.scope,
        interrupted: true,
        ..OrganizeSnapshot::default()
    };
    for item in &snapshot.items {
        match item.status.as_str() {
            "success" => snapshot.success += 1,
            "skipped" => snapshot.skipped += 1,
            _ => snapshot.failed += 1,
        }
    }
    snapshot
}

fn update_organize_state<F>(app: &AppHandle, mutate: F) -> OrganizeSnapshot
where
    F: FnOnce(&mut OrganizeSnapshot),
{
    let snapshot = {
        let mut state = organize_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        mutate(&mut state);
        state.clone()
    };
    let _ = app.emit("music-organize-progress", &snapshot);
    snapshot
}

fn organize_cancel_requested() -> bool {
    organize_state()
        .lock()
        .map(|state| state.cancel_requested)
        .unwrap_or(false)
}

fn organize_stage(
    app: &AppHandle,
    index: usize,
    title: &str,
    stage: &str,
    stage_text: &str,
) {
    update_organize_state(app, |snapshot| {
        snapshot.current = Some(OrganizeCurrent {
            index,
            title: title.to_string(),
            stage: stage.to_string(),
            stage_text: stage_text.to_string(),
        });
    });
}

fn organize_quality_rank_from_label(value: &str) -> u8 {
    match value.trim().to_ascii_lowercase().as_str() {
        "hires" => 4,
        "lossless" => 3,
        "high" => 2,
        "standard" => 1,
        "low" => 0,
        _ => 0,
    }
}

fn organize_track_quality_rank(item: &Value) -> u8 {
    if let Some(tier) = item
        .get("audioQuality")
        .and_then(|quality| quality.get("tier"))
        .and_then(Value::as_str)
        .filter(|tier| !tier.trim().is_empty())
    {
        return organize_quality_rank_from_label(tier);
    }
    let format = item
        .get("format")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| item.get("filename").and_then(Value::as_str).map(extension_of))
        .unwrap_or_default();
    if is_lossless_audio_format(&format) {
        3
    } else {
        1
    }
}

fn organize_resolved_quality_rank(format: &str, bitrate: Option<u32>) -> u8 {
    if is_lossless_audio_format(format) {
        return 3;
    }
    match bitrate.unwrap_or(0) {
        value if value >= 192 => 2,
        value if value >= 96 => 1,
        _ => 0,
    }
}

fn organize_quality_label(format: &str, quality: Option<&Value>) -> String {
    let format_text = format.trim().to_ascii_uppercase();
    let Some(quality) = quality.and_then(Value::as_object) else {
        return if format_text.is_empty() {
            "未知音质".to_string()
        } else {
            format_text
        };
    };
    let tier = quality
        .get("tier")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let tier_text = match tier.to_ascii_lowercase().as_str() {
        "hires" => "Hi-Res",
        "lossless" => "无损",
        "high" => "高品质",
        "standard" => "标准",
        "low" => "低码率",
        _ => "",
    };
    let bitrate = quality
        .get("bitrate")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0);
    let mut parts: Vec<String> = Vec::new();
    if !format_text.is_empty() {
        parts.push(format_text);
    }
    if !tier_text.is_empty() {
        parts.push(tier_text.to_string());
    }
    if let Some(bitrate) = bitrate {
        parts.push(format!("{bitrate}kbps"));
    }
    if parts.is_empty() {
        "未知音质".to_string()
    } else {
        parts.join(" · ")
    }
}

fn organize_track_quality_label(item: &Value) -> String {
    let format = item
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("");
    organize_quality_label(format, item.get("audioQuality"))
}

fn organize_update_track(track: &mut Value, saved: &Value) {
    let Some(saved_obj) = saved.as_object() else {
        return;
    };
    let Some(obj) = track.as_object_mut() else {
        return;
    };
    for key in [
        "id",
        "path",
        "version",
        "format",
        "filename",
        "title",
        "artist",
        "album",
        "duration",
        "hasTags",
        "audioQuality",
        "lrcPath",
        "hasLrc",
    ] {
        if let Some(value) = saved_obj.get(key) {
            obj.insert(key.to_string(), value.clone());
        }
    }
    if let Some(path) = saved_obj.get("path").and_then(Value::as_str) {
        obj.insert("remotePath".to_string(), json!(path));
    }
}

fn organize_result_text(track: &Value, fallback_title: &str) -> (String, String, String) {
    let title = track
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or(fallback_title)
        .to_string();
    let filename = track
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let path = track
        .get("path")
        .or_else(|| track.get("remotePath"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    (title, filename, path)
}

async fn organize_one_track(
    app: &AppHandle,
    cfg: &store::AppConfig,
    index: usize,
    item: &Value,
    options: &OrganizeOptions,
) -> Result<OrganizeItemResult, String> {
    let origin_title = auto_failure_title(item);
    let mut track = item.clone();
    let mut actions: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();

    organize_stage(app, index, &origin_title, "metadata", "正在识别歌曲信息与标签");
    let original_id = item
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let original_path = item_audio_path(item);
    let original_version = item
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let original_format = item
        .get("format")
        .and_then(Value::as_str)
        .map(str::to_string);

    let preview = match preview_fix_name_impl(
        app.clone(),
        cfg,
        &original_id,
        &original_path,
        &original_version,
        original_format.as_deref(),
    )
    .await
    {
        Ok(value) => Some(value),
        Err(err) => {
            if is_auth_error(&err) {
                return Err(err);
            }
            errors.push(format!("识别歌曲信息失败：{err}"));
            None
        }
    };

    if let Some(preview) = preview {
        let changed = preview
            .get("changed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let reliable = preview
            .get("reliable")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if changed && !reliable {
            warnings.push("未找到可靠的歌曲信息，保留现有歌名、标签与文件名".into());
        } else if changed {
            organize_stage(app, index, &origin_title, "apply", "正在更新音频标签与文件名");
            let title = preview
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let artist = preview
                .get("artist")
                .and_then(Value::as_str)
                .filter(|text| !text.trim().is_empty())
                .map(str::to_string);
            let album = preview
                .get("album")
                .and_then(Value::as_str)
                .filter(|text| !text.trim().is_empty())
                .map(str::to_string);
            match apply_fix_impl(
                app.clone(),
                cfg,
                &original_id,
                &original_path,
                &original_version,
                original_format.as_deref(),
                &title,
                artist.as_deref(),
                album.as_deref(),
                None,
            )
            .await
            {
                Ok(saved) => {
                    let renamed = saved
                        .get("renamed")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if renamed {
                        let next_name = saved
                            .get("filename")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        actions.push(format!("重命名为 {next_name}"));
                    }
                    let tags_changed = preview
                        .get("tagsChanged")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                        || saved
                            .get("tagsUpdated")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                    if tags_changed {
                        let info_title = saved
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or(&title);
                        let info_artist = saved
                            .get("artist")
                            .and_then(Value::as_str)
                            .filter(|text| !text.trim().is_empty());
                        let info_album = saved
                            .get("album")
                            .and_then(Value::as_str)
                            .filter(|text| !text.trim().is_empty());
                        let mut parts = vec![info_title.to_string()];
                        if let Some(artist) = info_artist {
                            parts.push(artist.to_string());
                        }
                        if let Some(album) = info_album {
                            parts.push(album.to_string());
                        }
                        actions.push(format!("更新歌曲信息：{}", parts.join(" · ")));
                    }
                    if let Some(warning) = saved
                        .get("warning")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                    {
                        warnings.push(warning.to_string());
                    }
                    organize_update_track(&mut track, &saved);
                }
                Err(err) => {
                    if is_auth_error(&err) {
                        return Err(err);
                    }
                    errors.push(format!("更新歌曲信息或标签失败：{err}"));
                }
            }
        }
    }

    let current_title = track
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or(&origin_title)
        .to_string();
    let current_artist = track
        .get("artist")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let current_album = track
        .get("album")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let current_duration = track.get("duration").and_then(Value::as_i64);
    let current_path = track
        .get("path")
        .or_else(|| track.get("remotePath"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let overwrite_lyrics = options.overwrite_lyrics.unwrap_or(false);

    if current_path.is_empty() {
        errors.push("音乐文件缺少网盘路径".into());
    } else {
        organize_stage(app, index, &current_title, "lyrics", "正在匹配歌词");
        let has_lrc = item
            .get("hasLrc")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if has_lrc && !overwrite_lyrics {
            /* 已有歌词且未要求覆盖时保留原歌词 */
        } else {
            match music_online::search_lyrics(
                &current_title,
                current_artist.as_deref(),
                current_duration,
            )
            .await
            {
                Ok(Some(found)) => {
                    let lyrics = found.lyrics.unwrap_or_default().trim().to_string();
                    if lyrics.is_empty() {
                        warnings.push("未找到匹配的歌词".into());
                    } else {
                        let lrc_rel = sidecar_rel(&current_path, ".lrc");
                        match baidu::save_bytes_remote(app, cfg, &lrc_rel, lyrics.as_bytes()).await {
                            Ok(()) => {
                                actions.push(if has_lrc {
                                    "已更新歌词".to_string()
                                } else {
                                    "已补全歌词".to_string()
                                });
                                if let Some(obj) = track.as_object_mut() {
                                    obj.insert("hasLrc".to_string(), json!(true));
                                    obj.insert("lrcPath".to_string(), json!(lrc_rel));
                                }
                            }
                            Err(err) => {
                                if is_auth_error(&err) {
                                    return Err(err);
                                }
                                errors.push(format!("保存歌词失败：{err}"));
                            }
                        }
                    }
                }
                Ok(None) => {
                    warnings.push("未找到匹配的歌词".into());
                }
                Err(err) => {
                    errors.push(format!("匹配歌词失败：{err}"));
                }
            }
        }

        if options.upgrade_quality.unwrap_or(true) {
            let current_rank = organize_track_quality_rank(&track);
            if current_rank < 3 {
                organize_stage(app, index, &current_title, "quality", "正在寻找并升级更高音质");
                let keyword = match current_artist.as_deref() {
                    Some(artist) => format!("{current_title} {artist}"),
                    None => current_title.clone(),
                };
                match music_online::search_songs(
                    &keyword,
                    "",
                    5,
                    Some(&current_title),
                    current_artist.as_deref(),
                )
                .await
                {
                    Ok(result) => {
                        let threshold = if current_artist.is_some() { 145.0 } else { 95.0 };
                        let mut candidates: Vec<music_online::OnlineSong> = result
                            .items
                            .into_iter()
                            .filter(|song| {
                                music_online::score_candidate(
                                    &current_title,
                                    current_artist.as_deref(),
                                    current_duration,
                                    &song.title,
                                    song.artist.as_deref(),
                                    song.duration,
                                    false,
                                    false,
                                ) >= threshold
                            })
                            .collect();
                        candidates.sort_by(|a, b| {
                            let hint = |song: &music_online::OnlineSong| -> u8 {
                                let text = song
                                    .quality
                                    .as_deref()
                                    .unwrap_or("")
                                    .to_ascii_lowercase();
                                if text.contains("无损")
                                    || text.contains("flac")
                                    || text.contains("sq")
                                    || text.contains("母带")
                                {
                                    2
                                } else if text.contains("320") || text.contains("高") {
                                    1
                                } else {
                                    0
                                }
                            };
                            hint(b)
                                .cmp(&hint(a))
                                .then_with(|| {
                                    let score_a = music_online::score_candidate(
                                        &current_title,
                                        current_artist.as_deref(),
                                        current_duration,
                                        &a.title,
                                        a.artist.as_deref(),
                                        a.duration,
                                        false,
                                        false,
                                    );
                                    let score_b = music_online::score_candidate(
                                        &current_title,
                                        current_artist.as_deref(),
                                        current_duration,
                                        &b.title,
                                        b.artist.as_deref(),
                                        b.duration,
                                        false,
                                        false,
                                    );
                                    score_b
                                        .partial_cmp(&score_a)
                                        .unwrap_or(std::cmp::Ordering::Equal)
                                })
                        });
                        let mut upgraded = false;
                        let mut quality_note = String::new();
                        for song in candidates.into_iter().take(3) {
                            if let Some(message) =
                                music_online::source_cooldown_message(&song.source)
                            {
                                if quality_note.is_empty() {
                                    quality_note = format!("解析在线音质失败：{message}");
                                }
                                continue;
                            }
                            match music_online::resolve_audio(&song.source, &song.id, "lossless")
                                .await
                            {
                                Ok(resolved) => {
                                    let next_rank = organize_resolved_quality_rank(
                                        &resolved.format,
                                        resolved.bitrate,
                                    );
                                    if next_rank <= current_rank {
                                        quality_note = "在线来源未提供更高音质".into();
                                        continue;
                                    }
                                    let before = organize_track_quality_label(&track);
                                    let replace_title = clean_meta_text_str(&song.title)
                                        .unwrap_or_else(|| current_title.clone());
                                    let replace_artist = song
                                        .artist
                                        .as_deref()
                                        .and_then(clean_meta_text_str)
                                        .or_else(|| current_artist.clone());
                                    let replace_album = song
                                        .album
                                        .as_deref()
                                        .and_then(clean_meta_text_str)
                                        .or_else(|| current_album.clone());
                                    let old_id = track
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                    let old_path = track
                                        .get("path")
                                        .or_else(|| track.get("remotePath"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                    let old_version = track
                                        .get("version")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                    let old_format = track
                                        .get("format")
                                        .and_then(Value::as_str)
                                        .map(str::to_string);
                                    match music_online_replace(
                                        app.clone(),
                                        old_id,
                                        old_path,
                                        old_version,
                                        old_format,
                                        song.source.clone(),
                                        song.id.clone(),
                                        Some(replace_title),
                                        replace_artist,
                                        replace_album,
                                        Some("lossless".into()),
                                    )
                                    .await
                                    {
                                        Ok(saved) => {
                                            let new_format = saved
                                                .get("format")
                                                .and_then(Value::as_str)
                                                .unwrap_or(&resolved.format)
                                                .to_string();
                                            let after = organize_quality_label(
                                                &new_format,
                                                saved.get("audioQuality"),
                                            );
                                            let saved_title = saved
                                                .get("title")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|text| !text.is_empty())
                                                .map(str::to_string);
                                            let saved_artist = saved
                                                .get("artist")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|text| !text.is_empty())
                                                .map(str::to_string);
                                            let saved_album = saved
                                                .get("album")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|text| !text.is_empty())
                                                .map(str::to_string);
                                            let tags_changed = saved_title.as_deref()
                                                != Some(current_title.as_str())
                                                || saved_artist != current_artist
                                                || saved_album != current_album;
                                            let renamed = saved
                                                .get("renamed")
                                                .and_then(Value::as_bool)
                                                .unwrap_or(false);
                                            organize_update_track(&mut track, &saved);
                                            if let Some(warning) = saved
                                                .get("warning")
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|text| !text.is_empty())
                                            {
                                                warnings.push(warning.to_string());
                                            }
                                            actions.push(format!("音质升级：{before} → {after}"));
                                            if renamed {
                                                if let Some(filename) = saved
                                                    .get("filename")
                                                    .and_then(Value::as_str)
                                                    .filter(|text| !text.trim().is_empty())
                                                {
                                                    actions.push(format!("重命名为 {filename}"));
                                                }
                                            }
                                            if tags_changed {
                                                let mut parts = vec![saved_title
                                                    .unwrap_or_else(|| current_title.clone())];
                                                if let Some(artist) = saved_artist {
                                                    parts.push(artist);
                                                }
                                                if let Some(album) = saved_album {
                                                    parts.push(album);
                                                }
                                                actions.push(format!(
                                                    "更新歌曲信息：{}",
                                                    parts.join(" · ")
                                                ));
                                            }
                                            upgraded = true;
                                            break;
                                        }
                                        Err(err) => {
                                            if is_auth_error(&err) {
                                                return Err(err);
                                            }
                                            quality_note = format!("音质升级失败：{err}");
                                        }
                                    }
                                }
                                Err(err) => {
                                    let next_note = format!("解析在线音质失败：{err}");
                                    if quality_note.is_empty()
                                        || music_online::source_is_cooling_down(&song.source)
                                        || !quality_note.contains("风控")
                                    {
                                        quality_note = next_note;
                                    }
                                }
                            }
                        }
                        if !upgraded && !quality_note.is_empty() {
                            warnings.push(quality_note);
                        }
                    }
                    Err(err) => warnings.push(format!("在线音质搜索失败：{err}")),
                }
            }
        }
    }

    let (final_title, filename, path) = organize_result_text(&track, &origin_title);
    let status = if !actions.is_empty() {
        "success"
    } else if !errors.is_empty() {
        "failed"
    } else {
        "skipped"
    };
    let error = if status == "failed" {
        errors.join("；")
    } else {
        String::new()
    };
    if status != "failed" && !errors.is_empty() {
        warnings.extend(errors);
    }
    let final_id = track
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&original_id)
        .to_string();
    Ok(OrganizeItemResult {
        id: final_id,
        title: final_title,
        filename,
        path,
        status: status.to_string(),
        actions,
        warnings,
        error,
    })
}

async fn run_ai_organize_impl(
    app: &AppHandle,
    options: &OrganizeOptions,
    task: &BackgroundTask,
) -> Result<bool, String> {
    let cfg = baidu::ensure_config(app, false)?;
    let _ = task.progress(Some(0), "正在扫描曲库…").await;
    let listed = music_list_core(app.clone()).await?;
    let all = listed.as_array().cloned().unwrap_or_default();
    let target_id = options
        .track_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let all_scope = target_id.is_none();
    let targets: Vec<Value> = if let Some(target_id) = target_id {
        let found = all
            .into_iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(target_id))
            .ok_or_else(|| "音乐不存在".to_string())?;
        vec![found]
    } else {
        if all.is_empty() {
            return Err("未找到要处理的音乐".into());
        }
        all
    };
    let total = targets.len();
    let target_keys: HashSet<String> = if all_scope {
        targets
            .iter()
            .map(organize_target_key)
            .filter(|key| !key.is_empty())
            .collect()
    } else {
        HashSet::new()
    };
    let mut resumed_items: Vec<OrganizeItemResult> = Vec::new();
    let mut completed_keys: HashSet<String> = HashSet::new();
    if all_scope {
        if let Some(progress) =
            load_organize_progress(app).filter(|item| item.scope.is_empty() || item.scope == "all")
        {
            for item in progress.items {
                let key = organize_result_key(&item);
                if !key.is_empty() && target_keys.contains(&key) && completed_keys.insert(key) {
                    resumed_items.push(item);
                }
            }
        }
    }
    let mut persisted_items = resumed_items.clone();
    let initial_success = resumed_items
        .iter()
        .filter(|item| item.status == "success")
        .count();
    let initial_skipped = resumed_items
        .iter()
        .filter(|item| item.status == "skipped")
        .count();
    let initial_failed = resumed_items.len().saturating_sub(initial_success + initial_skipped);
    update_organize_state(app, |snapshot| {
        snapshot.total = total;
        snapshot.done = resumed_items.len();
        snapshot.success = initial_success;
        snapshot.skipped = initial_skipped;
        snapshot.failed = initial_failed;
        snapshot.items = resumed_items;
    });
    let mut cancelled = false;
    for (index, item) in targets.iter().enumerate() {
        let target_key = organize_target_key(item);
        if !target_key.is_empty() && completed_keys.contains(&target_key) {
            continue;
        }
        if task.is_cancelled() && !organize_cancel_requested() {
            update_organize_state(app, |snapshot| {
                snapshot.cancel_requested = true;
            });
        }
        if organize_cancel_requested() {
            cancelled = true;
            break;
        }
        let display_title = auto_failure_title(item);
        let percent = if total > 0 {
            Some(((index as f64 / total as f64) * 100.0).round().min(100.0) as u32)
        } else {
            None
        };
        if task
            .progress(
                percent,
                &format!("正在整理 {}（{}/{}）", display_title, index + 1, total),
            )
            .await
        {
            update_organize_state(app, |snapshot| {
                snapshot.cancel_requested = true;
            });
            cancelled = true;
            break;
        }
        organize_stage(app, index, &display_title, "prepare", "正在准备处理");
        let result = organize_one_track(app, &cfg, index, item, options).await;
        match result {
            Ok(outcome) => {
                let status = outcome.status.clone();
                let item_key = organize_result_key(&outcome);
                let completed_key = if target_key.is_empty() {
                    item_key
                } else {
                    target_key
                };
                if all_scope {
                    persisted_items.push(outcome.clone());
                    save_organize_progress(
                        app,
                        &OrganizeProgress {
                            scope: "all".into(),
                            updated_at: now_millis(),
                            total,
                            items: persisted_items.clone(),
                        },
                    );
                    if !completed_key.is_empty() {
                        completed_keys.insert(completed_key);
                    }
                }
                update_organize_state(app, |snapshot| {
                    if status == "success" {
                        snapshot.success += 1;
                    } else if status == "skipped" {
                        snapshot.skipped += 1;
                    } else {
                        snapshot.failed += 1;
                    }
                    snapshot.done += 1;
                    snapshot.items.push(outcome);
                });
            }
            Err(err) => {
                return Err(err);
            }
        }
    }
    if all_scope && !cancelled {
        clear_organize_progress(app);
    }
    update_organize_state(app, |snapshot| {
        snapshot.running = false;
        snapshot.cancelled = cancelled;
        snapshot.cancel_requested = false;
        snapshot.finished_at = now_millis();
        snapshot.current = None;
    });
    Ok(!cancelled)
}

async fn run_ai_organize_task(app: AppHandle, options: OrganizeOptions) {
    let single = options
        .track_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty());
    let task = BackgroundTask::start(
        "music-organize",
        if single { "AI 整理音乐" } else { "AI 整理全部音乐" },
        "正在准备整理…",
        Some(0),
    )
    .await;
    match run_ai_organize_impl(&app, &options, &task).await {
        Ok(complete) => {
            if complete {
                task.finish(true, "AI 整理完成").await;
            } else {
                task.finish(false, "已取消 AI 整理").await;
            }
        }
        Err(err) => {
            update_organize_state(&app, |snapshot| {
                snapshot.running = false;
                snapshot.finished_at = now_millis();
                snapshot.current = None;
                snapshot.error = err.clone();
            });
            task.finish(false, &err).await;
        }
    }
}

#[tauri::command]
pub async fn music_ai_organize_start(
    app: AppHandle,
    options: Option<OrganizeOptions>,
) -> Result<Value, String> {
    let options = options.unwrap_or_default();
    let scope = if options
        .track_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty())
    {
        "single"
    } else {
        "all"
    };
    let snapshot = {
        let mut state = organize_state()
            .lock()
            .map_err(|_| "读取 AI 整理状态失败".to_string())?;
        if state.running {
            return Err("已有 AI 整理任务正在运行".into());
        }
        *state = OrganizeSnapshot {
            running: true,
            started_at: now_millis(),
            scope: scope.to_string(),
            ..OrganizeSnapshot::default()
        };
        state.clone()
    };
    let _ = app.emit("music-organize-progress", &snapshot);
    tauri::async_runtime::spawn(run_ai_organize_task(app, options));
    serde_json::to_value(snapshot).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn music_ai_organize_status(app: AppHandle) -> Result<Value, String> {
    let snapshot = {
        let current = organize_state()
            .lock()
            .map_err(|_| "读取 AI 整理状态失败".to_string())?
            .clone();
        if current.running
            || current.finished_at > 0
            || !current.error.is_empty()
            || !current.items.is_empty()
        {
            current
        } else {
            load_organize_progress(&app)
                .map(organize_progress_snapshot)
                .unwrap_or(current)
        }
    };
    serde_json::to_value(snapshot).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn music_ai_organize_cancel(app: AppHandle) -> Result<Value, String> {
    let snapshot = update_organize_state(&app, |snapshot| {
        if snapshot.running {
            snapshot.cancel_requested = true;
        }
    });
    serde_json::to_value(snapshot).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn music_get_tags(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
) -> Result<Value, String> {
    let (id, ext) = validate_track_request(&id, &path, &version, format.as_deref())?;
    if !tag_editable_ext(&ext) {
        return Err(tag_unsupported_message(&ext));
    }
    let (rel, _) = validate_music_path(&path)?;
    let version = version.trim().to_string();
    let cfg = baidu::ensure_config(&app, false)?;
    let audio_path = ensure_audio_cache_file(&app, &cfg, &id, &rel, &version, &ext).await?;
    let tags = match read_audio_tag_fields(&audio_path) {
        Ok(value) => value,
        Err(err) => return Err(format!("读取音频标签失败：{err}")),
    };
    let mut payload = cache_response(&app, &id, &version, &ext, false, None);
    if let (Some(obj), Some(tags)) = (payload.as_object_mut(), tags.as_object()) {
        for (key, value) in tags {
            obj.insert(key.clone(), value.clone());
        }
    }
    Ok(payload)
}

#[tauri::command]
pub async fn music_update_tags(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
    title: String,
    artist: Option<String>,
    album: Option<String>,
) -> Result<Value, String> {
    let (id, ext) = validate_track_request(&id, &path, &version, format.as_deref())?;
    if !tag_editable_ext(&ext) {
        return Err(tag_unsupported_message(&ext));
    }
    let title = clean_meta_text_str(&title).ok_or_else(|| "歌名不能为空".to_string())?;
    let artist_value = artist.unwrap_or_default();
    let artist_clean = clean_meta_text_str(&artist_value);
    let album_value = album.unwrap_or_default();
    let album_clean = clean_meta_text_str(&album_value);
    let (rel, _) = validate_music_path(&path)?;
    let version = version.trim().to_string();
    let cfg = baidu::ensure_config(&app, false)?;
    let task = BackgroundTask::start(
        "music-tags",
        &format!("更新音乐标签 {}", title.trim()),
        "正在准备音频…",
        None,
    )
    .await;
    let result: Result<Value, String> = async {
        if task.progress(Some(0), "正在准备音频文件…").await {
            return Err("已取消操作".into());
        }
        let cache_path = ensure_audio_cache_file(&app, &cfg, &id, &rel, &version, &ext).await?;
        let dir = cache_dir(&app)?;
        let temp = dir.join(format!(".{id}.{ext}.edit-{}", now_nanos()));
        fs::copy(&cache_path, &temp).map_err(|e| format!("准备音频文件失败：{e}"))?;
        if let Err(err) = write_audio_tags(
            &temp,
            &title,
            Some(artist_clean.as_deref().unwrap_or("")),
            Some(album_clean.as_deref().unwrap_or("")),
            None,
        ) {
            let _ = fs::remove_file(&temp);
            return Err(err);
        }
        let bytes = match fs::read(&temp) {
            Ok(bytes) if !bytes.is_empty() => bytes,
            Ok(_) => {
                let _ = fs::remove_file(&temp);
                return Err("修改后的音频文件为空".into());
            }
            Err(err) => {
                let _ = fs::remove_file(&temp);
                return Err(format!("读取修改后的音频失败：{err}"));
            }
        };
        if task.progress(None, "正在上传更新后的音频…").await {
            let _ = fs::remove_file(&temp);
            return Err("已取消操作".into());
        }
        let upload_result = baidu::save_file_remote_with_progress(
            &app,
            &cfg,
            &rel,
            &temp,
            |received, total| {
                let percent = if total > 0 {
                    Some(((received as f64 / total as f64) * 100.0).round().min(100.0) as u32)
                } else {
                    None
                };
                !task.report(percent, format!("已上传 {} / {}", received, total))
            },
        )
        .await;
        if let Err(err) = upload_result {
            let _ = fs::remove_file(&temp);
            return Err(err);
        }
        let (size, mtime_secs) = match baidu::stat_rel_entry(&app, &rel).await {
            Ok(Some(entry)) => {
                let size = entry
                    .get("size")
                    .and_then(Value::as_u64)
                    .unwrap_or(bytes.len() as u64);
                let mtime_ms = entry.get("mtime").and_then(Value::as_i64).unwrap_or(0);
                let mtime_secs = if mtime_ms > 0 {
                    mtime_ms / 1000
                } else {
                    now_millis() / 1000
                };
                (size, mtime_secs)
            }
            _ => (bytes.len() as u64, now_millis() / 1000),
        };
        let key = music_key_for_rel(&rel);
        let next_version = version_for("m", &key, size, mtime_secs);
        let fields = meta_fields_from_audio(&temp, &next_version).unwrap_or_else(|| MetaFields {
            version: next_version.clone(),
            title: clean_meta_text_str(&title),
            artist: artist_clean.clone(),
            album: album_clean.clone(),
            duration: None,
            has_tags: true,
            audio_quality: None,
        });
        let _ = fs::remove_file(&temp);
        let mut payload = write_audio_cache_after_edit(&app, &id, &rel, &ext, &bytes, &next_version)?;
        record_music_meta(&app, &rel, fields.clone());
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("id".into(), json!(id));
            obj.insert("path".into(), json!(rel));
            obj.insert("version".into(), json!(next_version));
            obj.insert("title".into(), json!(fields.title));
            obj.insert("artist".into(), json!(fields.artist));
            obj.insert("album".into(), json!(fields.album));
            obj.insert("duration".into(), json!(fields.duration));
            obj.insert("hasTags".into(), json!(fields.has_tags));
            if let Some(quality) = fields.audio_quality.clone() {
                obj.insert("audioQuality".into(), json!(quality));
            }
        }
        Ok(payload)
    }
    .await;
    match result {
        Ok(value) => {
            task.finish(true, "音乐标签已更新").await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

fn normalize_online_quality(value: Option<&str>) -> &'static str {
    match value.unwrap_or("lossless").trim().to_ascii_lowercase().as_str() {
        "standard" | "128" | "low" => "standard",
        "lossless" | "flac" | "sq" => "lossless",
        _ => "high",
    }
}

fn normalize_online_folder(folder: Option<&str>) -> Result<String, String> {
    let raw = folder.unwrap_or("").trim().replace('\\', "/");
    let trimmed = raw.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let rel = baidu::normalize_rel(trimmed, false)?;
    if rel.split('/').any(|segment| segment.starts_with('.')) {
        return Err("不支持下载到隐藏文件夹".into());
    }
    Ok(rel)
}

fn fit_music_filename(filename: &str, max_stem_chars: usize) -> String {
    let raw = filename.trim();
    let ext = extension_of(raw);
    let stem_raw = if ext.is_empty() {
        raw.to_string()
    } else {
        raw.strip_suffix(&format!(".{ext}"))
            .unwrap_or(raw)
            .to_string()
    };
    let mut stem: String = stem_raw.chars().take(max_stem_chars).collect();
    stem = stem.trim().trim_end_matches(['.', ' ']).to_string();
    if stem.is_empty() {
        stem = "未命名音乐".to_string();
    }
    if ext.is_empty() {
        stem
    } else {
        format!("{stem}.{ext}")
    }
}

fn numbered_music_filename(filename: &str, index: usize) -> String {
    let raw = filename.trim();
    if index <= 1 {
        return raw.to_string();
    }
    let ext = extension_of(raw);
    let stem = if ext.is_empty() {
        raw.to_string()
    } else {
        raw.strip_suffix(&format!(".{ext}"))
            .unwrap_or(raw)
            .to_string()
    };
    if ext.is_empty() {
        format!("{stem} ({index})")
    } else {
        format!("{stem} ({index}).{ext}")
    }
}

fn remove_music_meta(app: &AppHandle, rel: &str) {
    let mut music_index = load_music_index(app);
    if music_index.metas.remove(rel).is_some() {
        music_index.updated_at = now_millis();
        if let (Ok(raw), Ok(path)) = (serde_json::to_vec(&music_index), index_path(app)) {
            let _ = write_atomic(&path, &raw);
        }
    }
}

fn save_music_index(app: &AppHandle, music_index: &MusicIndex) {
    if let (Ok(raw), Ok(path)) = (serde_json::to_vec(music_index), index_path(app)) {
        let _ = write_atomic(&path, &raw);
    }
}

fn music_version_from_entry(rel: &str, entry: &Value) -> Option<String> {
    let size = entry.get("size").and_then(Value::as_u64)?;
    let mtime_ms = entry.get("mtime").and_then(Value::as_i64)?;
    if mtime_ms <= 0 {
        return None;
    }
    Some(version_for(
        "m",
        &music_key_for_rel(rel),
        size,
        mtime_ms / 1000,
    ))
}

/// 网盘侧重命名/移动后同步曲库索引与本机缓存：迁移或清理旧路径元数据，清理旧缓存。
pub(crate) fn music_sync_remote_rename(
    app: &AppHandle,
    old_rel: &str,
    new_rel: &str,
    new_entry: Option<&Value>,
) {
    let old_rel = old_rel.trim().trim_start_matches('/');
    let new_rel = new_rel.trim().trim_start_matches('/');
    if old_rel == new_rel {
        return;
    }
    let old_is_music = is_music_rel(old_rel);
    let new_is_music = is_music_rel(new_rel);
    if !old_is_music && !new_is_music {
        return;
    }
    let mut music_index = load_music_index(app);
    let mut changed = false;
    let mut old_meta = None;
    if old_is_music {
        remove_cached_track_files(app, &music_id_for_key(&music_key_for_rel(old_rel)));
        let existing: Vec<String> = music_index.metas.keys().cloned().collect();
        for key in existing {
            let is_exact = key == old_rel;
            let is_child = key.starts_with(&format!("{old_rel}/"));
            if !is_exact && !is_child {
                continue;
            }
            if let Some(meta) = music_index.metas.remove(&key) {
                changed = true;
                if is_exact {
                    old_meta = Some(meta);
                } else {
                    remove_cached_track_files(app, &music_id_for_key(&music_key_for_rel(&key)));
                }
            }
        }
    }
    if new_is_music {
        remove_cached_track_files(app, &music_id_for_key(&music_key_for_rel(new_rel)));
        let existing: Vec<String> = music_index.metas.keys().cloned().collect();
        for key in existing {
            if key == new_rel || key.starts_with(&format!("{new_rel}/")) {
                if music_index.metas.remove(&key).is_some() {
                    changed = true;
                    remove_cached_track_files(
                        app,
                        &music_id_for_key(&music_key_for_rel(&key)),
                    );
                }
            }
        }
        if let Some(mut meta) = old_meta {
            if let Some(version) = new_entry.and_then(|entry| music_version_from_entry(new_rel, entry)) {
                meta.version = version;
                music_index.metas.insert(new_rel.to_string(), meta);
                changed = true;
            }
        }
    }
    if changed {
        music_index.updated_at = now_millis();
        save_music_index(app, &music_index);
    }
}

/// 网盘侧删除（文件或目录）后清理曲库索引条目与对应本机缓存。
pub(crate) fn music_forget_remote_paths(app: &AppHandle, paths: &[String]) {
    let targets: Vec<String> = paths
        .iter()
        .map(|path| path.trim().trim_start_matches('/').to_string())
        .filter(|path| is_music_rel(path))
        .collect();
    if targets.is_empty() {
        return;
    }
    let mut music_index = load_music_index(app);
    let mut changed = false;
    let existing: Vec<String> = music_index.metas.keys().cloned().collect();
    for key in existing {
        let matched = targets
            .iter()
            .any(|target| key == *target || key.starts_with(&format!("{target}/")));
        if matched {
            music_index.metas.remove(&key);
            changed = true;
            remove_cached_track_files(app, &music_id_for_key(&music_key_for_rel(&key)));
        }
    }
    for target in &targets {
        remove_cached_track_files(app, &music_id_for_key(&music_key_for_rel(target)));
    }
    if changed {
        music_index.updated_at = now_millis();
        save_music_index(app, &music_index);
    }
}

struct PreparedOnlineAudio {
    temp_path: PathBuf,
    size: u64,
    ext: String,
    duration: Option<i64>,
    resolved: music_online::ResolvedAudio,
    tags_written: bool,
    quality: Option<AudioQualityInfo>,
}

impl Drop for PreparedOnlineAudio {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.temp_path);
    }
}

async fn prepare_online_audio(
    app: &AppHandle,
    task: &BackgroundTask,
    source: &str,
    online_id: &str,
    quality: &str,
    title: &str,
    artist: Option<&str>,
    album: Option<&str>,
) -> Result<PreparedOnlineAudio, String> {
    let _ = app.emit(
        "music-online-progress",
        json!({"phase": "resolving"}),
    );
    if task.progress(Some(0), "正在解析在线音源…").await {
        return Err("已取消下载".into());
    }
    let resolved = music_online::resolve_audio(source, online_id, quality).await?;
    let ext = resolved.format.trim().to_ascii_lowercase();
    if !is_audio_ext(&ext) {
        return Err(format!(
            "暂不支持下载 {} 格式音频",
            ext.to_uppercase()
        ));
    }
    let dir = cache_dir(app)?;
    let temp = dir.join(format!(
        ".online-{}-{}.{}",
        now_millis(),
        now_nanos(),
        ext
    ));
    if task.progress(Some(0), "正在下载音频…").await {
        return Err("已取消下载".into());
    }
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut last_total: Option<u64> = None;
    let result = music_online::download_audio(
        source,
        &resolved.url,
        &temp,
        |received, total| {
            if total.is_some() {
                last_total = total;
            }
            let now = Instant::now();
            if now.duration_since(last_emit).as_millis() >= 150 {
                last_emit = now;
                let known_total = total.or(last_total);
                let percent = known_total
                    .filter(|value| *value > 0)
                    .map(|value| ((received as f64 / value as f64) * 100.0).round().min(100.0) as u32);
                let _ = app.emit(
                    "music-online-progress",
                    json!({
                        "phase": "download",
                        "received": received,
                        "total": known_total,
                        "percent": percent,
                        "source": source,
                    }),
                );
                let message = match known_total {
                    Some(value) if value > 0 => format!("已下载 {} / {}", received, value),
                    _ => format!("已下载 {}", received),
                };
                if task.report(percent, message) {
                    return false;
                }
            }
            true
        },
    )
    .await;
    if let Err(err) = result {
        let _ = fs::remove_file(&temp);
        return Err(err);
    }
    let size = fs::metadata(&temp)
        .map_err(|err| format!("读取下载的音频失败：{err}"))?
        .len();
    if size == 0 {
        let _ = fs::remove_file(&temp);
        return Err("下载的音频文件为空".into());
    }
    if task.progress(Some(100), "正在写入音频标签…").await {
        let _ = fs::remove_file(&temp);
        return Err("已取消下载".into());
    }
    let probe = match meta_fields_from_audio(&temp, "online-probe") {
        Some(meta) => meta,
        None => {
            let _ = fs::remove_file(&temp);
            return Err("下载的文件不是有效音频文件".into());
        }
    };
    let title_clean = clean_meta_text_str(title).unwrap_or_else(|| "未命名音乐".to_string());
    let artist_clean = artist.and_then(clean_meta_text_str);
    let album_clean = album.and_then(clean_meta_text_str);
    let tag_editable = tag_editable_ext(&ext);
    if tag_editable {
        if let Err(err) = write_audio_tags(
            &temp,
            &title_clean,
            artist_clean.as_deref(),
            album_clean.as_deref(),
            None,
        ) {
            let _ = fs::remove_file(&temp);
            return Err(format!("写入音频标签失败：{err}"));
        }
    }
    Ok(PreparedOnlineAudio {
        temp_path: temp,
        size,
        ext,
        duration: probe.duration,
        resolved,
        tags_written: tag_editable,
        quality: probe.audio_quality,
    })
}

async fn unique_music_rel(
    app: &AppHandle,
    folder: &str,
    base_filename: &str,
) -> Result<String, String> {
    for index in 1..=50 {
        let name = numbered_music_filename(base_filename, index);
        let name = baidu::validate_name(&fit_music_filename(&name, 140))?;
        let rel = if folder.is_empty() {
            format!("{MUSIC_DIR}/{name}")
        } else {
            format!("{MUSIC_DIR}/{folder}/{name}")
        };
        if baidu::stat_rel_entry(app, &rel).await?.is_none() {
            return Ok(rel);
        }
    }
    Err("目标目录中同名文件过多，无法生成新文件名".into())
}

async fn save_online_audio(
    app: &AppHandle,
    task: &BackgroundTask,
    cfg: &store::AppConfig,
    rel: &str,
    prepared: &PreparedOnlineAudio,
    title: &str,
    artist: Option<&str>,
    album: Option<&str>,
) -> Result<Value, String> {
    let _ = app.emit("music-online-progress", json!({"phase": "upload"}));
    if task.progress(Some(0), "正在上传到网盘…").await {
        return Err("已取消上传".into());
    }
    let result = baidu::save_file_remote_with_progress(
        app,
        cfg,
        rel,
        &prepared.temp_path,
        |received, total| {
            let percent = if total > 0 {
                Some(((received as f64 / total as f64) * 100.0).round().min(100.0) as u32)
            } else {
                None
            };
            !task.report(percent, format!("已上传 {} / {}", received, total))
        },
    )
    .await;
    result?;
    let key = music_key_for_rel(rel);
    let new_id = music_id_for_key(&key);
    let (size, mtime_secs) = match baidu::stat_rel_entry(app, rel).await {
        Ok(Some(entry)) => {
            let size = entry
                .get("size")
                .and_then(Value::as_u64)
                .unwrap_or(prepared.size);
            let mtime_ms = entry.get("mtime").and_then(Value::as_i64).unwrap_or(0);
            let mtime_secs = if mtime_ms > 0 {
                mtime_ms / 1000
            } else {
                now_millis() / 1000
            };
            (size, mtime_secs)
        }
        _ => (prepared.size, now_millis() / 1000),
    };
    let next_version = version_for("m", &key, size, mtime_secs);
    let fields = MetaFields {
        version: next_version.clone(),
        title: Some(title.to_string()),
        artist: artist.map(str::to_string),
        album: album.map(str::to_string),
        duration: prepared.duration,
        has_tags: prepared.tags_written,
        audio_quality: prepared.quality.clone(),
    };
    record_music_meta(app, rel, fields);
    let filename = rel.rsplit('/').next().unwrap_or(rel).to_string();
    Ok(json!({
        "id": new_id,
        "path": rel,
        "filename": filename,
        "version": next_version,
        "size": size,
        "format": prepared.ext,
        "title": title,
        "artist": artist,
        "album": album,
        "duration": prepared.duration,
        "bitrate": prepared.resolved.bitrate,
        "quality": prepared.resolved.quality,
        "audioQuality": prepared.quality,
        "sourceSize": prepared.resolved.size,
    }))
}

#[tauri::command]
pub async fn music_online_search(
    keyword: String,
    source: Option<String>,
    title: Option<String>,
    artist: Option<String>,
) -> Result<Value, String> {
    let result = music_online::search_songs(
        &keyword,
        source.as_deref().unwrap_or(""),
        15,
        title.as_deref(),
        artist.as_deref(),
    )
    .await?;
    serde_json::to_value(result).map_err(|err| err.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn music_online_download(
    app: AppHandle,
    source: String,
    online_id: String,
    title: String,
    artist: Option<String>,
    album: Option<String>,
    quality: Option<String>,
    folder: Option<String>,
) -> Result<Value, String> {
    let cfg = baidu::ensure_config(&app, false)?;
    let source = source.trim().to_ascii_lowercase();
    let online_id = online_id.trim().to_string();
    if online_id.is_empty() {
        return Err("在线歌曲 ID 无效".into());
    }
    let title_clean =
        clean_meta_text_str(&title).ok_or_else(|| "歌曲名不能为空".to_string())?;
    let artist_clean = artist.as_deref().and_then(clean_meta_text_str);
    let album_clean = album.as_deref().and_then(clean_meta_text_str);
    let quality = normalize_online_quality(quality.as_deref());
    let folder = normalize_online_folder(folder.as_deref())?;
    let task = BackgroundTask::start(
        "music-online",
        &format!("在线下载 {}", title_clean),
        "正在解析在线音源…",
        Some(0),
    )
    .await;
    let result: Result<Value, String> = async {
        let prepared = prepare_online_audio(
            &app,
            &task,
            &source,
            &online_id,
            quality,
            &title_clean,
            artist_clean.as_deref(),
            album_clean.as_deref(),
        )
        .await?;
        let base = corrected_music_filename(
            &format!("untitled.{}", prepared.ext),
            &title_clean,
            artist_clean.as_deref(),
        );
        let base = fit_music_filename(&base, 120);
        if task.progress(Some(0), "正在准备上传…").await {
            return Err("已取消下载".into());
        }
        let rel = unique_music_rel(&app, &folder, &base).await?;
        let mut saved = save_online_audio(
            &app,
            &task,
            &cfg,
            &rel,
            &prepared,
            &title_clean,
            artist_clean.as_deref(),
            album_clean.as_deref(),
        )
        .await?;
        if let Some(obj) = saved.as_object_mut() {
            obj.insert("source".into(), json!(source));
            obj.insert("onlineId".into(), json!(online_id));
            obj.insert("folder".into(), json!(folder));
        }
        Ok(saved)
    }
    .await;
    match result {
        Ok(value) => {
            task.finish(true, "在线音乐已下载").await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn music_online_replace(
    app: AppHandle,
    track_id: String,
    path: String,
    version: String,
    format: Option<String>,
    source: String,
    online_id: String,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    quality: Option<String>,
) -> Result<Value, String> {
    let (old_id, _old_ext) =
        validate_track_request(&track_id, &path, &version, format.as_deref())?;
    let (old_rel, _) = validate_music_path(&path)?;
    let cfg = baidu::ensure_config(&app, false)?;
    let source = source.trim().to_ascii_lowercase();
    let online_id = online_id.trim().to_string();
    if online_id.is_empty() {
        return Err("在线歌曲 ID 无效".into());
    }
    let current_name = old_rel
        .rsplit('/')
        .next()
        .unwrap_or(old_rel.as_str())
        .to_string();
    let (file_title, file_artist) = title_artist_from_filename(&current_name);
    let title_clean = title
        .as_deref()
        .and_then(clean_meta_text_str)
        .unwrap_or(file_title);
    let artist_clean = artist
        .as_deref()
        .and_then(clean_meta_text_str)
        .or(file_artist)
        .and_then(|value| clean_meta_text_str(&value));
    let album_clean = album.as_deref().and_then(clean_meta_text_str);
    let quality = normalize_online_quality(quality.as_deref());
    let task = BackgroundTask::start(
        "music-online",
        &format!("在线替换 {}", title_clean),
        "正在解析在线音源…",
        Some(0),
    )
    .await;
    let result: Result<Value, String> = async {
        let prepared = prepare_online_audio(
            &app,
            &task,
            &source,
            &online_id,
            quality,
            &title_clean,
            artist_clean.as_deref(),
            album_clean.as_deref(),
        )
        .await?;
        let parent = old_rel
            .rsplit_once('/')
            .map(|(parent, _)| parent.to_string())
            .unwrap_or_else(|| MUSIC_DIR.to_string());
        let base_name = fit_music_filename(
            &corrected_music_filename(
                &format!("untitled.{}", prepared.ext),
                &title_clean,
                artist_clean.as_deref(),
            ),
            150,
        );
        let mut new_rel = String::new();
        for index in 1..=50 {
            let candidate = numbered_music_filename(&base_name, index);
            let candidate = baidu::validate_name(&fit_music_filename(&candidate, 150))?;
            let rel = format!("{parent}/{candidate}");
            if rel == old_rel || baidu::stat_rel_entry(&app, &rel).await?.is_none() {
                new_rel = rel;
                break;
            }
        }
        if new_rel.is_empty() {
            return Err("目标目录中同名文件过多，无法生成新文件名".into());
        }
        let changed = new_rel != old_rel;
        let mut warnings: Vec<String> = Vec::new();
        if task.progress(Some(0), "正在准备上传…").await {
            return Err("已取消下载".into());
        }
        let mut saved = save_online_audio(
            &app,
            &task,
            &cfg,
            &new_rel,
            &prepared,
            &title_clean,
            artist_clean.as_deref(),
            album_clean.as_deref(),
        )
        .await?;
        if changed {
            let old_lrc = sidecar_rel(&old_rel, ".lrc");
            let new_lrc = sidecar_rel(&new_rel, ".lrc");
            if old_lrc != new_lrc {
                match baidu::stat_rel_entry(&app, &old_lrc).await {
                    Ok(Some(_)) => {
                        let lrc_name = new_lrc
                            .rsplit('/')
                            .next()
                            .unwrap_or(new_lrc.as_str())
                            .to_string();
                        if let Err(err) =
                            baidu::baidu_rename(app.clone(), old_lrc.clone(), lrc_name).await
                        {
                            if is_auth_error(&err) {
                                return Err(err);
                            }
                            warnings.push(format!("歌词重命名失败：{err}"));
                        }
                    }
                    Ok(None) => {}
                    Err(err) => warnings.push(format!("歌词重命名失败：{err}")),
                }
            }
            match baidu::baidu_delete(app.clone(), vec![old_rel.clone()]).await {
                Ok(_) => remove_music_meta(&app, &old_rel),
                Err(err) => warnings.push(format!("新音频已上传，但旧文件删除失败：{err}")),
            }
        }
        let new_lrc_rel = sidecar_rel(&new_rel, ".lrc");
        let has_lrc = baidu::stat_rel_entry(&app, &new_lrc_rel)
            .await
            .map(|entry| entry.is_some())
            .unwrap_or(false);
        remove_cached_track_files(&app, &old_id);
        if let Some(obj) = saved.as_object_mut() {
            obj.insert("oldId".into(), json!(old_id));
            obj.insert("renamed".into(), json!(changed));
            obj.insert(
                "lrcPath".into(),
                if has_lrc {
                    json!(new_lrc_rel)
                } else {
                    Value::Null
                },
            );
            obj.insert("hasLrc".into(), json!(has_lrc));
            obj.insert("source".into(), json!(source));
            obj.insert("onlineId".into(), json!(online_id));
            obj.insert(
                "warning".into(),
                if warnings.is_empty() {
                    Value::Null
                } else {
                    json!(warnings.join("；"))
                },
            );
        }
        Ok(saved)
    }
    .await;
    match result {
        Ok(value) => {
            task.finish(true, "在线音乐已替换").await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filename_helpers_match_legacy_behavior() {
        assert_eq!(extension_of("周杰伦 - 稻香.MP3"), "mp3");
        assert!(is_audio_ext(&extension_of("a.FLAC")));
        assert!(!is_audio_ext(&extension_of("note.txt")));
        assert_eq!(
            title_artist_from_filename("稻香 - 周杰伦.mp3"),
            ("稻香".to_string(), Some("周杰伦".to_string()))
        );
        assert_eq!(
            title_artist_from_filename("晴天.flac"),
            ("晴天".to_string(), None)
        );
        assert_eq!(
            title_artist_from_filename("- 无歌手.mp3"),
            ("- 无歌手".to_string(), None)
        );
        assert_eq!(
            title_artist_from_filename("晴天 - 周杰伦 - Live.mp3"),
            ("晴天".to_string(), Some("周杰伦 - Live".to_string()))
        );
    }

    #[test]
    fn corrected_names_prefer_audio_tags_then_filename() {
        let tags = MetaFields {
            version: "v".into(),
            title: Some("标签歌名".into()),
            artist: Some("标签歌手".into()),
            album: Some("专辑".into()),
            duration: Some(200),
            has_tags: true,
            audio_quality: None,
        };
        assert_eq!(
            corrected_name_fields("文件歌名 - 文件歌手.mp3", Some(&tags)),
            (
                "标签歌名".to_string(),
                Some("标签歌手".to_string()),
                Some("专辑".to_string()),
                true
            )
        );
        let only_title = MetaFields {
            title: Some("标签歌名".into()),
            has_tags: true,
            ..MetaFields::default()
        };
        assert_eq!(
            corrected_name_fields("文件歌名 - 文件歌手.mp3", Some(&only_title)),
            (
                "标签歌名".to_string(),
                Some("文件歌手".to_string()),
                None,
                true
            )
        );
        assert_eq!(
            corrected_name_fields("文件歌名 - 文件歌手.mp3", None),
            (
                "文件歌名".to_string(),
                Some("文件歌手".to_string()),
                None,
                false
            )
        );
        assert_eq!(
            corrected_music_filename("旧名字.mp3", "新歌名", Some("歌手")),
            "新歌名 - 歌手.mp3"
        );
        assert_eq!(
            corrected_music_filename("旧名字.flac", "A/B:C", Some("D?E")),
            "A_B_C - D_E.flac"
        );
        assert_eq!(
            corrected_music_filename("旧名字.mp3", "纯歌名", None),
            "纯歌名.mp3"
        );
        assert_eq!(numbered_music_filename("晴天 - 周杰伦.flac", 1), "晴天 - 周杰伦.flac");
        assert_eq!(numbered_music_filename("晴天 - 周杰伦.flac", 2), "晴天 - 周杰伦 (2).flac");
        assert_eq!(numbered_music_filename("晴天", 3), "晴天 (3)");
    }

    #[test]
    fn normalize_song_identity_removes_track_numbers_and_artist_noise() {
        assert_eq!(
            normalize_song_identity("054.刘德华 - 孤星泪", Some("刘德华")),
            ("孤星泪".to_string(), Some("刘德华".to_string()))
        );
        assert_eq!(
            normalize_song_identity("刘德华 - 孤星泪", Some("刘德华")),
            ("孤星泪".to_string(), Some("刘德华".to_string()))
        );
        assert_eq!(
            normalize_song_identity("孤星泪 - 刘德华", Some("刘德华")),
            ("孤星泪".to_string(), Some("刘德华".to_string()))
        );
        assert_eq!(
            normalize_song_identity("054. 孤星泪.flac", Some("刘德华")),
            ("孤星泪".to_string(), Some("刘德华".to_string()))
        );
        assert_eq!(
            normalize_song_identity("2002年的第一场雪", Some("刀郎")),
            ("2002年的第一场雪".to_string(), Some("刀郎".to_string()))
        );
        assert_eq!(
            corrected_music_filename(
                "054.刘德华 - 孤星泪.flac",
                "孤星泪",
                Some("刘德华")
            ),
            "孤星泪 - 刘德华.flac"
        );
        let tags = MetaFields {
            title: Some("054.刘德华 - 孤星泪".into()),
            artist: Some("刘德华".into()),
            album: Some("我们的刘德华 (国语版)".into()),
            has_tags: true,
            ..MetaFields::default()
        };
        assert_eq!(
            corrected_name_fields("054.刘德华 - 孤星泪.flac", Some(&tags)),
            (
                "孤星泪".to_string(),
                Some("刘德华".to_string()),
                Some("我们的刘德华 (国语版)".to_string()),
                true
            )
        );
    }

    #[test]
    fn music_id_and_version_are_stable() {
        let key = format!("{KEY_PREFIX}周杰伦 - 稻香.mp3");
        assert_eq!(music_key_for_rel("音乐/周杰伦 - 稻香.mp3"), key);
        assert_eq!(music_key_for_rel("/音乐/周杰伦 - 稻香.mp3"), key);
        assert_eq!(music_key_for_rel("周杰伦 - 稻香.mp3"), key);
        assert_eq!(music_key_for_rel_in_music("周杰伦 - 稻香.mp3"), key);
        assert_eq!(
            music_key_for_rel("音乐/周杰伦/叶惠美/晴天.flac"),
            "baidu:音乐/周杰伦/叶惠美/晴天.flac"
        );
        assert!(is_music_rel("音乐/周杰伦 - 稻香.mp3"));
        assert!(!is_music_rel("书籍/测试.mp3"));
        let id = music_id_for_key(&key);
        assert!(id.starts_with('m'));
        assert_eq!(id.len(), 21);
        assert_eq!(id, music_id_for_key(&key));
        let v1 = version_for("m", &key, 1000, 1700000000);
        assert_eq!(v1.len(), 18);
        assert_ne!(v1, version_for("m", &key, 1001, 1700000000));
        assert_ne!(v1, version_for("m", &key, 1000, 1700000001));
    }

    #[test]
    fn music_path_validation_restricts_directory_and_extension() {
        assert_eq!(
            validate_music_path("音乐/周杰伦 - 稻香.mp3").unwrap(),
            ("音乐/周杰伦 - 稻香.mp3".to_string(), "mp3".to_string())
        );
        assert_eq!(
            validate_music_path("音乐/周杰伦/专辑/稻香.mp3").unwrap(),
            ("音乐/周杰伦/专辑/稻香.mp3".to_string(), "mp3".to_string())
        );
        assert!(validate_music_path("书籍/测试.mp3").is_err());
        assert!(validate_music_path("音乐/.hidden.mp3").is_err());
        assert!(validate_music_path("音乐/.hidden/测试.mp3").is_err());
        assert!(validate_music_path("音乐/../测试.mp3").is_err());
        assert!(validate_music_path("音乐/测试.txt").is_err());
        assert!(validate_lrc_path("音乐/稻香.lrc").is_ok());
        assert!(validate_lrc_path("音乐/周杰伦/稻香.lrc").is_ok());
        assert!(validate_lrc_path("音乐/.hidden/稻香.lrc").is_err());
        assert!(validate_lrc_path("音乐/稻香.txt").is_err());
    }

    #[test]
    fn lrc_decoder_supports_utf8_and_gb18030() {
        assert_eq!(
            decode_lrc_bytes("\u{feff}[00:01.00]第一句\r\n[00:02.00]第二句".as_bytes()).unwrap(),
            "[00:01.00]第一句\n[00:02.00]第二句"
        );
        let (encoded, _, had_errors) = GB18030.encode("[00:01.00]第一句");
        assert!(!had_errors);
        assert_eq!(decode_lrc_bytes(&encoded).unwrap(), "[00:01.00]第一句");
        assert!(decode_lrc_bytes(b"").is_err());
    }

    #[test]
    fn byte_range_parser_matches_http_rules() {
        assert_eq!(parse_byte_range(None, 100), Ok(None));
        assert_eq!(parse_byte_range(Some("bytes=0-9"), 100), Ok(Some((0, 9))));
        assert_eq!(parse_byte_range(Some("bytes=10-"), 100), Ok(Some((10, 99))));
        assert_eq!(parse_byte_range(Some("bytes=-5"), 100), Ok(Some((95, 99))));
        assert_eq!(
            parse_byte_range(Some("bytes=90-200"), 100),
            Ok(Some((90, 99)))
        );
        assert!(parse_byte_range(Some("bytes=100-101"), 100).is_err());
        assert!(parse_byte_range(Some("bytes=0-1,4-5"), 100).is_err());
        assert!(parse_byte_range(Some("items=0-1"), 100).is_err());
        assert!(parse_byte_range(Some("bytes=-0"), 100).is_err());
    }

    #[test]
    fn safe_id_rejects_path_characters() {
        assert!(safe_id("mabc123").is_ok());
        assert!(safe_id("../x").is_err());
        assert!(safe_id("a/b").is_err());
        assert!(safe_id("").is_err());
    }

    #[test]
    fn music_sidecar_paths_use_audio_stem() {
        assert_eq!(
            sidecar_rel("周杰伦 - 稻香.mp3", ".lrc"),
            "音乐/周杰伦 - 稻香.lrc"
        );
        assert_eq!(
            sidecar_rel("周杰伦/稻香.mp3", ".lrc"),
            "音乐/周杰伦/稻香.lrc"
        );
        assert_eq!(
            sidecar_rel("音乐/周杰伦/稻香.mp3", ".lrc"),
            "音乐/周杰伦/稻香.lrc"
        );
        assert_eq!(mime_for_filename("a.mp3"), "audio/mpeg");
    }

    #[test]
    fn online_filename_and_quality_helpers() {
        assert_eq!(
            fit_music_filename("晴天 - 周杰伦.mp3", 120),
            "晴天 - 周杰伦.mp3"
        );
        let long_name = format!("{}.flac", "歌".repeat(200));
        let fitted = fit_music_filename(&long_name, 120);
        assert!(fitted.ends_with(".flac"));
        assert_eq!(fitted.chars().count(), 125);
        assert_eq!(normalize_online_quality(None), "lossless");
        assert_eq!(normalize_online_quality(Some("standard")), "standard");
        assert_eq!(normalize_online_quality(Some("lossless")), "lossless");
        assert_eq!(normalize_online_quality(Some("unknown")), "high");
        assert_eq!(
            normalize_online_folder(Some("/周杰伦/叶惠美/")).unwrap(),
            "周杰伦/叶惠美"
        );
        assert!(normalize_online_folder(Some("../outside")).is_err());
        assert!(normalize_online_folder(Some(".hidden")).is_err());
    }

    #[test]
    fn quality_tiers_cover_mainstream_audio_levels() {
        assert!(is_lossless_audio_format("FLAC"));
        assert!(is_lossless_audio_format(".ape"));
        assert!(!is_lossless_audio_format("mp3"));
        assert_eq!(quality_tier(true, Some(900), Some(96000), Some(24)), "hires");
        assert_eq!(quality_tier(true, Some(900), Some(44100), Some(16)), "lossless");
        assert_eq!(quality_tier(false, Some(320), Some(44100), None), "high");
        assert_eq!(quality_tier(false, Some(128), Some(44100), None), "standard");
        assert_eq!(quality_tier(false, Some(64), Some(44100), None), "low");
        assert_eq!(quality_tier(false, None, None, None), "unknown");
    }

    #[test]
    fn audio_tags_round_trip() {
        let samples = 8000u32;
        let data_len = samples * 2;
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&8000u32.to_le_bytes());
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        wav.resize(wav.len() + data_len as usize, 0);
        let path = std::env::temp_dir().join(format!("jt-music-tags-{}.wav", now_nanos()));
        fs::write(&path, &wav).unwrap();
        write_audio_tags(&path, "晴天", Some("周杰伦"), Some("叶惠美"), Some("歌词")).unwrap();
        let fields = meta_fields_from_audio(&path, "m-test").unwrap();
        assert_eq!(fields.version, "m-test");
        assert_eq!(fields.title.as_deref(), Some("晴天"));
        assert_eq!(fields.artist.as_deref(), Some("周杰伦"));
        assert_eq!(fields.album.as_deref(), Some("叶惠美"));
        assert_eq!(fields.duration, Some(1));
        assert!(fields.has_tags);
        let quality = fields.audio_quality.as_ref().expect("quality info");
        assert_eq!(quality.codec, "WAV");
        assert_eq!(quality.sample_rate, Some(8000));
        assert_eq!(quality.bit_depth, Some(16));
        assert_eq!(quality.channels, Some(1));
        assert!(quality.lossless);
        assert_eq!(quality.tier, "lossless");
        write_audio_tags(&path, "晴天", Some(""), Some(""), None).unwrap();
        let cleared = meta_fields_from_audio(&path, "m-test-2").unwrap();
        assert_eq!(cleared.title.as_deref(), Some("晴天"));
        assert_eq!(cleared.artist, None);
        assert_eq!(cleared.album, None);
        assert!(cleared.has_tags);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn organize_progress_keys_prefer_final_path() {
        let track = json!({"id": "old", "path": "音乐/晴天.flac", "remotePath": "音乐/晴天.flac"});
        assert_eq!(organize_target_key(&track), "path:音乐/晴天.flac");
        let result = OrganizeItemResult {
            id: "new".into(),
            path: "音乐/晴天.flac".into(),
            status: "success".into(),
            ..OrganizeItemResult::default()
        };
        assert_eq!(organize_result_key(&result), organize_target_key(&track));
        assert_eq!(
            organize_key(None, Some("track-1")),
            "id:track-1"
        );
        let restored = organize_progress_snapshot(OrganizeProgress {
            scope: "all".into(),
            updated_at: 42,
            total: 3,
            items: vec![
                result,
                OrganizeItemResult {
                    id: "skip".into(),
                    path: "音乐/七里香.flac".into(),
                    status: "skipped".into(),
                    ..OrganizeItemResult::default()
                },
                OrganizeItemResult {
                    id: "fail".into(),
                    path: "音乐/稻香.flac".into(),
                    status: "failed".into(),
                    ..OrganizeItemResult::default()
                },
            ],
        });
        assert!(restored.interrupted);
        assert_eq!(restored.total, 3);
        assert_eq!(restored.done, 3);
        assert_eq!(restored.success, 1);
        assert_eq!(restored.skipped, 1);
        assert_eq!(restored.failed, 1);
    }
}
