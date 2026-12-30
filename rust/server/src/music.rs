use crate::http::{json_response, AppState};
use crate::{log_info, log_warn};
use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    RANGE,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;

const MUSICDL_BRIDGE: &str = include_str!("../scripts/musicdl_bridge.py");
const MUSIC_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const MUSIC_CACHE_MAX_ENTRIES: usize = 600;
const DEFAULT_SEARCH_LIMIT: usize = 10;
const MAX_SEARCH_LIMIT: usize = 30;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(120);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const GOMUSICDL_SEARCH_TIMEOUT: Duration = Duration::from_secs(30);
const GOMUSICDL_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const STREAM_CHUNK: usize = 64 * 1024;

const GOMUSICDL_ALIAS: &str = "gomusicdl";
const GOMUSICDL_CLASS: &str = "GoMusicDlClient";
const GOMUSICDL_DEFAULT_PORT: &str = "18082";

static EMBEDDED_GO_MUSIC_DL_URL: OnceLock<String> = OnceLock::new();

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
        alias: GOMUSICDL_ALIAS,
        class_name: GOMUSICDL_CLASS,
        label: "go-music-dl",
        description: "通过 go-music-dl 服务聚合搜索/下载（支持网易云、QQ、酷狗、酷我、咪咕等，可继承其 Cookie/音质配置）",
    },
];

const DEFAULT_SOURCE_ALIASES: &[&str] = &["hk0"];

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

fn go_music_dl_configured() -> bool {
    go_music_dl_base_url().is_some()
}

fn source_available(def: &SourceDef) -> bool {
    def.alias != GOMUSICDL_ALIAS || go_music_dl_configured()
}

fn default_sources() -> Vec<&'static SourceDef> {
    if let Some(raw) = env_non_empty("JT_MUSIC_SOURCES") {
        let parsed = parse_source_list(&raw);
        if let Ok(defs) = parsed {
            if !defs.is_empty() {
                let available = defs
                    .into_iter()
                    .filter(|def| source_available(def))
                    .collect::<Vec<_>>();
                if !available.is_empty() {
                    return available;
                }
            }
        }
    }
    let mut defs = DEFAULT_SOURCE_ALIASES
        .iter()
        .filter_map(|alias| source_by_alias(alias))
        .collect::<Vec<_>>();
    if go_music_dl_configured() && !defs.iter().any(|def| def.alias == GOMUSICDL_ALIAS) {
        if let Some(def) = source_by_alias(GOMUSICDL_ALIAS) {
            defs.push(def);
        }
    }
    defs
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

fn normalize_go_music_dl_base(raw: &str) -> Option<String> {
    let mut base = raw.trim().trim_end_matches('/').to_string();
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return None;
    }
    if let Ok(parsed) = url::Url::parse(&base) {
        if parsed.path().is_empty() || parsed.path() == "/" {
            base.push_str("/music");
        }
    }
    Some(base.trim_end_matches('/').to_string())
}

fn go_music_dl_base_url() -> Option<String> {
    if let Some(raw) = env_non_empty("JT_GO_MUSIC_DL_URL") {
        return normalize_go_music_dl_base(&raw);
    }
    EMBEDDED_GO_MUSIC_DL_URL.get().cloned()
}

fn go_music_dl_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        let certs: Vec<reqwest::Certificate> = webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .filter_map(|cert| reqwest::Certificate::from_der(cert.as_ref()).ok())
            .collect();
        reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (compatible; jt-workbench-music/1.0)")
            .tls_certs_only(certs)
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .timeout(GOMUSICDL_DOWNLOAD_TIMEOUT)
            .build()
            .expect("build go-music-dl client")
    })
}

fn spawn_go_music_dl_child(
    bin: &str,
    work_dir: &Path,
    port: &str,
) -> std::io::Result<tokio::process::Child> {
    let mut command = Command::new(bin);
    command
        .arg("web")
        .arg("--port")
        .arg(port)
        .arg("--no-browser")
        .arg("--base-path")
        .arg("/music")
        .current_dir(work_dir)
        .env("MUSIC_DL_CONFIG_DB", work_dir.join("settings.db"))
        .env("MUSIC_DL_FAVORITES_DB", work_dir.join("favorites.db"))
        .env("TZ", "Asia/Shanghai")
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    command.spawn()
}

async fn wait_go_music_dl_health(base: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(response) = go_music_dl_client()
            .get(format!("{base}/healthz"))
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            if response.status().is_success() {
                return true;
            }
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn supervise_embedded_go_music_dl(
    bin: String,
    work_dir: PathBuf,
    port: String,
    base: String,
    first: tokio::process::Child,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) {
    let mut child = first;
    loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    return;
                }
            }
            status = child.wait() => {
                if *shutdown.borrow() {
                    return;
                }
                log_warn!("内置 go-music-dl 退出（{status:?}），2 秒后重启");
            }
        }
        loop {
            if *shutdown.borrow() {
                return;
            }
            match spawn_go_music_dl_child(&bin, &work_dir, &port) {
                Ok(next) => {
                    child = next;
                    log_info!("内置 go-music-dl 已重启：{base}");
                    break;
                }
                Err(err) => {
                    log_warn!("重启内置 go-music-dl 失败：{err}，2 秒后重试");
                }
            }
            tokio::select! {
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        return;
                    }
                }
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            }
        }
    }
}

/// 在同一后端容器内启动自带的 go-music-dl Web 服务，由 jt-server 托管并自动重启。
/// 显式设置 JT_GO_MUSIC_DL_URL 时优先使用外部地址；设置 JT_GO_MUSIC_DL_EMBED=0 可关闭内置启动。
pub async fn start_embedded_go_music_dl(
    data_dir: &Path,
    shutdown: tokio::sync::watch::Receiver<bool>,
) {
    if env_non_empty("JT_GO_MUSIC_DL_URL").is_some() {
        return;
    }
    if let Some(raw) = env_non_empty("JT_GO_MUSIC_DL_EMBED") {
        if matches!(
            raw.to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        ) {
            return;
        }
    }
    let port = env_non_empty("JT_GO_MUSIC_DL_PORT")
        .unwrap_or_else(|| GOMUSICDL_DEFAULT_PORT.to_string());
    if port.parse::<u16>().is_err() {
        log_warn!("JT_GO_MUSIC_DL_PORT 无效（{port}），跳过内置 go-music-dl 启动");
        return;
    }
    let work_dir = data_dir.join("music-dl");
    if let Err(err) = std::fs::create_dir_all(&work_dir) {
        log_warn!(
            "创建 go-music-dl 数据目录失败（{}）：{err}",
            work_dir.display()
        );
        return;
    }
    let bin = env_non_empty("JT_GO_MUSIC_DL_BIN").unwrap_or_else(|| "music-dl".to_string());
    let first = match spawn_go_music_dl_child(&bin, &work_dir, &port) {
        Ok(child) => child,
        Err(err) => {
            if err.kind() == std::io::ErrorKind::NotFound {
                log_info!("未找到内置 go-music-dl（{bin}），跳过自动启动");
            } else {
                log_warn!("启动内置 go-music-dl 失败（{bin}）：{err}");
            }
            return;
        }
    };
    let base = format!("http://127.0.0.1:{port}/music");
    let _ = EMBEDDED_GO_MUSIC_DL_URL.set(base.clone());
    if wait_go_music_dl_health(&base, Duration::from_secs(10)).await {
        log_info!(
            "内置 go-music-dl 已就绪：{base}（数据目录 {}）",
            work_dir.display()
        );
    } else {
        log_warn!("内置 go-music-dl 健康检查超时（{base}），将继续在后台运行并自动重启");
    }
    tokio::spawn(supervise_embedded_go_music_dl(
        bin, work_dir, port, base, first, shutdown,
    ));
}

fn decode_html_entities(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(index) = rest.find('&') {
        out.push_str(&rest[..index]);
        let after = &rest[index + 1..];
        if let Some(end) = after.find(';') {
            if end <= 12 {
                let entity = &after[..end];
                let decoded = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    "nbsp" => Some(' '),
                    _ => {
                        if let Some(number) = entity
                            .strip_prefix("#x")
                            .or_else(|| entity.strip_prefix("#X"))
                        {
                            u32::from_str_radix(number, 16)
                                .ok()
                                .and_then(char::from_u32)
                        } else if let Some(number) = entity.strip_prefix('#') {
                            number.parse::<u32>().ok().and_then(char::from_u32)
                        } else {
                            None
                        }
                    }
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    rest = &after[end + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn parse_html_tag_attrs(tag: &str) -> HashMap<String, String> {
    let bytes = tag.as_bytes();
    let mut attrs = HashMap::new();
    let len = bytes.len();
    let mut i = 0;
    if bytes.first() == Some(&b'<') {
        i = 1;
        while i < len && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b'_')) {
            i += 1;
        }
    }
    while i < len {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len || bytes[i] == b'>' {
            break;
        }
        let start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'=' | b'>' | b'/')
        {
            i += 1;
        }
        if i == start {
            i += 1;
            continue;
        }
        let name = tag[start..i].to_ascii_lowercase();
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let value_start = i;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                let value = &tag[value_start..i];
                if i < len {
                    i += 1;
                }
                attrs.insert(name, decode_html_entities(value));
            } else {
                let value_start = i;
                while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                attrs.insert(name, decode_html_entities(&tag[value_start..i]));
            }
        } else {
            attrs.insert(name, String::new());
        }
    }
    attrs
}

#[derive(Debug, Default)]
struct GoMusicDlSong {
    id: String,
    source: String,
    name: String,
    artist: String,
    album: String,
    duration: Option<i64>,
    cover: Option<String>,
    extra: Value,
    ext: Option<String>,
    bitrate: Option<i64>,
    size: Option<i64>,
}

fn parse_positive_i64_text(raw: &str) -> Option<i64> {
    raw.trim().parse::<f64>().ok().and_then(|value| {
        if value.is_finite() && value > 0.0 {
            Some(value.round() as i64)
        } else {
            None
        }
    })
}

fn valid_audio_ext(ext: &str) -> Option<String> {
    let ext = normalize_ext(Some(ext));
    if !ext.is_empty()
        && ext.len() <= 8
        && ext
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
    {
        Some(ext)
    } else {
        None
    }
}

fn parse_go_music_dl_cards(html: &str) -> Vec<GoMusicDlSong> {
    let bytes = html.as_bytes();
    let mut songs = Vec::new();
    let mut pos = 0;
    while let Some(relative) = html[pos..].find("<li") {
        let start = pos + relative;
        let after = start + 3;
        if after < bytes.len()
            && !(bytes[after].is_ascii_whitespace() || matches!(bytes[after], b'>' | b'/'))
        {
            pos = after;
            continue;
        }
        let mut i = after;
        let mut quote: Option<u8> = None;
        while i < bytes.len() {
            let byte = bytes[i];
            if let Some(active) = quote {
                if byte == active {
                    quote = None;
                }
            } else if byte == b'"' || byte == b'\'' {
                quote = Some(byte);
            } else if byte == b'>' {
                break;
            }
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let tag = &html[start..=i];
        pos = i + 1;
        let attrs = parse_html_tag_attrs(tag);
        let class = attrs.get("class").map(String::as_str).unwrap_or("");
        if !class.split_whitespace().any(|item| item == "song-card") {
            continue;
        }
        let id = attrs.get("data-id").map(|v| v.trim().to_string()).unwrap_or_default();
        let source = attrs
            .get("data-source")
            .map(|v| v.trim().to_string())
            .unwrap_or_default();
        let name = attrs.get("data-name").map(|v| v.trim().to_string()).unwrap_or_default();
        if id.is_empty() || source.is_empty() || name.is_empty() {
            continue;
        }
        let artist = attrs
            .get("data-artist")
            .map(|v| v.trim().to_string())
            .unwrap_or_default();
        let album = attrs
            .get("data-album")
            .map(|v| v.trim().to_string())
            .unwrap_or_default();
        let duration = attrs
            .get("data-duration")
            .and_then(|v| parse_positive_i64_text(v));
        let cover = attrs
            .get("data-cover")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let raw_extra = attrs
            .get("data-extra")
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .unwrap_or(Value::Null);
        let extra = if raw_extra.is_object() {
            raw_extra
        } else {
            json!({})
        };
        let ext = extra
            .get("ext")
            .or_else(|| extra.get("format"))
            .and_then(Value::as_str)
            .and_then(valid_audio_ext);
        let bitrate = attrs
            .get("data-sort-bitrate")
            .and_then(|v| parse_positive_i64_text(v))
            .or_else(|| json_i64(extra.get("bitrate")));
        let size = attrs
            .get("data-sort-size")
            .and_then(|v| parse_positive_i64_text(v))
            .or_else(|| json_i64(extra.get("size")));
        songs.push(GoMusicDlSong {
            id,
            source,
            name,
            artist,
            album,
            duration,
            cover,
            extra,
            ext,
            bitrate,
            size,
        });
    }
    songs
}

const COVER_MARKERS_CN: &[&str] = &[
    "翻唱",
    "原唱",
    "翻自",
    "伴奏",
    "纯音乐",
    "钢琴版",
    "吉他版",
    "古筝版",
    "二胡版",
    "笛子版",
    "小提琴版",
    "萨克斯",
    "口琴",
    "八音盒",
    "铃声",
    "彩铃",
    "试听",
    "片段",
    "演唱会",
    "现场版",
    "现场",
    "清唱",
    "弹唱",
    "教学",
    "鼓谱",
    "动态鼓谱",
    "串烧",
    "联唱",
    "混音",
    "舞曲",
    "女声版",
    "男声版",
    "童声版",
    "改编",
    "加速",
    "慢速",
    "慢摇",
    "降调",
    "升调",
    "dj版",
    "卡拉ok",
    "和声伴奏",
    "消音",
    "抖音版",
    "完整翻唱",
];

const COVER_MARKERS_EN: &[&str] = &[
    "cover",
    "live",
    "remix",
    "instrumental",
    "karaoke",
    "ktv",
    "demo",
    "acoustic",
    "nightcore",
    "slowed",
    "reverb",
    "8d",
    "mashup",
    "medley",
    "tribute",
    "dj",
];

fn looks_like_cover_or_variant(title: &str) -> bool {
    if title.contains('+') || title.contains('＋') {
        return true;
    }
    let lowered = title.to_lowercase();
    if COVER_MARKERS_CN
        .iter()
        .any(|marker| lowered.contains(&marker.to_lowercase()))
    {
        return true;
    }
    if lowered.contains("speed up") || lowered.contains("0.8x") || lowered.contains("1.2x") {
        return true;
    }
    lowered
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .any(|token| COVER_MARKERS_EN.contains(&token))
}

fn upstream_error_detail(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return "未知错误".to_string();
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        if let Some(message) = value
            .get("error")
            .or_else(|| value.get("message"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
        {
            return message.to_string();
        }
    }
    let compact = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.chars().count() > 240 {
        format!("{}…", compact.chars().take(240).collect::<String>())
    } else {
        compact
    }
}

fn ext_from_content_type(raw: &str) -> Option<String> {
    let content_type = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let ext = match content_type.as_str() {
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/flac" | "audio/x-flac" => "flac",
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a",
        "audio/aac" => "aac",
        "audio/ogg" => "ogg",
        "audio/opus" => "opus",
        "audio/aiff" | "audio/x-aiff" => "aiff",
        "audio/ape" | "audio/x-ape" => "ape",
        _ => return None,
    };
    Some(ext.to_string())
}

async fn search_go_music_dl(
    base: &str,
    keyword: &str,
    include_covers: bool,
    limit: usize,
) -> Result<Value, String> {
    let mut params: Vec<(&str, String)> = vec![
        ("q", keyword.to_string()),
        ("type", "song".to_string()),
        ("page_size", "50".to_string()),
    ];
    if let Some(raw) = env_non_empty("JT_GO_MUSIC_DL_SOURCES") {
        for source in raw.split(',') {
            let source = source.trim();
            if !source.is_empty() {
                params.push(("sources", source.to_string()));
            }
        }
    }
    let response = go_music_dl_client()
        .get(format!("{base}/search"))
        .query(&params)
        .header("Accept", "text/html,application/xhtml+xml")
        .timeout(GOMUSICDL_SEARCH_TIMEOUT)
        .send()
        .await
        .map_err(|err| format!("连接 go-music-dl 服务失败：{err}"))?;
    let status = response.status();
    let html = response
        .text()
        .await
        .map_err(|err| format!("读取 go-music-dl 搜索结果失败：{err}"))?;
    if !status.is_success() {
        return Err(format!(
            "go-music-dl 搜索失败（HTTP {}）：{}",
            status.as_u16(),
            upstream_error_detail(&html)
        ));
    }
    let cards = parse_go_music_dl_cards(&html);
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for song in cards {
        if items.len() >= limit {
            break;
        }
        if !include_covers && looks_like_cover_or_variant(&song.name) {
            continue;
        }
        let key = format!("{}:{}", song.source, song.id);
        if !seen.insert(key) {
            continue;
        }
        let ext = song.ext.clone().unwrap_or_else(|| "mp3".to_string());
        let song_info = json!({
            "source": GOMUSICDL_CLASS,
            "root_source": song.source,
            "song_name": song.name,
            "singers": if song.artist.is_empty() { Value::Null } else { json!(song.artist) },
            "album": if song.album.is_empty() { Value::Null } else { json!(song.album) },
            "ext": ext,
            "file_size_bytes": song.size,
            "duration_s": song.duration,
            "bitrate": song.bitrate,
            "cover_url": song.cover,
            "identifier": song.id,
            "upstream": {
                "id": song.id,
                "source": song.source,
                "name": song.name,
                "artist": song.artist,
                "album": song.album,
                "cover": song.cover.clone().unwrap_or_default(),
                "extra": song.extra,
            },
        });
        items.push(json!({
            "musicdlSource": GOMUSICDL_CLASS,
            "rootSource": song.source,
            "identifier": song.id,
            "title": song.name,
            "artist": song.artist,
            "album": song.album,
            "duration": song.duration,
            "ext": ext,
            "bitrate": song.bitrate,
            "size": song.size,
            "cover": song.cover,
            "songInfo": song_info,
        }));
    }
    Ok(json!({"items": items, "errors": []}))
}

fn inline_filename_fallback(file_name: &str) -> String {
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
}

fn inline_content_disposition(file_name: &str) -> Option<HeaderValue> {
    HeaderValue::from_str(&format!(
        "inline; filename=\"{}\"",
        inline_filename_fallback(file_name)
    ))
    .ok()
}

async fn proxy_go_music_dl_download(
    entry: &MusicCacheEntry,
    headers: HeaderMap,
    inline: bool,
) -> Response {
    let Some(base) = go_music_dl_base_url() else {
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({"error": "go-music-dl 来源未配置（请设置 JT_GO_MUSIC_DL_URL）"}),
        );
    };
    let upstream = entry
        .song_info
        .get("upstream")
        .filter(|value| value.is_object())
        .unwrap_or(&entry.song_info);
    let id = json_string(upstream.get("id")).unwrap_or_default();
    let source = json_string(upstream.get("source")).unwrap_or_default();
    if id.is_empty() || source.is_empty() {
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({"error": "go-music-dl 下载失败：缺少歌曲标识"}),
        );
    }
    let name = json_string(upstream.get("name")).unwrap_or_else(|| "Unknown".to_string());
    let artist = json_string(upstream.get("artist")).unwrap_or_default();
    let album = json_string(upstream.get("album")).unwrap_or_default();
    let cover = json_string(upstream.get("cover")).unwrap_or_default();
    let mut params: Vec<(&str, String)> = vec![
        ("id", id.clone()),
        ("source", source.clone()),
        ("name", name.clone()),
        ("artist", if artist.is_empty() { "Unknown".to_string() } else { artist.clone() }),
        ("stream", "1".to_string()),
    ];
    if !album.is_empty() {
        params.push(("album", album));
    }
    if !cover.is_empty() {
        params.push(("cover", cover));
    }
    if let Some(extra) = upstream.get("extra").filter(|value| value.is_object()) {
        if extra.as_object().map(|map| !map.is_empty()).unwrap_or(false) {
            params.push(("extra", extra.to_string()));
        }
    }
    let mut request = go_music_dl_client()
        .get(format!("{base}/download"))
        .query(&params)
        .header("Accept", "*/*");
    if let Some(range) = headers.get(RANGE).and_then(|value| value.to_str().ok()) {
        request = request.header(RANGE, range);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(err) => {
            log_warn!("go-music-dl 下载失败（{source}/{id}）：{err}");
            return json_response(
                StatusCode::BAD_GATEWAY,
                json!({"error": format!("go-music-dl 下载失败：{err}")}),
            );
        }
    };
    let status = response.status();
    if !status.is_success() {
        let status_code = status.as_u16();
        let body = response.text().await.unwrap_or_default();
        let detail = upstream_error_detail(&body);
        log_warn!("go-music-dl 下载失败（{source}/{id}）：HTTP {status_code} {detail}");
        return json_response(
            if status_code == 416 {
                StatusCode::RANGE_NOT_SATISFIABLE
            } else {
                StatusCode::BAD_GATEWAY
            },
            json!({"error": format!("go-music-dl 下载失败：{detail}")}),
        );
    }
    let upstream_content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let lowered_content_type = upstream_content_type.to_ascii_lowercase();
    if lowered_content_type.contains("text/html")
        || lowered_content_type.contains("application/json")
    {
        let body = response.text().await.unwrap_or_default();
        let detail = upstream_error_detail(&body);
        log_warn!("go-music-dl 下载失败（{source}/{id}）：{detail}");
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({"error": format!("go-music-dl 下载失败：{detail}")}),
        );
    }
    let stored_ext = valid_audio_ext(
        entry
            .song_info
            .get("ext")
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let ext = ext_from_content_type(&upstream_content_type)
        .or(stored_ext)
        .unwrap_or_else(|| "mp3".to_string());
    let title = json_string(entry.song_info.get("song_name"))
        .or_else(|| json_string(upstream.get("name")))
        .unwrap_or_else(|| "音乐".to_string());
    let artist = json_string(entry.song_info.get("singers"))
        .or_else(|| json_string(upstream.get("artist")))
        .unwrap_or_default();
    let download_name = safe_download_name(&title, &artist, &ext);
    let partial = status == StatusCode::PARTIAL_CONTENT;
    let upstream_headers = response.headers().clone();
    let stream = response
        .bytes_stream()
        .map(|result| result.map_err(std::io::Error::other));
    let mut resp = Response::new(Body::from_stream(stream));
    *resp.status_mut() = if partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    let response_headers = resp.headers_mut();
    response_headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response_headers.insert(
        axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    response_headers.insert(
        ACCEPT_RANGES,
        upstream_headers
            .get(ACCEPT_RANGES)
            .cloned()
            .unwrap_or_else(|| HeaderValue::from_static("bytes")),
    );
    if let Some(value) = upstream_headers.get(CONTENT_LENGTH) {
        response_headers.insert(CONTENT_LENGTH, value.clone());
    }
    if partial {
        if let Some(value) = upstream_headers.get(CONTENT_RANGE) {
            response_headers.insert(CONTENT_RANGE, value.clone());
        }
    }
    if let Some(value) = upstream_headers
        .get(CONTENT_TYPE)
        .cloned()
        .filter(|value| !value.is_empty())
    {
        response_headers.insert(CONTENT_TYPE, value);
    } else {
        response_headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static(audio_content_type(&ext)),
        );
    }
    if inline {
        if let Some(value) = inline_content_disposition(&download_name) {
            response_headers.insert(CONTENT_DISPOSITION, value);
        }
    } else if let Some(value) = content_disposition(&download_name) {
        response_headers.insert(CONTENT_DISPOSITION, value);
    }
    resp
}

fn sources_value() -> Value {
    json!(SOURCE_DEFS
        .iter()
        .filter(|def| source_available(def))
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
    if defs.iter().any(|def| def.alias == GOMUSICDL_ALIAS) && !go_music_dl_configured() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({
                "error": "go-music-dl 来源未配置（请设置 JT_GO_MUSIC_DL_URL）",
                "code": "source_not_configured",
            }),
        );
    }
    let limit = parse_limit(query.limit);
    let (work_dir, _guard) = match create_temp_dir(&state.data_dir) {
        Ok(value) => value,
        Err(message) => {
            return json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({"error": message}));
        }
    };
    let bridge_defs = defs
        .iter()
        .copied()
        .filter(|def| def.alias != GOMUSICDL_ALIAS)
        .collect::<Vec<_>>();
    let include_covers = query.include_covers.unwrap_or(false);
    let bridge_future = async {
        if bridge_defs.is_empty() {
            return Ok(json!({"items": [], "errors": []}));
        }
        let request = json!({
            "keyword": keyword,
            "title": query.title.as_deref().map(str::trim).unwrap_or(""),
            "artist": query.artist.as_deref().map(str::trim).unwrap_or(""),
            "includeCovers": include_covers,
            "sources": bridge_defs.iter().map(|def| def.class_name).collect::<Vec<_>>(),
            "limit": limit,
            "workDir": work_dir.to_string_lossy(),
        });
        run_bridge("search", &request, &work_dir, SEARCH_TIMEOUT).await
    };
    let gmdl_future = async {
        if !defs.iter().any(|def| def.alias == GOMUSICDL_ALIAS) {
            return Ok(json!({"items": [], "errors": []}));
        }
        let base = go_music_dl_base_url()
            .ok_or_else(|| "go-music-dl 来源未配置（请设置 JT_GO_MUSIC_DL_URL）".to_string())?;
        search_go_music_dl(&base, keyword, include_covers, limit).await
    };
    let (bridge_result, gmdl_result) = tokio::join!(bridge_future, gmdl_future);
    let bridge_requested = !bridge_defs.is_empty();
    let gmdl_requested = defs.iter().any(|def| def.alias == GOMUSICDL_ALIAS);
    let mut raw_items: Vec<Value> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();
    let mut bridge_error: Option<String> = None;
    let mut gmdl_error: Option<String> = None;
    match bridge_result {
        Ok(data) => {
            raw_items.extend(
                data.get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default(),
            );
            errors.extend(
                data.get("errors")
                    .and_then(Value::as_array)
                    .map(|list| {
                        list.iter()
                            .filter_map(|item| {
                                let class =
                                    item.get("source").and_then(Value::as_str).unwrap_or("");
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
                    .unwrap_or_default(),
            );
        }
        Err(message) => {
            log_warn!("音乐搜索失败（{keyword}）：{message}");
            bridge_error = Some(message);
        }
    }
    match gmdl_result {
        Ok(data) => {
            raw_items.extend(
                data.get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default(),
            );
            errors.extend(
                data.get("errors")
                    .and_then(Value::as_array)
                    .map(|list| {
                        list.iter()
                            .filter_map(|item| {
                                let source = item
                                    .get("source")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                                    .unwrap_or_else(|| GOMUSICDL_ALIAS.to_string());
                                let message = item
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("搜索失败")
                                    .to_string();
                                Some(json!({"source": source, "message": message}))
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default(),
            );
        }
        Err(message) => {
            log_warn!("go-music-dl 搜索失败（{keyword}）：{message}");
            gmdl_error = Some(message);
        }
    }
    if raw_items.is_empty() {
        if bridge_requested && !gmdl_requested {
            if let Some(message) = bridge_error {
                return json_response(StatusCode::BAD_GATEWAY, json!({"error": message}));
            }
        }
        if gmdl_requested && !bridge_requested {
            if let Some(message) = gmdl_error {
                return json_response(StatusCode::BAD_GATEWAY, json!({"error": message}));
            }
        }
        if bridge_requested && gmdl_requested {
            if let (Some(bridge_message), Some(gmdl_message)) = (&bridge_error, &gmdl_error) {
                return json_response(
                    StatusCode::BAD_GATEWAY,
                    json!({"error": format!("{bridge_message}；{gmdl_message}")}),
                );
            }
        }
    }
    if let Some(message) = gmdl_error {
        errors.push(json!({"source": GOMUSICDL_ALIAS, "message": message}));
    }
    if let Some(message) = bridge_error {
        errors.push(json!({"source": "musicdl", "message": message}));
    }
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
    if entry.source == GOMUSICDL_ALIAS {
        return proxy_go_music_dl_download(&entry, headers, query.inline.unwrap_or(false)).await;
    }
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
    } else if let Some(value) = inline_content_disposition(&download_name) {
        response_headers.insert(CONTENT_DISPOSITION, value);
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_list_accepts_alias_and_class_name() {
        let defs = parse_source_list("hk0, Hk0MusicClient, hk0").unwrap();
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].alias, "hk0");
        assert!(parse_source_list("tunehub").is_err());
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

    #[test]
    fn go_music_dl_base_url_defaults_to_music_path() {
        assert_eq!(
            normalize_go_music_dl_base("http://music-dl:8080/").as_deref(),
            Some("http://music-dl:8080/music")
        );
        assert_eq!(
            normalize_go_music_dl_base("https://example.com/dl/").as_deref(),
            Some("https://example.com/dl")
        );
        assert!(normalize_go_music_dl_base("ftp://example.com").is_none());
    }

    #[test]
    fn go_music_dl_cards_are_parsed_from_html() {
        let html = r#"
        <ul class="result-list">
        <li class="song-card"
            data-id="1958384591"
            data-source="netease"
            data-album="ALIVE &amp; More"
            data-duration="219"
            data-name="ALIVE"
            data-artist="ClariS"
            data-cover="http://p2.music.126.net/cover.jpg"
            data-sort-size=""
            data-sort-bitrate="320"
            data-extra='{&#34;song_id&#34;:&#34;1958384591&#34;,&#34;format&#34;:&#34;flac&#34;}'>
          <div>ignored</div>
        </li>
        <li class="song-card" data-id="qq-1" data-source="qq" data-name="晴天" data-artist="周杰伦">
        </li>
        </ul>
        "#;
        let songs = parse_go_music_dl_cards(html);
        assert_eq!(songs.len(), 2);
        assert_eq!(songs[0].id, "1958384591");
        assert_eq!(songs[0].source, "netease");
        assert_eq!(songs[0].name, "ALIVE");
        assert_eq!(songs[0].artist, "ClariS");
        assert_eq!(songs[0].album, "ALIVE & More");
        assert_eq!(songs[0].duration, Some(219));
        assert_eq!(songs[0].bitrate, Some(320));
        assert_eq!(songs[0].ext.as_deref(), Some("flac"));
        assert_eq!(songs[0].extra.get("song_id").and_then(Value::as_str), Some("1958384591"));
        assert_eq!(songs[1].ext, None);
    }

    #[test]
    fn go_music_dl_cover_filter_and_content_type_helpers() {
        assert!(looks_like_cover_or_variant("晴天 (Live)"));
        assert!(looks_like_cover_or_variant("晴天 伴奏"));
        assert!(looks_like_cover_or_variant("Song (Speed Up)"));
        assert!(!looks_like_cover_or_variant("晴天"));
        assert!(!looks_like_cover_or_variant("Olive Tree"));
        assert_eq!(ext_from_content_type("audio/flac; charset=binary").as_deref(), Some("flac"));
        assert_eq!(ext_from_content_type("audio/mpeg").as_deref(), Some("mp3"));
        assert_eq!(ext_from_content_type("application/octet-stream"), None);
    }
}
