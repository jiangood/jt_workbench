use crate::task_service::{format_bytes, transfer_progress_text, BackgroundTask};
use crate::{baidu, music_online, store};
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
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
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

static AUTO_CACHE_GEN: AtomicU64 = AtomicU64::new(0);

fn auto_cache_superseded(generation: u64) -> bool {
    AUTO_CACHE_GEN.load(Ordering::SeqCst) != generation
}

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

fn state_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = store::app_data_dir(app)?.join("music-state");
    fs::create_dir_all(&dir).map_err(|e| format!("创建音乐状态目录失败：{e}"))?;
    Ok(dir)
}

fn read_json_file<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<T>(&raw).ok()
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| "文件路径无效".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let tmp = parent.join(format!(".{name}.tmp-{}", now_nanos()));
    fs::write(&tmp, bytes).map_err(|e| format!("保存文件失败：{e}"))?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存文件失败：{e}")
    })
}

fn audio_meta_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    Ok(state_dir(app)?.join(format!("{id}.audio.json")))
}

fn lrc_meta_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    Ok(state_dir(app)?.join(format!("{id}.lrc.json")))
}

fn read_audio_meta(app: &AppHandle, id: &str) -> Option<AudioCacheMeta> {
    let path = audio_meta_path(app, id).ok()?;
    read_json_file::<AudioCacheMeta>(&path)
}

/// 本地同步盘已有对应文件但状态缺失时，补写状态以便直接识别为本地文件。
fn ensure_local_audio_meta(
    app: &AppHandle,
    id: &str,
    rel: &str,
    ext: &str,
    version: &str,
) -> Option<AudioCacheMeta> {
    if let Some(meta) = read_audio_meta(app, id) {
        if meta.path.trim() == rel.trim() {
            return Some(meta);
        }
    }
    let path = store::sync_path(app, rel).ok()?;
    let info = fs::metadata(&path).ok()?;
    if !info.is_file() || info.len() == 0 {
        return None;
    }
    let meta = AudioCacheMeta {
        version: version.to_string(),
        size: info.len(),
        format: ext.to_string(),
        path: rel.to_string(),
        cached_at: now_millis(),
    };
    let raw = serde_json::to_vec(&meta).ok()?;
    let meta_path = audio_meta_path(app, id).ok()?;
    write_atomic(&meta_path, &raw).ok()?;
    Some(meta)
}

fn local_audio_rel(app: &AppHandle, id: &str, rel_hint: Option<&str>) -> Option<String> {
    if let Some(rel) = rel_hint.map(str::trim).filter(|value| !value.is_empty()) {
        return Some(rel.to_string());
    }
    read_audio_meta(app, id)
        .map(|meta| meta.path.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn local_audio_path(app: &AppHandle, id: &str, rel_hint: Option<&str>) -> Option<(PathBuf, String, u64)> {
    let rel = local_audio_rel(app, id, rel_hint)?;
    let path = store::sync_path(app, &rel).ok()?;
    let info = fs::metadata(&path).ok()?;
    if !info.is_file() || info.len() == 0 {
        return None;
    }
    Some((path, extension_of(&rel), info.len()))
}

fn cache_snapshot(
    app: &AppHandle,
    id: &str,
    remote_rel: Option<&str>,
    remote_version: Option<&str>,
    remote_format: Option<&str>,
) -> Value {
    let meta = read_audio_meta(app, id);
    let found = local_audio_path(app, id, remote_rel);
    let mut cached_size = 0u64;
    let mut cached_filename: Option<String> = None;
    let mut cached_format = meta
        .as_ref()
        .map(|m| m.format.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| remote_format.map(|s| s.to_string()));
    if let Some((_path, ext, size)) = found {
        cached_size = size;
        if cached_format.is_none() && !ext.is_empty() {
            cached_format = Some(ext.clone());
        }
        let ext_value = cached_format
            .clone()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| ext);
        if !ext_value.trim().is_empty() {
            cached_filename = Some(format!("{id}.{}", ext_value.trim()));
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
    let lyric_rel = local_audio_rel(app, id, remote_rel).map(|rel| sidecar_rel(&rel, ".lrc"));
    let lyric_cached = lyric_rel
        .as_deref()
        .and_then(|rel| store::sync_path(app, rel).ok())
        .and_then(|path| fs::metadata(&path).ok())
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    let lrc_meta: Option<LrcCacheMeta> = lrc_meta_path(app, id)
        .ok()
        .and_then(|path| read_json_file(&path));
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
    rel: &str,
    version: &str,
    format: &str,
    offline: bool,
    error: Option<&str>,
) -> Value {
    let mut value = cache_snapshot(app, id, Some(rel), Some(version), Some(format));
    if let Some(obj) = value.as_object_mut() {
        obj.insert("offline".into(), json!(offline));
        obj.insert("error".into(), json!(error));
        if offline && obj.get("cachedSize").and_then(Value::as_u64).unwrap_or(0) == 0 {
            obj.insert("cacheStale".into(), json!(false));
        }
    }
    if !crate::vfs::unified_storage_on_windows() {
        if let Some((path, _, _)) = local_audio_path(app, id, Some(rel)) {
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
    Ok(state_dir(app)?.join("index.json"))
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
    if crate::vfs::unified_storage_on_windows() {
        let target = crate::vfs::ensure_placeholder(app, rel)?;
        let size = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        let meta = AudioCacheMeta {
            version: version.to_string(),
            size,
            format: ext.to_string(),
            path: rel.to_string(),
            cached_at: now_millis(),
        };
        let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
        write_atomic(&audio_meta_path(app, id)?, &raw)?;
        return Ok(target);
    }
    let target = store::sync_path(app, rel)?;
    if cached_current(app, id, rel, ext, version) {
        return Ok(target);
    }
    let parent = target
        .parent()
        .ok_or_else(|| "本地同步盘路径无效".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建本地同步盘目录失败：{e}"))?;
    let temp = parent.join(format!(".{id}.{ext}.tmp-{}", now_nanos()));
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
                return Err(format!("保存本地音乐文件失败：{err}"));
            }
            let meta = AudioCacheMeta {
                version: version.to_string(),
                size,
                format: ext.to_string(),
                path: rel.to_string(),
                cached_at: now_millis(),
            };
            let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
            write_atomic(&audio_meta_path(app, id)?, &raw)?;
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
    if crate::vfs::unified_storage_on_windows() {
        let _ = crate::vfs::ensure_placeholder(app, rel);
        crate::vfs::notify_remote_change(app, &[rel.to_string()]);
        let meta = AudioCacheMeta {
            version: version.to_string(),
            size: bytes.len() as u64,
            format: ext.to_string(),
            path: rel.to_string(),
            cached_at: now_millis(),
        };
        let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
        write_atomic(&audio_meta_path(app, id)?, &raw)?;
        return Ok(cache_response(app, id, rel, version, ext, false, None));
    }
    let target = store::sync_path(app, rel)?;
    write_atomic(&target, bytes)?;
    let meta = AudioCacheMeta {
        version: version.to_string(),
        size: bytes.len() as u64,
        format: ext.to_string(),
        path: rel.to_string(),
        cached_at: now_millis(),
    };
    let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
    write_atomic(&audio_meta_path(app, id)?, &raw)?;
    Ok(cache_response(app, id, rel, version, ext, false, None))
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
    for draft in drafts.into_iter() {
        let rel_audio = draft.rel_in_music(&draft.name);
        let key = music_key_for_rel_in_music(&rel_audio);
        let id = music_id_for_key(&key);
        let version = version_for("m", &key, draft.size, draft.mtime_secs);
        let folder = draft.rel_dir.clone();
        let remote_path = format!("{MUSIC_DIR}/{rel_audio}");
        let _ = ensure_local_audio_meta(&app, &id, &remote_path, &draft.ext, &version);
        let meta_fields = index
            .metas
            .get(&remote_path)
            .filter(|meta| meta.version == version)
            .cloned()
            .or_else(|| {
                if crate::vfs::unified_storage_on_windows() {
                    return None;
                }
                if !cached_current(&app, &id, &remote_path, &draft.ext, &version) {
                    return None;
                }
                let path = store::sync_path(&app, &remote_path).ok()?;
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
        let snapshot = cache_snapshot(
            &app,
            &id,
            Some(&remote_path),
            Some(&version),
            Some(&draft.ext),
        );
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

fn cached_current(app: &AppHandle, id: &str, rel: &str, ext: &str, version: &str) -> bool {
    let Ok(file) = store::sync_path(app, rel) else {
        return false;
    };
    let file_ok = fs::metadata(&file)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    if !file_ok {
        return false;
    }
    read_audio_meta(app, id)
        .map(|m| {
            m.version.trim() == version.trim()
                && m.format.trim() == ext
                && m.path.trim() == rel.trim()
        })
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
    message_prefix: Option<String>,
    batch_progress: Option<(usize, usize)>,
    cancel_generation: Option<u64>,
    cancel_flag: Option<Arc<AtomicBool>>,
) -> Result<Value, String> {
    let (id, ext) = validate_track_request(&id, &path, &version, format.as_deref())?;
    let rel = validate_music_path(&path)?.0;
    let version = version.trim().to_string();
    let _ = keep_ids;
    if cached_current(&app, &id, &rel, &ext, &version) {
        return Ok(cache_response(&app, &id, &rel, &version, &ext, false, None));
    }
    if crate::vfs::unified_storage_on_windows() {
        let target = crate::vfs::ensure_placeholder(&app, &rel)?;
        let size = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        let meta = AudioCacheMeta {
            version: version.clone(),
            size,
            format: ext.clone(),
            path: rel.clone(),
            cached_at: now_millis(),
        };
        let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
        write_atomic(&audio_meta_path(&app, &id)?, &raw)?;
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
        return Ok(cache_response(&app, &id, &rel, &version, &ext, false, None));
    }
    let cfg = match baidu::ensure_config(&app, false) {
        Ok(cfg) => cfg,
        Err(err) => {
            let snapshot = cache_response(&app, &id, &rel, &version, &ext, true, Some(&err));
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
    let target = store::sync_path(&app, &rel)?;
    let parent = target
        .parent()
        .ok_or_else(|| "本地同步盘路径无效".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建本地同步盘目录失败：{e}"))?;
    let temp = parent.join(format!(".{id}.{ext}.tmp-{}", now_nanos()));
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
            if cancel_generation.is_some_and(auto_cache_superseded)
                || cancel_flag
                    .as_ref()
                    .is_some_and(|flag| flag.load(Ordering::Relaxed))
            {
                return false;
            }
            if total.is_some() {
                last_total = total;
            }
            let now = Instant::now();
            if now.duration_since(last_emit).as_millis() >= 120 {
                last_emit = now;
                let known_total = total.or(last_total);
                let file_percent = known_total
                    .filter(|t| *t > 0)
                    .map(|t| ((received as f64 / t as f64) * 100.0).round().min(100.0) as u32);
                let _ = app_for_progress.emit(
                    "music-cache-progress",
                    json!({
                        "id": id_for_progress.as_str(),
                        "received": received,
                        "total": known_total,
                        "percent": file_percent,
                    }),
                );
                if let Some(task) = task {
                    let percent = match batch_progress {
                        Some((done, total)) if total > 0 => {
                            let fraction = file_percent
                                .map(|value| value as f64 / 100.0)
                                .unwrap_or(0.0);
                            Some(
                                (((done as f64 + fraction) / total as f64) * 100.0)
                                    .round()
                                    .min(100.0) as u32,
                            )
                        }
                        _ => file_percent,
                    };
                    let progress = transfer_progress_text("已保存", received, known_total);
                    let message = match message_prefix.as_deref() {
                        Some(prefix) => format!("{prefix} · {progress}"),
                        None => progress,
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
            if target.exists() {
                let _ = fs::remove_file(&target);
            }
            if let Err(err) = fs::rename(&temp, &target) {
                let _ = fs::remove_file(&temp);
                return Err(format!("保存本地音乐文件失败：{err}"));
            }
            let meta = AudioCacheMeta {
                version: version.clone(),
                size,
                format: ext.clone(),
                path: rel.clone(),
                cached_at: now_millis(),
            };
            let raw = serde_json::to_vec(&meta).map_err(|e| e.to_string())?;
            if let Err(err) = write_atomic(&audio_meta_path(&app, &id)?, &raw) {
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
            Ok(cache_response(&app, &id, &rel, &version, &ext, false, None))
        }
        Ok(None) => {
            let _ = fs::remove_file(&temp);
            let message = format!("百度网盘音乐不存在：{rel}");
            let snapshot = cache_response(&app, &id, &rel, &version, &ext, true, Some(&message));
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
            let snapshot = cache_response(&app, &id, &rel, &version, &ext, true, Some(&err));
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
        &format!("同步音乐 {}", label),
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
        None,
        None,
        None,
        None,
    )
    .await;
    match result {
        Ok(value) => {
            let offline = value.get("offline").and_then(Value::as_bool).unwrap_or(false);
            let cached_size = value
                .get("cachedSize")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let cached = cached_size > 0;
            let message = if offline {
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("已使用本地同步盘文件")
                    .to_string()
            } else if cached_size > 0 {
                format!("音乐已保存到本地同步盘（{}）", format_bytes(cached_size))
            } else {
                "音乐已保存到本地同步盘".to_string()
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
pub async fn music_auto_cache_start(app: AppHandle, track: Value) -> Result<Value, String> {
    let generation = AUTO_CACHE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        run_auto_cache_task(app, track, generation).await;
    });
    Ok(json!({"started": true}))
}

#[tauri::command]
pub fn music_auto_cache_cancel() -> Value {
    AUTO_CACHE_GEN.fetch_add(1, Ordering::SeqCst);
    json!({"cancelled": true})
}

async fn run_auto_cache_task(app: AppHandle, item: Value, generation: u64) {
    let id = item
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let path = item
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let version = item
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let format = item.get("format").and_then(Value::as_str).map(|v| v.to_string());
    let title = item
        .get("title")
        .and_then(Value::as_str)
        .map(|v| v.to_string())
        .unwrap_or_default();
    let has_lrc = item.get("hasLrc").and_then(Value::as_bool).unwrap_or(false);
    let lrc_path = item
        .get("lrcPath")
        .and_then(Value::as_str)
        .map(|v| v.to_string());
    let lrc_version = item
        .get("lrcVersion")
        .and_then(Value::as_str)
        .map(|v| v.to_string());
    if id.is_empty()
        || path.is_empty()
        || version.is_empty()
        || auto_cache_superseded(generation)
    {
        return;
    }
    let label = if title.trim().is_empty() {
        id.clone()
    } else {
        title.clone()
    };
    let result = music_cache_file_core(
        app.clone(),
        id.clone(),
        path,
        version,
        format,
        Some(vec![id.clone()]),
        None,
        Some(label),
        None,
        Some(generation),
        None,
    )
    .await;
    if auto_cache_superseded(generation) {
        return;
    }
    let Ok(value) = result else {
        return;
    };
    let cached_size = value.get("cachedSize").and_then(Value::as_u64).unwrap_or(0);
    if cached_size == 0 {
        return;
    }
    let mut lyric_cached = false;
    let mut lyric_cached_version: Option<String> = None;
    if has_lrc {
        if let (Some(lrc_path), Some(lrc_version)) = (lrc_path, lrc_version) {
            if music_get_lrc_inner(&app, id.clone(), lrc_path, lrc_version.clone())
                .await
                .is_ok()
            {
                lyric_cached = true;
                lyric_cached_version = Some(lrc_version);
            }
        }
    }
    if auto_cache_superseded(generation) {
        return;
    }
    let _ = app.emit(
        "music-auto-cache-item",
        json!({
            "id": id,
            "result": value,
            "lyricCached": lyric_cached,
            "lyricCachedVersion": lyric_cached_version,
            "done": 1,
            "total": 1,
            "title": title,
        }),
    );
}

fn remove_cached_track_files(app: &AppHandle, id: &str) {
    let meta = read_audio_meta(app, id);
    if let Some(meta) = meta.as_ref() {
        let lrc_rel = sidecar_rel(&meta.path, ".lrc");
        if crate::vfs::unified_storage_on_windows() {
            let _ = crate::vfs::dehydrate_rel(app, &meta.path);
            let _ = crate::vfs::dehydrate_rel(app, &lrc_rel);
        } else {
            if let Ok(path) = store::sync_path(app, &meta.path) {
                if path.is_file() {
                    let _ = fs::remove_file(path);
                }
            }
            if let Ok(path) = store::sync_path(app, &lrc_rel) {
                if path.is_file() {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
    if let Ok(dir) = state_dir(app) {
        for suffix in ["audio.json", "lrc.json"] {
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
}

#[tauri::command]
pub fn music_remove_cache(app: AppHandle, id: String) -> Result<(), String> {
    let id = safe_id(&id)?;
    remove_cached_track_files(&app, &id);
    Ok(())
}

#[tauri::command]
pub fn music_cache_status(app: AppHandle) -> Result<Value, String> {
    let dir = state_dir(&app)?;
    let mut ids = std::collections::BTreeSet::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(id) = name.strip_suffix(".audio.json") else {
                continue;
            };
            if safe_id(id).is_ok() {
                ids.insert(id.to_string());
            }
        }
    }
    let mut map = serde_json::Map::new();
    for id in ids {
        let snapshot = cache_snapshot(&app, &id, None, None, None);
        if snapshot
            .get("cachedSize")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            > 0
        {
            map.insert(id, snapshot);
        }
    }
    Ok(Value::Object(map))
}

fn collect_music_files(dir: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            collect_music_files(&path, files);
        } else if path.is_file() {
            files.push(path);
        }
    }
}

#[tauri::command]
pub fn music_cache_stats(app: AppHandle) -> Result<Value, String> {
    let dir = store::sync_path(&app, MUSIC_DIR)?;
    let mut files = Vec::new();
    collect_music_files(&dir, &mut files);
    let mut audio_bytes = 0u64;
    let mut audio_count = 0u64;
    let mut lyric_count = 0u64;
    for path in files {
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        let on_disk = if crate::vfs::unified_storage_on_windows() {
            crate::vfs::placeholder_on_disk_size(&path).unwrap_or(0)
        } else {
            meta.len()
        };
        if name.to_lowercase().ends_with(".lrc") {
            if !crate::vfs::unified_storage_on_windows() || on_disk > 0 {
                lyric_count += 1;
            }
        } else if is_audio_ext(&extension_of(&name)) && meta.len() > 0 && on_disk > 0 {
            audio_count += 1;
            audio_bytes += on_disk;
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
    let keep_meta = keep.as_deref().and_then(|id| read_audio_meta(&app, id));
    let keep_audio = keep_meta
        .as_ref()
        .and_then(|meta| store::sync_path(&app, &meta.path).ok());
    let keep_lrc = keep_meta.as_ref().and_then(|meta| {
        store::sync_path(&app, &sidecar_rel(&meta.path, ".lrc")).ok()
    });
    let dir = store::sync_path(&app, MUSIC_DIR)?;
    let mut files = Vec::new();
    collect_music_files(&dir, &mut files);
    let mut removed_files = 0u64;
    let mut removed_bytes = 0u64;
    for path in files {
        if keep_audio.as_deref() == Some(path.as_path())
            || keep_lrc.as_deref() == Some(path.as_path())
        {
            continue;
        }
        if crate::vfs::unified_storage_on_windows() {
            let len = crate::vfs::placeholder_on_disk_size(&path).unwrap_or(0);
            if let Ok(rel) = path.strip_prefix(&dir) {
                let rel = rel.to_string_lossy().replace('\\', "/");
                let rel = format!("{MUSIC_DIR}/{rel}");
                if crate::vfs::dehydrate_rel(&app, &rel).is_ok() {
                    if len > 0 {
                        removed_files += 1;
                        removed_bytes += len;
                    }
                }
            }
            continue;
        }
        let len = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        if fs::remove_file(&path).is_ok() {
            removed_files += 1;
            removed_bytes += len;
        }
    }
    if let Ok(state) = state_dir(&app) {
        if let Ok(entries) = fs::read_dir(&state) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name == "index.json" || name.starts_with('.') {
                    continue;
                }
                let is_meta = name.ends_with(".audio.json")
                    || name.ends_with(".lrc.json")
                    || name.ends_with(".lrc");
                if !is_meta {
                    continue;
                }
                if let Some(keep_id) = keep.as_deref() {
                    if name.starts_with(&format!("{keep_id}.")) {
                        continue;
                    }
                }
                if entry.path().is_file() {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
    Ok(json!({
        "removedCount": removed_files,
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
    let lrc_file = store::sync_path(app, &rel)?;
    let lrc_meta_file = lrc_meta_path(app, &id)?;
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
            if crate::vfs::unified_storage_on_windows() {
                let _ = crate::vfs::ensure_placeholder(app, &rel);
                crate::vfs::notify_remote_change(app, &[rel.clone()]);
            } else {
                write_atomic(&lrc_file, text.as_bytes())?;
            }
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

/// 解析本地同步盘中的音乐文件路径，供原生音乐播放引擎直接播放。
pub(crate) fn resolve_cached_audio_path(
    app: &AppHandle,
    id: &str,
    filename: Option<&str>,
) -> Result<PathBuf, String> {
    let id = safe_id(id)?;
    let meta = read_audio_meta(app, &id).ok_or_else(|| "本地音乐文件不存在".to_string())?;
    if let Some(name) = filename.filter(|s| !s.trim().is_empty()) {
        let name = name.trim();
        if name.len() > 160
            || !name.starts_with(&format!("{id}."))
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        {
            return Err("本地音乐文件名无效".into());
        }
        if !is_audio_ext(&extension_of(name)) {
            return Err("本地文件不是音频".into());
        }
    }
    let path = store::sync_path(app, &meta.path)?;
    let info = fs::metadata(&path).map_err(|_| "本地音乐文件不存在".to_string())?;
    if !info.is_file() || info.len() == 0 {
        return Err("本地音乐文件不存在".into());
    }
    Ok(path)
}

/// 检查指定曲目是否已有匹配版本的本地缓存文件，并返回可直接播放的路径。
pub(crate) fn cached_audio_path_for_track(
    app: &AppHandle,
    id: &str,
    path: &str,
    version: &str,
    format: Option<&str>,
) -> Option<PathBuf> {
    let (id, ext) = validate_track_request(id, path, version, format).ok()?;
    let rel = validate_music_path(path).ok()?.0;
    if !cached_current(app, &id, &rel, &ext, version.trim()) {
        return None;
    }
    let file = store::sync_path(app, &rel).ok()?;
    let info = fs::metadata(&file).ok()?;
    if info.is_file() && info.len() > 0 {
        Some(file)
    } else {
        None
    }
}

/// 播放期间由原生后台队列预取下一首时复用缓存下载流程（不写入当前自动缓存状态）。
pub(crate) async fn prefetch_music_cache(
    app: AppHandle,
    id: String,
    path: String,
    version: String,
    format: Option<String>,
    keep_ids: Vec<String>,
    cancel_flag: Arc<AtomicBool>,
) -> Result<Value, String> {
    music_cache_file_core(
        app,
        id,
        path,
        version,
        format,
        Some(keep_ids),
        None,
        None,
        None,
        None,
        Some(cancel_flag),
    )
    .await
}

#[tauri::command]
pub fn music_cached_bytes(
    app: AppHandle,
    id: String,
    filename: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    let id = safe_id(&id)?;
    let meta = read_audio_meta(&app, &id).ok_or_else(|| "本地音乐文件不存在".to_string())?;
    if let Some(name) = filename.filter(|s| !s.trim().is_empty()) {
        let name = name.trim();
        if name.len() > 160
            || !name.starts_with(&format!("{id}."))
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        {
            return Err("本地音乐文件名无效".into());
        }
        if !is_audio_ext(&extension_of(name)) {
            return Err("本地文件不是音频".into());
        }
    }
    let path = store::sync_path(&app, &meta.path)?;
    let bytes = fs::read(&path).map_err(|_| "本地音乐文件不存在".to_string())?;
    if bytes.is_empty() {
        return Err("本地音乐文件为空".into());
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

/// 供 WebView 音频元素直接读取本地同步盘音乐或在线流式音频，支持单段 HTTP Range。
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
    if raw_name.starts_with("preview-") {
        return handle_preview_protocol(&app, raw_name, &request);
    }
    let raw_name = raw_name.to_string();
    handle_local_audio_protocol(&app, &raw_name, &request)
}

fn handle_preview_protocol(
    app: &AppHandle,
    raw_name: &str,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Some(stem) = raw_name.rsplit_once('.').map(|(s, _)| s) else {
        return not_found_response();
    };
    let Some(id) = stem.strip_prefix("preview-") else {
        return not_found_response();
    };
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_hexdigit()) {
        return not_found_response();
    }
    let Ok(dir) = online_preview_dir(app) else {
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
        Err(_) => protocol_response(
            416,
            "text/plain; charset=utf-8",
            vec![("Content-Range", format!("bytes */{total}"))],
            b"Range Not Satisfiable".to_vec(),
        ),
    }
}

fn handle_local_audio_protocol(
    app: &AppHandle,
    raw_name: &str,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    if crate::vfs::unified_storage_on_windows() {
        // 确保占位符存在；首次读取由 cfapi 按需水合。
        if let Some(id) = raw_name.split('.').next() {
            if let Some(audio_meta) = read_audio_meta(app, id) {
                let _ = crate::vfs::ensure_placeholder(app, &audio_meta.path);
            }
        }
    }
    let Some(id) = raw_name.split('.').next() else {
        return not_found_response();
    };
    let Some(audio_meta) = read_audio_meta(app, id) else {
        return not_found_response();
    };
    let Ok(path) = store::sync_path(app, &audio_meta.path) else {
        return not_found_response();
    };
    let Ok(meta) = fs::metadata(&path) else {
        return not_found_response();
    };
    if !meta.is_file() || meta.len() == 0 {
        return not_found_response();
    }
    let total = meta.len();
    let mime = mime_for_filename(&audio_meta.path);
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
    let state = state_dir(&app)?;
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
        let temp = state.join(temp_name);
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
                if store::sync_write_bytes(&app, &audio_path, &bytes).is_ok() {
                    let meta = AudioCacheMeta {
                        version: version.clone(),
                        size: bytes.len() as u64,
                        format: ext.clone(),
                        path: audio_path.clone(),
                        cached_at: now_millis(),
                    };
                    if let Ok(raw) = serde_json::to_vec(&meta) {
                        if let Ok(path) = audio_meta_path(&app, &track_id) {
                            let _ = write_atomic(&path, &raw);
                        }
                    }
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
    let mut payload = cache_response(&app, &id, &rel, &version, &ext, false, None);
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
        let dir = state_dir(&app)?;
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
                !task.report(
                    percent,
                    transfer_progress_text("已上传", received, (total > 0).then_some(total)),
                )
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
    match value.unwrap_or("high").trim().to_ascii_lowercase().as_str() {
        "standard" | "128" | "low" => "standard",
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

fn remove_audio_state_files(app: &AppHandle, id: &str) {
    for path in [audio_meta_path(app, id).ok(), lrc_meta_path(app, id).ok()]
        .into_iter()
        .flatten()
    {
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
}

/// 网盘侧重命名/移动后同步曲库索引与本地同步盘元数据。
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
    let old_id = music_id_for_key(&music_key_for_rel(old_rel));
    let new_id = music_id_for_key(&music_key_for_rel(new_rel));
    let mut changed = false;
    let mut music_index = load_music_index(app);
    if old_is_music {
        let mut old_meta_fields = None;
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
                    old_meta_fields = Some(meta);
                }
            }
        }
        if new_is_music {
            if let Some(mut meta) = read_audio_meta(app, &old_id) {
                meta.path = new_rel.to_string();
                if let Some(version) = new_entry.and_then(|entry| music_version_from_entry(new_rel, entry)) {
                    meta.version = version;
                }
                if let Ok(raw) = serde_json::to_vec(&meta) {
                    if let Ok(path) = audio_meta_path(app, &new_id) {
                        let _ = write_atomic(&path, &raw);
                    }
                }
            }
            if let Ok(old_lrc_meta) = lrc_meta_path(app, &old_id) {
                if old_lrc_meta.is_file() {
                    if let Ok(raw) = fs::read(&old_lrc_meta) {
                        if let Ok(new_path) = lrc_meta_path(app, &new_id) {
                            let _ = write_atomic(&new_path, &raw);
                        }
                    }
                    let _ = fs::remove_file(&old_lrc_meta);
                }
            }
            if let Some(mut fields) = old_meta_fields {
                if let Some(version) = new_entry.and_then(|entry| music_version_from_entry(new_rel, entry)) {
                    fields.version = version;
                }
                music_index.metas.insert(new_rel.to_string(), fields);
                changed = true;
            }
        } else {
            remove_audio_state_files(app, &old_id);
        }
        remove_audio_state_files(app, &old_id);
    }
    if changed {
        music_index.updated_at = now_millis();
        save_music_index(app, &music_index);
    }
}

/// 网盘侧删除（文件或目录）后清理曲库索引条目与本地同步盘元数据。
pub(crate) fn music_forget_remote_paths(app: &AppHandle, paths: &[String]) {
    let targets: Vec<String> = paths
        .iter()
        .map(|path| path.trim().trim_start_matches('/').to_string())
        .filter(|path| is_music_rel(path))
        .collect();
    if targets.is_empty() {
        return;
    }
    for target in &targets {
        let _ = store::sync_remove_path(app, target);
        if is_audio_ext(&extension_of(target)) {
            let _ = store::sync_remove_path(app, &sidecar_rel(target, ".lrc"));
        }
    }
    let mut removed_ids: Vec<String> = Vec::new();
    if let Ok(dir) = state_dir(app) {
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                let Some(id) = name.strip_suffix(".audio.json") else {
                    continue;
                };
                let Some(meta) = read_json_file::<AudioCacheMeta>(&entry.path()) else {
                    continue;
                };
                let path = meta.path.trim();
                let matched = targets
                    .iter()
                    .any(|target| path == target || path.starts_with(&format!("{target}/")));
                if matched {
                    removed_ids.push(id.to_string());
                }
            }
        }
    }
    for id in &removed_ids {
        remove_audio_state_files(app, id);
    }
    let mut music_index = load_music_index(app);
    let mut changed = false;
    let existing: Vec<String> = music_index.metas.keys().cloned().collect();
    for key in existing {
        let matched = targets
            .iter()
            .any(|target| key == *target || key.starts_with(&format!("{target}/")));
        if matched && music_index.metas.remove(&key).is_some() {
            changed = true;
        }
    }
    if changed {
        music_index.updated_at = now_millis();
        save_music_index(app, &music_index);
    }
}

fn online_audio_looks_like_preview(actual: Option<i64>, expected: Option<i64>) -> bool {
    match (actual, expected) {
        (Some(actual), Some(expected))
            if actual > 0 && expected >= 90 && actual.saturating_mul(2) < expected =>
        {
            true
        }
        _ => false,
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
    keep: bool,
}

impl Drop for PreparedOnlineAudio {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_file(&self.temp_path);
        }
    }
}

impl PreparedOnlineAudio {
    fn disarm(&mut self) {
        self.keep = true;
    }
}

async fn prepare_online_audio(
    app: &AppHandle,
    task: &BackgroundTask,
    source: &str,
    online_id: &str,
    quality: &str,
    ext: Option<&str>,
    expected_duration: Option<i64>,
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
    let resolved = music_online::resolve_audio(source, online_id, quality, ext).await?;
    let ext = resolved.format.trim().to_ascii_lowercase();
    if !is_audio_ext(&ext) {
        return Err(format!(
            "当前音源返回不支持的音频格式（{}）",
            ext.to_uppercase()
        ));
    }
    let dir = state_dir(app)?;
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
                let message = transfer_progress_text("已下载", received, known_total);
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
    if online_audio_looks_like_preview(probe.duration, expected_duration) {
        let actual = probe.duration.unwrap_or(0);
        let expected = expected_duration.unwrap_or(0);
        let _ = fs::remove_file(&temp);
        return Err(format!(
            "下载的音频时长仅 {actual} 秒（原曲约 {expected} 秒），疑似试听片段，已终止。请选择其他来源或其他搜索结果"
        ));
    }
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
        keep: false,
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
            !task.report(
                percent,
                transfer_progress_text("已上传", received, (total > 0).then_some(total)),
            )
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
    if let Err(err) = store::sync_copy_local_file(app, rel, &prepared.temp_path) {
        eprintln!("同步在线音频到本地同步盘失败（{rel}）：{err}");
    } else {
        let meta = AudioCacheMeta {
            version: next_version.clone(),
            size,
            format: prepared.ext.clone(),
            path: rel.to_string(),
            cached_at: now_millis(),
        };
        if let Ok(raw) = serde_json::to_vec(&meta) {
            if let Ok(path) = audio_meta_path(app, &new_id) {
                let _ = write_atomic(&path, &raw);
            }
        }
    }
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

fn online_preview_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = state_dir(app)?.join("online-previews");
    fs::create_dir_all(&dir).map_err(|err| format!("创建在线预览目录失败：{err}"))?;
    Ok(dir)
}

fn cleanup_online_previews(dir: &Path) {
    let now = now_millis();
    let Ok(entries) = fs::read_dir(dir) else { return; };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue; };
        let age_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| now.saturating_sub(d.as_millis() as i64))
            .unwrap_or(0);
        if age_ms > 2 * 60 * 60 * 1000 {
            let _ = fs::remove_file(&path);
        }
    }
}

fn preview_id() -> String {
    format!("{:x}{:x}", now_millis() as u64, now_nanos())
}

fn online_preview_meta_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.json"))
}

fn read_online_preview_meta(app: &AppHandle, id: &str) -> Result<Value, String> {
    let safe = id.trim();
    if safe.is_empty() || !safe.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("预览文件无效".into());
    }
    let dir = online_preview_dir(app)?;
    let path = online_preview_meta_path(&dir, safe);
    let raw = fs::read_to_string(&path).map_err(|_| "预览文件不存在或已过期，请重新试听".to_string())?;
    serde_json::from_str::<Value>(&raw).map_err(|_| "预览信息已损坏，请重新试听".to_string())
}

fn remove_online_preview_files(app: &AppHandle, id: &str) {
    let safe = id.trim();
    if safe.is_empty() || !safe.chars().all(|c| c.is_ascii_hexdigit()) {
        return;
    }
    if let Ok(dir) = online_preview_dir(app) {
        let _ = fs::remove_file(online_preview_meta_path(&dir, safe));
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(name) = path.file_name().and_then(|v| v.to_str()) else {
                    continue;
                };
                if name.starts_with(&format!("preview-{safe}.")) {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
}

#[tauri::command]
pub async fn music_online_search(
    keyword: String,
    title: Option<String>,
    artist: Option<String>,
) -> Result<Value, String> {
    let result = music_online::search_songs(
        &keyword,
        15,
        title.as_deref(),
        artist.as_deref(),
    )
    .await?;
    serde_json::to_value(result).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn music_online_discover(
    exclude: Option<Vec<String>>,
    exclude_ids: Option<Vec<String>>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let result = music_online::discover_songs(
        exclude.as_deref().unwrap_or(&[]),
        exclude_ids.as_deref().unwrap_or(&[]),
        limit.unwrap_or(12),
    )
    .await?;
    serde_json::to_value(result).map_err(|err| err.to_string())
}

async fn copy_audio_to_target(source_path: &Path, target_path: &str) -> Result<u64, String> {
    if target_path.starts_with("content://") {
        return crate::task_service::copy_file_to_android_uri(source_path, target_path).await;
    }
    let target = PathBuf::from(target_path);
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| format!("创建保存目录失败：{err}"))?;
        }
    }
    let source_size = fs::metadata(source_path)
        .map_err(|err| format!("读取音频文件失败：{err}"))?
        .len();
    if target == source_path {
        return Ok(source_size);
    }
    if target.exists() {
        fs::remove_file(&target).map_err(|err| format!("替换目标文件失败：{err}"))?;
    }
    fs::copy(source_path, &target).map_err(|err| format!("保存音频文件失败：{err}"))?;
    let actual = fs::metadata(&target)
        .map_err(|err| format!("校验保存文件失败：{err}"))?
        .len();
    if actual != source_size {
        return Err(format!("保存的音频大小不一致：{actual} != {source_size}"));
    }
    Ok(actual)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn music_online_download_local(
    app: AppHandle,
    source: String,
    online_id: String,
    title: String,
    artist: Option<String>,
    album: Option<String>,
    quality: Option<String>,
    duration: Option<i64>,
    ext: Option<String>,
    target_path: String,
    preview_id: Option<String>,
) -> Result<Value, String> {
    let target_path = target_path.trim().to_string();
    if target_path.is_empty() {
        return Err("保存路径无效".into());
    }
    let source = source.trim().to_ascii_lowercase();
    let online_id = online_id.trim().to_string();
    if online_id.is_empty() {
        return Err("在线歌曲 ID 无效".into());
    }
    let title_clean = clean_meta_text_str(&title).ok_or_else(|| "歌曲名不能为空".to_string())?;
    let task = BackgroundTask::start(
        "music-online-local",
        &format!("下载到本地 {}", title_clean),
        "正在准备下载…",
        Some(0),
    )
    .await;
    let result: Result<Value, String> = async {
        if let Some(preview_id) = preview_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let meta = read_online_preview_meta(&app, preview_id)?;
            let path_text = meta
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if path_text.is_empty() || !Path::new(&path_text).is_file() {
                return Err("预览文件不存在或已过期，请重新试听".into());
            }
            let _ = task.progress(Some(100), "正在写入本地文件…").await;
            let size = copy_audio_to_target(Path::new(&path_text), &target_path).await?;
            return Ok(json!({
                "target": target_path,
                "size": size,
                "title": meta.get("title").and_then(Value::as_str).unwrap_or(&title_clean),
                "artist": meta.get("artist").and_then(Value::as_str),
                "album": meta.get("album").and_then(Value::as_str),
                "duration": meta.get("duration").and_then(Value::as_i64),
                "format": meta.get("ext").and_then(Value::as_str).unwrap_or("flac"),
                "bitrate": meta.get("bitrate").and_then(Value::as_u64).map(|value| value as u32),
                "quality": meta.get("quality").and_then(Value::as_str),
            }));
        }
        let artist_clean = artist.as_deref().and_then(clean_meta_text_str);
        let album_clean = album.as_deref().and_then(clean_meta_text_str);
        let quality = normalize_online_quality(quality.as_deref());
        let expected_duration = duration.filter(|value| *value > 0);
        let ext_clean = ext
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let mut prepared = prepare_online_audio(
            &app,
            &task,
            &source,
            &online_id,
            quality,
            ext_clean.as_deref(),
            expected_duration,
            &title_clean,
            artist_clean.as_deref(),
            album_clean.as_deref(),
        )
        .await?;
        let _ = task.progress(Some(100), "正在写入本地文件…").await;
        let size = if target_path.starts_with("content://") {
            let copied = crate::task_service::copy_file_to_android_uri(
                &prepared.temp_path,
                &target_path,
            )
            .await?;
            if copied != prepared.size {
                return Err(format!("保存的音频大小不一致：{copied} != {}", prepared.size));
            }
            copied
        } else {
            let target = PathBuf::from(&target_path);
            if let Some(parent) = target.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|err| format!("创建保存目录失败：{err}"))?;
                }
            }
            if target.exists() {
                fs::remove_file(&target)
                    .map_err(|err| format!("替换目标文件失败：{err}"))?;
            }
            match fs::rename(&prepared.temp_path, &target) {
                Ok(()) => {
                    prepared.disarm();
                }
                Err(_) => {
                    fs::copy(&prepared.temp_path, &target)
                        .map_err(|err| format!("保存音频文件失败：{err}"))?;
                }
            }
            let actual = fs::metadata(&target)
                .map_err(|err| format!("校验保存文件失败：{err}"))?
                .len();
            if actual != prepared.size {
                return Err(format!("保存的音频大小不一致：{actual} != {}", prepared.size));
            }
            actual
        };
        Ok(json!({
            "target": target_path,
            "size": size,
            "title": title_clean,
            "artist": artist_clean,
            "album": album_clean,
            "duration": prepared.duration,
            "format": prepared.ext,
            "bitrate": prepared.resolved.bitrate,
            "quality": prepared.resolved.quality,
        }))
    }
    .await;
    match result {
        Ok(value) => {
            task.finish(true, "已下载到本地").await;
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
pub async fn music_online_prepare_preview(
    app: AppHandle,
    source: String,
    online_id: String,
    title: String,
    artist: Option<String>,
    album: Option<String>,
    quality: Option<String>,
    duration: Option<i64>,
    ext: Option<String>,
) -> Result<Value, String> {
    let source = source.trim().to_ascii_lowercase();
    let online_id = online_id.trim().to_string();
    if online_id.is_empty() {
        return Err("在线歌曲 ID 无效".into());
    }
    let title_clean = clean_meta_text_str(&title).ok_or_else(|| "歌曲名不能为空".to_string())?;
    let artist_clean = artist.as_deref().and_then(clean_meta_text_str);
    let album_clean = album.as_deref().and_then(clean_meta_text_str);
    let quality = normalize_online_quality(quality.as_deref());
    let expected_duration = duration.filter(|value| *value > 0);
    let ext_clean = ext
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let task = BackgroundTask::start(
        "music-online-preview",
        &format!("试听准备 {}", title_clean),
        "正在解析在线音源…",
        Some(0),
    )
    .await;
    let result: Result<Value, String> = async {
        let mut prepared = prepare_online_audio(
            &app,
            &task,
            &source,
            &online_id,
            quality,
            ext_clean.as_deref(),
            expected_duration,
            &title_clean,
            artist_clean.as_deref(),
            album_clean.as_deref(),
        )
        .await?;
        let dir = online_preview_dir(&app)?;
        cleanup_online_previews(&dir);
        let id = preview_id();
        let file_name = format!("preview-{id}.{}", prepared.ext);
        let target = dir.join(&file_name);
        fs::rename(&prepared.temp_path, &target)
            .or_else(|_| {
                fs::copy(&prepared.temp_path, &target).map(|_| {
                    let _ = fs::remove_file(&prepared.temp_path);
                })
            })
            .map_err(|err| format!("保存试听文件失败：{err}"))?;
        prepared.disarm();
        let meta = json!({
            "id": id,
            "fileName": file_name,
            "path": target.to_string_lossy(),
            "source": source,
            "onlineId": online_id,
            "title": title_clean,
            "artist": artist_clean,
            "album": album_clean,
            "ext": prepared.ext,
            "size": prepared.size,
            "duration": prepared.duration,
            "quality": prepared.resolved.quality,
            "bitrate": prepared.resolved.bitrate,
            "audioQuality": prepared.quality,
            "tagsWritten": prepared.tags_written,
            "createdAt": now_millis(),
        });
        fs::write(
            online_preview_meta_path(&dir, &id),
            serde_json::to_vec(&meta).map_err(|e| e.to_string())?,
        )
        .map_err(|err| format!("保存试听信息失败：{err}"))?;
        Ok(meta)
    }
    .await;
    match result {
        Ok(value) => {
            task.finish(true, "试听已准备，可播放").await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn music_online_save_prepared(
    app: AppHandle,
    preview_id: String,
    folder: Option<String>,
) -> Result<Value, String> {
    let meta = read_online_preview_meta(&app, &preview_id)?;
    let source = meta.get("source").and_then(Value::as_str).unwrap_or("").to_string();
    let online_id = meta.get("onlineId").and_then(Value::as_str).unwrap_or("").to_string();
    let title = meta.get("title").and_then(Value::as_str).unwrap_or("未命名音乐").to_string();
    let artist = meta.get("artist").and_then(Value::as_str).map(str::to_string);
    let album = meta.get("album").and_then(Value::as_str).map(str::to_string);
    let ext = meta.get("ext").and_then(Value::as_str).unwrap_or("mp3").to_string();
    let size = meta.get("size").and_then(Value::as_u64).unwrap_or(0);
    let duration = meta.get("duration").and_then(Value::as_i64);
    let bitrate = meta.get("bitrate").and_then(Value::as_u64).map(|v| v as u32);
    let quality = meta.get("quality").and_then(Value::as_str).map(str::to_string);
    let tags_written = meta.get("tagsWritten").and_then(Value::as_bool).unwrap_or(false);
    let audio_quality: Option<AudioQualityInfo> = meta.get("audioQuality").and_then(|v| serde_json::from_value(v.clone()).ok());
    let file_path = meta.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    if file_path.is_empty() || !Path::new(&file_path).is_file() {
        return Err("预览文件不存在或已过期，请重新试听".into());
    }
    let cfg = baidu::ensure_config(&app, false)?;
    let folder = normalize_online_folder(folder.as_deref())?;
    let task = BackgroundTask::start("music-online", &format!("保存在线音乐 {}", title), "正在准备上传…", Some(0)).await;
    let result: Result<Value, String> = async {
        let base = corrected_music_filename(&format!("untitled.{ext}"), &title, artist.as_deref());
        let base = fit_music_filename(&base, 120);
        let rel = unique_music_rel(&app, &folder, &base).await?;
        let prepared = PreparedOnlineAudio {
            temp_path: PathBuf::from(&file_path),
            size,
            ext: ext.clone(),
            duration,
            resolved: music_online::ResolvedAudio {
                url: String::new(),
                format: ext.clone(),
                bitrate,
                size: Some(size),
                quality,
            },
            tags_written,
            quality: audio_quality,
            keep: true, // 由我们手动清理
        };
        let mut saved = save_online_audio(&app, &task, &cfg, &rel, &prepared, &title, artist.as_deref(), album.as_deref()).await?;
        remove_online_preview_files(&app, &preview_id);
        if let Some(obj) = saved.as_object_mut() {
            obj.insert("source".into(), json!(source));
            obj.insert("onlineId".into(), json!(online_id));
            obj.insert("folder".into(), json!(folder));
        }
        Ok(saved)
    }.await;
    match result {
        Ok(value) => { task.finish(true, "在线音乐已保存").await; Ok(value) }
        Err(err) => { task.finish(false, &err).await; Err(err) }
    }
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
    duration: Option<i64>,
    ext: Option<String>,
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
    let expected_duration = duration.filter(|value| *value > 0);
    let ext_clean = ext
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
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
            ext_clean.as_deref(),
            expected_duration,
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
    duration: Option<i64>,
    ext: Option<String>,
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
    let expected_duration = duration.filter(|value| *value > 0);
    let ext_clean = ext
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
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
            ext_clean.as_deref(),
            expected_duration,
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
        let new_id = saved
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !new_id.is_empty() && new_id != old_id {
            remove_cached_track_files(&app, &old_id);
        }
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
    fn corrected_music_filename_and_numbering() {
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
        assert_eq!(normalize_online_quality(None), "high");
        assert_eq!(normalize_online_quality(Some("standard")), "standard");
        assert_eq!(normalize_online_quality(Some("lossless")), "high");
        assert_eq!(normalize_online_quality(Some("unknown")), "high");
        assert_eq!(
            normalize_online_folder(Some("/周杰伦/叶惠美/")).unwrap(),
            "周杰伦/叶惠美"
        );
        assert!(normalize_online_folder(Some("../outside")).is_err());
        assert!(normalize_online_folder(Some(".hidden")).is_err());
    }

    #[test]
    fn online_preview_duration_detection() {
        assert!(online_audio_looks_like_preview(Some(30), Some(143)));
        assert!(online_audio_looks_like_preview(Some(45), Some(270)));
        assert!(!online_audio_looks_like_preview(Some(143), Some(143)));
        assert!(!online_audio_looks_like_preview(Some(120), Some(143)));
        assert!(!online_audio_looks_like_preview(Some(30), Some(45)));
        assert!(!online_audio_looks_like_preview(None, Some(143)));
        assert!(!online_audio_looks_like_preview(Some(30), None));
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
}
