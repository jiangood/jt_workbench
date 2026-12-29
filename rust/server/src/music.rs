use crate::http::{json_response, AppState};
use crate::log_warn;
use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    RANGE,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;

const MUSICDL_BRIDGE: &str = include_str!("../scripts/musicdl_bridge.py");
const MUSIC_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const MUSIC_CACHE_MAX_ENTRIES: usize = 600;
const DEFAULT_SEARCH_LIMIT: usize = 10;
const MAX_SEARCH_LIMIT: usize = 30;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(120);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const STREAM_CHUNK: usize = 64 * 1024;

struct SourceDef {
    alias: &'static str,
    class_name: &'static str,
    label: &'static str,
    description: &'static str,
}

const SOURCE_DEFS: &[SourceDef] = &[
    SourceDef {
        alias: "hk0",
        class_name: "Hk0MusicClient",
        label: "HK0 免费无损 API",
        description: "免费公开音乐接口（无需登录/Cookie），支持 FLAC 无损直链",
    },
    SourceDef {
        alias: "tunehub",
        class_name: "TuneHubMusicClient",
        label: "TuneHub 音乐",
        description: "免费音乐聚合解析，优先无损 FLAC/24bit",
    },
    SourceDef {
        alias: "gdstudio",
        class_name: "GDStudioMusicClient",
        label: "GD 音乐台",
        description: "免费音乐聚合解析，优先最高音质无损",
    },
    SourceDef {
        alias: "xiaobai",
        class_name: "XiaoBaiMusicClient",
        label: "小白音乐",
        description: "免费音乐聚合解析，支持无损直链",
    },
    SourceDef {
        alias: "jamendo",
        class_name: "JamendoMusicClient",
        label: "Jamendo",
        description: "完全免费 CC 授权音乐，优先无损 FLAC",
    },
    SourceDef {
        alias: "ccmixter",
        class_name: "CCMixterMusicClient",
        label: "ccMixter",
        description: "完全免费 CC 授权混音社区，支持无损 FLAC",
    },
    SourceDef {
        alias: "opengameart",
        class_name: "OpenGameArtMusicClient",
        label: "OpenGameArt",
        description: "免费开源游戏/背景音乐，优先无损 FLAC/WAV",
    },
    SourceDef {
        alias: "fma",
        class_name: "FMAMusicClient",
        label: "Free Music Archive",
        description: "免费 CC 授权音乐库，优先无损 FLAC",
    },
    SourceDef {
        alias: "wikimedia",
        class_name: "WikimediaCommonsMusicClient",
        label: "维基共享资源",
        description: "自由版权音频资源，优先无损 FLAC/OGG",
    },
];

const DEFAULT_SOURCE_ALIASES: &[&str] = &["hk0", "tunehub", "gdstudio"];

#[derive(Clone)]
pub struct MusicCacheEntry {
    pub source: String,
    pub song_info: Value,
    pub created: Instant,
}

#[derive(Default)]
pub struct MusicCache {
    entries: HashMap<String, MusicCacheEntry>,
}

impl MusicCache {
    pub fn insert(&mut self, token: String, source: String, song_info: Value, now: Instant) {
        self.prune(now);
        while self.entries.len() >= MUSIC_CACHE_MAX_ENTRIES {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.created)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.entries.remove(&oldest);
        }
        self.entries.insert(
            token,
            MusicCacheEntry {
                source,
                song_info,
                created: now,
            },
        );
    }

    pub fn get(&mut self, token: &str, now: Instant) -> Option<MusicCacheEntry> {
        let expired = self
            .entries
            .get(token)
            .map(|entry| now.saturating_duration_since(entry.created) > MUSIC_CACHE_TTL)
            .unwrap_or(false);
        if expired {
            self.entries.remove(token);
            return None;
        }
        self.entries.get(token).cloned()
    }

    fn prune(&mut self, now: Instant) {
        self.entries
            .retain(|_, entry| now.saturating_duration_since(entry.created) <= MUSIC_CACHE_TTL);
    }
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Deserialize)]
pub struct MusicSearchQuery {
    keyword: Option<String>,
    source: Option<String>,
    sources: Option<String>,
    limit: Option<usize>,
    title: Option<String>,
    artist: Option<String>,
    include_covers: Option<bool>,
}

#[derive(Deserialize)]
pub struct MusicDownloadQuery {
    token: Option<String>,
    /// 为 true 时以内联方式返回（用于浏览器内试听），不强制下载附件。
    inline: Option<bool>,
}

fn env_non_empty(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn source_by_alias(alias: &str) -> Option<&'static SourceDef> {
    SOURCE_DEFS
        .iter()
        .find(|def| def.alias.eq_ignore_ascii_case(alias.trim()))
}

fn source_by_class(class_name: &str) -> Option<&'static SourceDef> {
    SOURCE_DEFS
        .iter()
        .find(|def| def.class_name.eq_ignore_ascii_case(class_name.trim()))
}

fn default_sources() -> Vec<&'static SourceDef> {
    if let Some(raw) = env_non_empty("JT_MUSIC_SOURCES") {
        let parsed = parse_source_list(&raw);
        if let Ok(defs) = parsed {
            if !defs.is_empty() {
                return defs;
            }
        }
    }
    DEFAULT_SOURCE_ALIASES
        .iter()
        .filter_map(|alias| source_by_alias(alias))
        .collect()
}

/// Parse a comma separated source list (aliases or musicdl class names).
fn parse_source_list(raw: &str) -> Result<Vec<&'static SourceDef>, String> {
    let mut defs: Vec<&'static SourceDef> = Vec::new();
    for part in raw.split(',') {
        let name = part.trim();
        if name.is_empty() {
            continue;
        }
        let def = source_by_alias(name).or_else(|| source_by_class(name));
        let Some(def) = def else {
            let available = SOURCE_DEFS
                .iter()
                .map(|item| item.alias)
                .collect::<Vec<_>>()
                .join("、");
            return Err(format!("不支持的来源：{name}；可用来源：{available}"));
        };
        if !defs.iter().any(|item| item.alias == def.alias) {
            defs.push(def);
        }
    }
    Ok(defs)
}

fn requested_sources(
    source: Option<&str>,
    sources: Option<&str>,
) -> Result<Vec<&'static SourceDef>, String> {
    let raw = sources
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| source.map(str::trim).filter(|value| !value.is_empty()));
    match raw {
        Some(value) => {
            let defs = parse_source_list(value)?;
            if defs.is_empty() {
                return Err("请至少指定一个音乐来源".into());
            }
            Ok(defs)
        }
        None => Ok(default_sources()),
    }
}

fn parse_limit(limit: Option<usize>) -> usize {
    limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT)
}

fn normalize_ext(raw: Option<&str>) -> String {
    raw.unwrap_or("")
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase()
}

fn is_lossless_ext(ext: &str) -> bool {
    matches!(
        ext,
        "flac" | "wav" | "aiff" | "aif" | "alac" | "ape" | "wv" | "tta" | "dsf" | "dff"
    )
}

fn quality_label(ext: &str, bitrate: Option<i64>) -> String {
    match ext {
        "flac" => "FLAC 无损".to_string(),
        "wav" => "WAV 无损".to_string(),
        "aiff" | "aif" => "AIFF 无损".to_string(),
        "alac" => "ALAC 无损".to_string(),
        "ape" => "APE 无损".to_string(),
        "wv" => "WavPack 无损".to_string(),
        "mp3" => match bitrate {
            Some(value) if value >= 192 => format!("MP3 · {value}kbps"),
            Some(value) if value > 0 => format!("MP3 · {value}kbps"),
            _ => "MP3".to_string(),
        },
        "m4a" | "aac" => match bitrate {
            Some(value) if value > 0 => format!("{} · {value}kbps", ext.to_ascii_uppercase()),
            _ => ext.to_ascii_uppercase(),
        },
        "" => "未知格式".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

fn audio_content_type(ext: &str) -> &'static str {
    match ext {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "m4a" | "mp4" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        _ => "application/octet-stream",
    }
}

fn json_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn json_i64(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number.as_i64().or_else(|| {
            number
                .as_f64()
                .filter(|value| value.is_finite() && *value > 0.0)
                .map(|value| value.round() as i64)
        }),
        Value::String(text) => text.trim().parse::<f64>().ok().and_then(|value| {
            if value > 0.0 {
                Some(value.round() as i64)
            } else {
                None
            }
        }),
        _ => None,
    }
}

fn safe_download_name(title: &str, artist: &str, ext: &str) -> String {
    let clean = |text: &str| {
        text.chars()
            .filter(|ch| {
                !ch.is_control()
                    && !matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            })
            .collect::<String>()
            .trim()
            .to_string()
    };
    let title = clean(title);
    let artist = clean(artist);
    let base = match (title.is_empty(), artist.is_empty()) {
        (false, false) => format!("{title} - {artist}"),
        (false, true) => title,
        (true, false) => artist,
        (true, true) => "music".to_string(),
    };
    let extension = if ext.is_empty() { "audio" } else { ext };
    format!(
        "{}.{}",
        base.chars().take(120).collect::<String>(),
        extension
    )
}

fn content_disposition(file_name: &str) -> Option<HeaderValue> {
    let encoded = url::form_urlencoded::byte_serialize(file_name.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    let fallback = {
        let mut out = String::new();
        for ch in file_name.chars() {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                out.push(ch);
            } else {
                out.push('_');
            }
        }
        if out.trim_matches(['_', '.', '-']).is_empty() {
            "music.audio".to_string()
        } else {
            out
        }
    };
    HeaderValue::from_str(&format!(
        "attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"
    ))
    .ok()
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", std::process::id(), nanos, counter)
}

fn new_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let counter = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Sha256::new();
    hasher.update(format!("{}-{}-{}", std::process::id(), nanos, counter).as_bytes());
    let digest = hasher.finalize();
    digest
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn create_temp_dir(data_dir: &Path) -> Result<(PathBuf, TempDirGuard), String> {
    let base = data_dir.join("music-temp");
    std::fs::create_dir_all(&base).map_err(|err| format!("创建音乐临时目录失败：{err}"))?;
    let dir = base.join(unique_suffix());
    std::fs::create_dir_all(&dir).map_err(|err| format!("创建音乐临时目录失败：{err}"))?;
    Ok((dir.clone(), TempDirGuard(dir)))
}

async fn run_bridge(
    mode: &str,
    request: &Value,
    work_dir: &Path,
    timeout: Duration,
) -> Result<Value, String> {
    let output_path = work_dir.join("bridge-result.json");
    let python = env_non_empty("JT_MUSICDL_PYTHON").unwrap_or_else(|| "python3".to_string());
    let mut command = Command::new(python);
    command
        .arg("-c")
        .arg(MUSICDL_BRIDGE)
        .arg(mode)
        .arg(&output_path)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|err| format!("启动音乐解析进程失败（请确认已安装 python3 与 musicdl）：{err}"))?;
    let input = serde_json::to_vec(request).map_err(|err| err.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(&input).await;
            let _ = stdin.shutdown().await;
        });
    }
    let output = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) => return Err(format!("音乐解析进程执行失败：{err}")),
        Err(_) => return Err("音乐解析超时，请稍后重试".into()),
    };
    let value = match std::fs::read_to_string(&output_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        Some(value) => value,
        None => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let tail = stderr
                .lines()
                .rev()
                .take(8)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n");
            let detail = if tail.trim().is_empty() {
                format!("退出状态 {}", output.status)
            } else {
                tail.trim().to_string()
            };
            return Err(format!("音乐解析进程未返回结果：{detail}"));
        }
    };
    if value.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(value.get("data").cloned().unwrap_or(Value::Null))
    } else {
        let error = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("未知错误");
        Err(format!("musicdl 执行失败：{error}"))
    }
}

fn sources_value() -> Value {
    json!(SOURCE_DEFS
        .iter()
        .map(|def| json!({
            "id": def.alias,
            "name": def.label,
            "description": def.description,
            "musicdlSource": def.class_name,
        }))
        .collect::<Vec<_>>())
}

/// GET /api/v1/music/sources
pub async fn list_sources_handler(State(_state): State<AppState>) -> Response {
    let defaults = default_sources()
        .iter()
        .map(|def| def.alias)
        .collect::<Vec<_>>();
    json_response(
        StatusCode::OK,
        json!({
            "sources": sources_value(),
            "defaults": defaults,
        }),
    )
}

/// GET /api/v1/music/search?keyword=...&sources=tunehub,gdstudio&limit=10
pub async fn search_handler(
    State(state): State<AppState>,
    Query(query): Query<MusicSearchQuery>,
) -> Response {
    let keyword = query.keyword.as_deref().map(str::trim).unwrap_or("");
    if keyword.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "请输入搜索关键词", "code": "invalid_keyword"}),
        );
    }
    if keyword.chars().count() > 200 {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "搜索关键词过长（最多 200 字符）", "code": "keyword_too_long"}),
        );
    }
    let defs = match requested_sources(query.source.as_deref(), query.sources.as_deref()) {
        Ok(defs) => defs,
        Err(message) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error": message, "code": "invalid_source", "sources": sources_value()}),
            );
        }
    };
    let limit = parse_limit(query.limit);
    let (work_dir, _guard) = match create_temp_dir(&state.data_dir) {
        Ok(value) => value,
        Err(message) => {
            return json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": message}));
        }
    };
    let request = json!({
        "keyword": keyword,
        "title": query.title.as_deref().map(str::trim).unwrap_or(""),
        "artist": query.artist.as_deref().map(str::trim).unwrap_or(""),
        "includeCovers": query.include_covers.unwrap_or(false),
        "sources": defs.iter().map(|def| def.class_name).collect::<Vec<_>>(),
        "limit": limit,
        "workDir": work_dir.to_string_lossy(),
    });
    let data = match run_bridge("search", &request, &work_dir, SEARCH_TIMEOUT).await {
        Ok(data) => data,
        Err(message) => {
            log_warn!("音乐搜索失败（{keyword}）：{message}");
            return json_response(StatusCode::BAD_GATEWAY, json!({"error": message}));
        }
    };
    let raw_items = data
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let errors = data
        .get("errors")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let class = item.get("source").and_then(Value::as_str).unwrap_or("");
                    let source = source_by_class(class)
                        .map(|def| def.alias.to_string())
                        .unwrap_or_else(|| class.to_string());
                    let message = item
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("搜索失败")
                        .to_string();
                    Some(json!({"source": source, "message": message}))
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut items: Vec<Value> = Vec::new();
    {
        let mut cache = state.music_cache.lock().await;
        let now = Instant::now();
        for item in &raw_items {
            let Some(song_info) = item.get("songInfo").cloned() else {
                continue;
            };
            let class = item
                .get("musicdlSource")
                .and_then(Value::as_str)
                .unwrap_or("");
            let Some(def) = source_by_class(class) else {
                continue;
            };
            let token = new_token();
            cache.insert(token.clone(), def.alias.to_string(), song_info, now);
            let ext = normalize_ext(item.get("ext").and_then(Value::as_str));
            let lossless = is_lossless_ext(&ext);
            let bitrate = json_i64(item.get("bitrate"));
            let duration = json_i64(item.get("duration"));
            let size = json_i64(item.get("size"));
            items.push(json!({
                "id": token,
                "source": def.alias,
                "sourceName": def.label,
                "rootSource": item.get("rootSource").cloned().unwrap_or(Value::Null),
                "title": json_string(item.get("title")).unwrap_or_else(|| "未命名音乐".to_string()),
                "artist": json_string(item.get("artist")),
                "album": json_string(item.get("album")),
                "duration": duration,
                "ext": ext,
                "lossless": lossless,
                "bitrate": bitrate,
                "size": size,
                "quality": quality_label(&ext, bitrate),
                "cover": json_string(item.get("cover")),
            }));
        }
    }
    // 无损结果优先展示，其余保持各来源原有顺序。
    items.sort_by_key(|item| {
        !item
            .get("lossless")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    });
    json_response(
        StatusCode::OK,
        json!({
            "items": items,
            "errors": errors,
            "sources": defs.iter().map(|def| def.alias).collect::<Vec<_>>(),
        }),
    )
}

/// GET /api/v1/music/download?token=...
/// 下载令牌来自 /api/v1/music/search 返回的 id，响应体为音频文件流。
pub async fn download_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<MusicDownloadQuery>,
) -> Response {
    let token = query.token.as_deref().map(str::trim).unwrap_or("");
    if token.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "缺少下载令牌 token", "code": "invalid_token"}),
        );
    }
    let entry = {
        let mut cache = state.music_cache.lock().await;
        cache.get(token, Instant::now())
    };
    let Some(entry) = entry else {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({"error": "下载令牌无效或已过期，请重新搜索", "code": "token_expired"}),
        );
    };
    let (work_dir, guard) = match create_temp_dir(&state.data_dir) {
        Ok(value) => value,
        Err(message) => {
            return json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": message}));
        }
    };
    let request = json!({
        "songInfo": entry.song_info,
        "workDir": work_dir.to_string_lossy(),
    });
    let data = match run_bridge("download", &request, &work_dir, DOWNLOAD_TIMEOUT).await {
        Ok(data) => data,
        Err(message) => {
            log_warn!("音乐下载失败（{}）：{message}", entry.source);
            return json_response(StatusCode::BAD_GATEWAY, json!({"error": message}));
        }
    };
    let Some(path_text) = data.get("path").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({"error": "音乐下载失败：未返回音频文件"}),
        );
    };
    let (canonical_root, canonical_file) = match (
        std::fs::canonicalize(&work_dir),
        std::fs::canonicalize(Path::new(path_text)),
    ) {
        (Ok(root), Ok(file)) if file.starts_with(&root) => (root, file),
        _ => {
            return json_response(
                StatusCode::BAD_GATEWAY,
                json!({"error": "音乐下载失败：临时文件路径无效"}),
            );
        }
    };
    let _ = canonical_root;
    let metadata = match std::fs::metadata(&canonical_file) {
        Ok(metadata) => metadata,
        Err(err) => {
            return json_response(
                StatusCode::BAD_GATEWAY,
                json!({"error": format!("音乐下载失败：读取临时文件失败：{err}")}),
            );
        }
    };
    let size = metadata.len();
    if size == 0 {
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({"error": "音乐下载失败：音频文件为空"}),
        );
    }
    let mut file = match tokio::fs::File::open(&canonical_file).await {
        Ok(file) => file,
        Err(err) => {
            return json_response(
                StatusCode::BAD_GATEWAY,
                json!({"error": format!("音乐下载失败：打开音频文件失败：{err}")}),
            );
        }
    };
    let ext = normalize_ext(data.get("ext").and_then(Value::as_str));
    let title = json_string(data.get("title"))
        .or_else(|| {
            json_string(Some(
                &entry
                    .song_info
                    .get("song_name")
                    .cloned()
                    .unwrap_or(Value::Null),
            ))
        })
        .unwrap_or_else(|| "音乐".to_string());
    let artist = json_string(data.get("artist"))
        .or_else(|| {
            json_string(Some(
                &entry
                    .song_info
                    .get("singers")
                    .cloned()
                    .unwrap_or(Value::Null),
            ))
        })
        .unwrap_or_default();
    let download_name = safe_download_name(&title, &artist, &ext);

    // 支持单段 Range，便于 WebView 音频试听拖动/探测。
    let mut range_start: u64 = 0;
    let mut range_end: u64 = size.saturating_sub(1);
    let mut partial = false;
    if let Some(range_value) = headers.get(RANGE).and_then(|value| value.to_str().ok()) {
        if let Some(spec) = range_value.trim().strip_prefix("bytes=") {
            let spec = spec.split(',').next().unwrap_or("").trim();
            if let Some((start_text, end_text)) = spec.split_once('-') {
                let start_text = start_text.trim();
                let end_text = end_text.trim();
                let parsed = if start_text.is_empty() {
                    // suffix range: bytes=-N
                    end_text.parse::<u64>().ok().and_then(|len| {
                        if len == 0 {
                            None
                        } else {
                            let len = len.min(size);
                            Some((size - len, size - 1))
                        }
                    })
                } else {
                    start_text.parse::<u64>().ok().map(|start| {
                        let end = if end_text.is_empty() {
                            size.saturating_sub(1)
                        } else {
                            end_text
                                .parse::<u64>()
                                .unwrap_or(size.saturating_sub(1))
                                .min(size.saturating_sub(1))
                        };
                        (start, end)
                    })
                };
                if let Some((start, end)) = parsed {
                    if start >= size || start > end {
                        let mut resp = json_response(
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            json!({"error": "Range 不合法"}),
                        );
                        if let Ok(value) = HeaderValue::from_str(&format!("bytes */{size}")) {
                            resp.headers_mut().insert(CONTENT_RANGE, value);
                        }
                        return resp;
                    }
                    range_start = start;
                    range_end = end.min(size.saturating_sub(1));
                    partial = true;
                }
            }
        }
    }
    if partial && range_start > 0 {
        use tokio::io::AsyncSeekExt;
        if let Err(err) = file.seek(std::io::SeekFrom::Start(range_start)).await {
            return json_response(
                StatusCode::BAD_GATEWAY,
                json!({"error": format!("音乐下载失败：读取音频文件失败：{err}")}),
            );
        }
    }
    let bytes_to_send = range_end.saturating_sub(range_start).saturating_add(1);
    let guard = Arc::new(guard);
    let stream = futures_util::stream::unfold(
        (file, guard, bytes_to_send),
        |(mut file, guard, remaining)| async move {
            use tokio::io::AsyncReadExt;
            if remaining == 0 {
                return None;
            }
            let chunk = remaining.min(STREAM_CHUNK as u64) as usize;
            let mut buf = vec![0u8; chunk];
            match file.read(&mut buf).await {
                Ok(0) => None,
                Ok(read) => {
                    buf.truncate(read);
                    let next = remaining.saturating_sub(read as u64);
                    Some((Ok::<Bytes, std::io::Error>(Bytes::from(buf)), (file, guard, next)))
                }
                Err(err) => Some((Err(err), (file, guard, 0))),
            }
        },
    );
    let mut resp = Response::new(Body::from_stream(stream));
    *resp.status_mut() = if partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let response_headers = resp.headers_mut();
    response_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response_headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    response_headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(audio_content_type(&ext)),
    );
    if let Ok(value) = HeaderValue::from_str(&bytes_to_send.to_string()) {
        response_headers.insert(CONTENT_LENGTH, value);
    }
    if partial {
        if let Ok(value) =
            HeaderValue::from_str(&format!("bytes {range_start}-{range_end}/{size}"))
        {
            response_headers.insert(CONTENT_RANGE, value);
        }
    }
    // 试听场景由 WebView 跨源播放，需要 CORS；inline=1 时不强制附件下载。
    response_headers.insert(
        axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    let inline = query.inline.unwrap_or(false);
    if !inline {
        if let Some(value) = content_disposition(&download_name) {
            response_headers.insert(CONTENT_DISPOSITION, value);
        }
    } else if let Ok(value) = HeaderValue::from_str(&format!(
        "inline; filename=\"{}\"",
        {
            let mut out = String::new();
            for ch in download_name.chars() {
                if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                    out.push(ch);
                } else {
                    out.push('_');
                }
            }
            if out.trim_matches(['_', '.', '-']).is_empty() {
                "music.audio".to_string()
            } else {
                out
            }
        }
    )) {
        response_headers.insert(CONTENT_DISPOSITION, value);
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_list_accepts_alias_and_class_name() {
        let defs = parse_source_list("tunehub, JamendoMusicClient, tunehub").unwrap();
        assert_eq!(defs.len(), 2);
        assert_eq!(defs[0].alias, "tunehub");
        assert_eq!(defs[1].alias, "jamendo");
        assert!(parse_source_list("netease").is_err());
    }

    #[test]
    fn defaults_do_not_include_mainstream_sources() {
        let source = env::var("JT_MUSIC_SOURCES").unwrap_or_default();
        if source.trim().is_empty() {
            let defaults = default_sources();
            let aliases: Vec<&str> = defaults.iter().map(|def| def.alias).collect();
            assert!(aliases.contains(&"hk0"));
            assert!(!aliases
                .iter()
                .any(|alias| matches!(*alias, "netease" | "qq" | "kuwo" | "kugou")));
        }
    }

    #[test]
    fn quality_and_lossless_helpers() {
        assert!(is_lossless_ext("flac"));
        assert!(is_lossless_ext("wav"));
        assert!(!is_lossless_ext("mp3"));
        assert_eq!(quality_label("flac", None), "FLAC 无损");
        assert_eq!(quality_label("mp3", Some(128)), "MP3 · 128kbps");
        assert_eq!(normalize_ext(Some(".FLAC")), "flac");
        assert_eq!(audio_content_type("flac"), "audio/flac");
    }

    #[test]
    fn cache_expires_entries_and_returns_clone() {
        let mut cache = MusicCache::default();
        let now = Instant::now();
        cache.insert("abc".into(), "tunehub".into(), json!({"a": 1}), now);
        let found = cache.get("abc", now + Duration::from_secs(5)).unwrap();
        assert_eq!(found.source, "tunehub");
        assert_eq!(found.song_info, json!({"a": 1}));
        assert!(cache
            .get("abc", now + MUSIC_CACHE_TTL + Duration::from_secs(1))
            .is_none());
    }

    #[test]
    fn download_name_and_disposition_are_safe() {
        assert_eq!(
            safe_download_name("晴天/测试", "周杰伦", "flac"),
            "晴天测试 - 周杰伦.flac"
        );
        let value = content_disposition("晴天.flac").unwrap();
        let text = value.to_str().unwrap();
        assert!(text.contains("filename*=UTF-8''"));
    }
}
