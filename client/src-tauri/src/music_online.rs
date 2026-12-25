use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const LRCLIB_API: &str = "https://lrclib.net/api";
const NETEASE_API: &str = "https://music.163.com/api";
const NETEASE_WEB_COOKIE: &str = "os=pc; appver=2.9.7; channel=netease; __remember_me=true";
const VKEYS_API: &str = "https://api.vkeys.cn/v2/music";
const VKEYS_QQ_LINK_API: &str = "https://api.vkeys.cn/music/tencent/song/link";
const QQ_SEARCH_API: &str = "https://c.y.qq.com/soso/fcgi-bin/client_search_cp";
const QQ_MUSICU_API: &str = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const QQ_SONG_DETAIL_API: &str = "https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg";
const KUWO_SEARCH_API: &str = "https://search.kuwo.cn/r.s";
const KUWO_MOBI_API: &str = "https://mobi.kuwo.cn/mobi.s";
const KUGOU_SEARCH_API: &str = "https://msearch.kugou.com/api/v3/search/song";
const KUGOU_SONG_INFO_API: &str = "https://m.kugou.com/app/i/getSongInfo.php";
const ONLINE_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const USER_AGENT: &str = "jt-workbench-client (https://github.com/jiangood/jt_workbench)";
const SEARCH_TIMEOUT_SECS: u64 = 15;
const ONLINE_REQUEST_INTERVAL_MS: u64 = 1200;
const ONLINE_REQUEST_JITTER_MS: u64 = 600;
const ONLINE_RISK_COOLDOWN_SECS: u64 = 900;

fn normalized_source(source: &str) -> &'static str {
    match source.trim().to_ascii_lowercase().as_str() {
        "qq" | "tencent" => "qq",
        "netease" => "netease",
        "kuwo" => "kuwo",
        "kugou" => "kugou",
        _ => "online",
    }
}

fn is_rate_limit_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "过于频繁",
        "请求频繁",
        "频率限制",
        "限流",
        "rate limit",
        "too many requests",
        "频繁",
        "http 429",
    ]
    .iter()
    .any(|keyword| lower.contains(keyword))
}

fn is_risk_control_text(text: &str) -> bool {
    if is_rate_limit_text(text) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    [
        "风控",
        "cookie异常",
        "cookie 异常",
        "cookie失效",
        "cookie已失效",
        "账号被",
    ]
    .iter()
    .any(|keyword| lower.contains(keyword))
}

#[derive(Default)]
struct OnlinePacing {
    cooldowns: HashMap<&'static str, Instant>,
}

fn online_pacing() -> &'static std::sync::Mutex<OnlinePacing> {
    static PACING: OnceLock<std::sync::Mutex<OnlinePacing>> = OnceLock::new();
    PACING.get_or_init(|| std::sync::Mutex::new(OnlinePacing::default()))
}

fn jitter_millis() -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let tick = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.subsec_nanos() as u64)
        .unwrap_or(0);
    (tick.wrapping_mul(1_103_515_245).wrapping_add(nanos)) % (ONLINE_REQUEST_JITTER_MS + 1)
}

async fn wait_online_slot() {
    static LAST_REQUEST: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();
    let lock = LAST_REQUEST.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut last = lock.lock().await;
    let interval = Duration::from_millis(ONLINE_REQUEST_INTERVAL_MS + jitter_millis());
    if let Some(previous) = *last {
        let elapsed = previous.elapsed();
        if elapsed < interval {
            tokio::time::sleep(interval - elapsed).await;
        }
    }
    *last = Some(Instant::now());
}

fn cooldown_remaining(source: &str) -> Option<Duration> {
    let key = normalized_source(source);
    let now = Instant::now();
    let mut state = online_pacing()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    match state.cooldowns.get(key).copied() {
        Some(until) if until > now => Some(until - now),
        Some(_) => {
            state.cooldowns.remove(key);
            None
        }
        None => None,
    }
}

pub fn source_cooldown_message(source: &str) -> Option<String> {
    let remaining = cooldown_remaining(source)?;
    let minutes = remaining.as_secs().div_ceil(60).max(1);
    Some(format!(
        "{}解析触发上游风控，冷却中（约 {minutes} 分钟后重试）",
        source_label(normalized_source(source))
    ))
}

pub fn source_is_cooling_down(source: &str) -> bool {
    cooldown_remaining(source).is_some()
}

fn ensure_source_ready(source: &str) -> Result<(), String> {
    if let Some(message) = source_cooldown_message(source) {
        return Err(message);
    }
    Ok(())
}

fn enter_source_cooldown(source: &str) -> Duration {
    let key = normalized_source(source);
    let now = Instant::now();
    let mut state = online_pacing()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if let Some(until) = state.cooldowns.get(key).copied() {
        if until > now {
            return until - now;
        }
    }
    let duration = Duration::from_secs(ONLINE_RISK_COOLDOWN_SECS);
    state.cooldowns.insert(key, now + duration);
    duration
}

fn http_status_error(status: u16) -> String {
    if status == 429 {
        "在线搜索失败：请求过于频繁（HTTP 429）".to_string()
    } else {
        format!("在线搜索失败（HTTP {status}）")
    }
}

fn source_error_message(source: &str, message: &str) -> String {
    if is_rate_limit_text(message) {
        let remaining = enter_source_cooldown(source);
        let minutes = remaining.as_secs().div_ceil(60).max(1);
        return format!("{message}（已触发上游风控，暂停该来源约 {minutes} 分钟）");
    }
    // 第三方公共解析接口的 Cookie/账号风控错误不应冻结本机直连请求；
    // 同时避免把上游原始“风控”文案直接抛给用户造成误导。
    if is_risk_control_text(message) {
        return format!(
            "{}公共解析接口暂时受限，请稍后重试或切换来源",
            source_label(normalized_source(source))
        );
    }
    message.to_string()
}

fn payload_error_text(payload: &Value) -> Option<String> {
    ["message", "msg", "error", "detail"]
        .iter()
        .find_map(|key| {
            payload
                .get(*key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
        })
}

#[cfg(test)]
fn clear_online_cooldown(source: &str) {
    let key = normalized_source(source);
    online_pacing()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .cooldowns
        .remove(key);
}

#[derive(Debug, Clone, Default)]
pub struct OnlineTrack {
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration: Option<i64>,
    pub lyrics: Option<String>,
    pub synced: bool,
    pub source: Option<String>,
}

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::http::client_builder(USER_AGENT)
            .connect_timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS))
            .timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS))
            .build()
            .expect("build online client")
    })
}

fn brackets_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[\(\[（【].*?[\)\]）】]").expect("brackets regex"))
}

fn feat_suffix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\b(feat\.?|ft\.?)\s+.+$").expect("feat regex"))
}

fn artist_sep_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\s*(?:/|,|，|、|&|;|；|\bfeat\.?\b|\bft\.?\b)\s*").expect("artist regex")
    })
}

fn timed_lrc_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]").expect("lrc regex"))
}

async fn get_json(
    url: &str,
    params: &[(&str, String)],
    referer: Option<&str>,
) -> Result<Value, String> {
    wait_online_slot().await;
    let mut request = http_client()
        .get(url)
        .query(params)
        .header("Accept", "application/json");
    if let Some(referer) = referer {
        request = request.header("Referer", referer);
    }
    let resp = request
        .send()
        .await
        .map_err(|_| "在线搜索失败：网络错误".to_string())?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(http_status_error(status));
    }
    resp.json::<Value>()
        .await
        .map_err(|_| "在线搜索返回数据异常".to_string())
}

fn normalize_text(value: &str) -> String {
    let mut out = String::new();
    for raw in value.chars().flat_map(char::to_lowercase) {
        let ch = if ('\u{FF01}'..='\u{FF5E}').contains(&raw) {
            char::from_u32(raw as u32 - 0xFEE0).unwrap_or(raw)
        } else {
            raw
        };
        if ch.is_alphanumeric() {
            out.push(ch);
        }
    }
    out
}

fn base_title(value: &str) -> String {
    let stripped = brackets_re().replace_all(value.trim(), " ");
    let text = stripped.trim();
    text.split(" - ").next().unwrap_or(text).trim().to_string()
}

fn title_forms(value: &str) -> HashSet<String> {
    let mut forms = HashSet::new();
    for candidate in [value.trim(), base_title(value).as_str()] {
        let normalized = normalize_text(candidate);
        if !normalized.is_empty() {
            forms.insert(normalized);
        }
    }
    let stripped = feat_suffix_re().replace(value.trim(), "");
    let normalized = normalize_text(stripped.trim());
    if !normalized.is_empty() {
        forms.insert(normalized);
    }
    forms
}

fn artist_forms(value: &str) -> HashSet<String> {
    let text = value.trim();
    if text.is_empty() {
        return HashSet::new();
    }
    let mut forms = HashSet::new();
    let pieces: Vec<&str> = artist_sep_re().split(text).collect();
    for piece in std::iter::once(text).chain(pieces.into_iter()) {
        let normalized = normalize_text(piece);
        if !normalized.is_empty() {
            forms.insert(normalized);
        }
    }
    forms
}

pub(crate) fn duration_seconds(value: Option<&Value>) -> Option<i64> {
    let value = value?;
    let number = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    Some(number.round() as i64)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn score_candidate(
    query_title: &str,
    query_artist: Option<&str>,
    query_duration: Option<i64>,
    cand_title: &str,
    cand_artist: Option<&str>,
    cand_duration: Option<i64>,
    has_lyrics: bool,
    synced: bool,
) -> f64 {
    let query_title_forms = title_forms(query_title);
    let cand_title_forms = title_forms(cand_title);
    if query_title_forms.is_empty() || cand_title_forms.is_empty() {
        return -1.0;
    }
    let mut title_score = 0.0_f64;
    if !query_title_forms.is_disjoint(&cand_title_forms) {
        title_score = 100.0;
    } else {
        for q in &query_title_forms {
            for c in &cand_title_forms {
                if q.chars().count() >= 2
                    && c.chars().count() >= 2
                    && (q.contains(c) || c.contains(q))
                {
                    title_score = title_score.max(65.0);
                }
            }
        }
    }
    if title_score <= 0.0 {
        return -1.0;
    }
    let mut score = title_score;
    if let Some(query_artist) = query_artist.filter(|a| !a.is_empty()) {
        let query_artists = artist_forms(query_artist);
        let cand_artists = artist_forms(cand_artist.unwrap_or(""));
        if !query_artists.is_disjoint(&cand_artists) {
            score += 50.0;
        } else if query_artists.iter().any(|a| {
            cand_artists.iter().any(|b| {
                a.chars().count() >= 2 && b.chars().count() >= 2 && (a.contains(b) || b.contains(a))
            })
        }) {
            score += 25.0;
        } else {
            score -= 35.0;
        }
    }
    if let (Some(q), Some(c)) = (query_duration, cand_duration) {
        if q > 0 && c > 0 {
            let diff = (q - c).abs();
            if diff <= 2 {
                score += 18.0;
            } else if diff <= 5 {
                score += 12.0;
            } else if diff <= 10 {
                score += 6.0;
            } else if diff > 30 {
                score -= 10.0;
            }
        }
    }
    if has_lyrics {
        score += 4.0;
        if synced {
            score += 2.0;
        }
    }
    score
}

pub(crate) fn plain_to_lrc(plain: &str, duration: Option<i64>) -> String {
    let lines: Vec<&str> = plain
        .split(['\r', '\n'])
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    let mut total = duration.unwrap_or(0) as f64;
    if total <= 0.0 {
        total = (lines.len() as f64 * 4.0).max(4.0);
    }
    let step = ((total - 1.0) / (lines.len().max(1) as f64)).clamp(1.5, 8.0);
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| {
            let seconds = 1.0 + index as f64 * step;
            let minutes = (seconds / 60.0).floor() as i64;
            let remain = seconds - minutes as f64 * 60.0;
            format!("[{minutes:02}:{remain:05.2}]{line}")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn clean_online_lyrics(
    raw: Option<&str>,
    duration: Option<i64>,
) -> (Option<String>, bool) {
    let text = raw.unwrap_or("").trim();
    if text.is_empty() {
        return (None, false);
    }
    let normalized = text
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\u{feff}', "");
    let normalized = normalized.trim();
    if normalized.is_empty() || normalized.contains('\0') || normalized.chars().count() > 500_000 {
        return (None, false);
    }
    if timed_lrc_re().is_match(normalized) {
        return (Some(normalized.to_string()), true);
    }
    let converted = plain_to_lrc(normalized, duration);
    let converted = converted.trim().to_string();
    if converted.is_empty() {
        (None, false)
    } else {
        (Some(converted), false)
    }
}

fn trimmed_text(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn value_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::Null => None,
        Value::String(s) => trimmed_text(Some(s)),
        Value::Number(n) => Some(n.to_string()),
        other => trimmed_text(Some(&other.to_string())),
    }
}

async fn search_lrclib(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
    require_lyrics: bool,
) -> Result<Option<OnlineTrack>, String> {
    let mut params: Vec<(&str, String)> = vec![("track_name", title.to_string())];
    if let Some(artist) = artist.filter(|a| !a.is_empty()) {
        params.push(("artist_name", artist.to_string()));
    }
    let payload = get_json(&format!("{LRCLIB_API}/search"), &params, None).await?;
    let mut candidates: Vec<Value> = payload
        .as_array()
        .map(|arr| arr.to_vec())
        .unwrap_or_default();
    if candidates.is_empty() {
        if let Some(artist) = artist.filter(|a| !a.is_empty()) {
            let query = format!("{artist} {title}").trim().to_string();
            let payload = get_json(&format!("{LRCLIB_API}/search"), &[("q", query)], None).await?;
            candidates = payload
                .as_array()
                .map(|arr| arr.to_vec())
                .unwrap_or_default();
        }
    }
    let mut best: Option<(f64, OnlineTrack)> = None;
    for cand in candidates {
        let Some(obj) = cand.as_object() else {
            continue;
        };
        let cand_title = trimmed_text(
            obj.get("trackName")
                .and_then(Value::as_str)
                .or_else(|| obj.get("name").and_then(Value::as_str)),
        )
        .unwrap_or_default();
        let cand_title = if cand_title.is_empty() {
            title.to_string()
        } else {
            cand_title
        };
        let cand_artist = trimmed_text(obj.get("artistName").and_then(Value::as_str));
        let cand_duration = duration_seconds(obj.get("duration"));
        let synced_raw = obj
            .get("syncedLyrics")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let plain_raw = obj
            .get("plainLyrics")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let instrumental = obj
            .get("instrumental")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let (lyrics, synced) = if instrumental {
            if require_lyrics {
                continue;
            }
            (None, false)
        } else {
            let raw = if !synced_raw.is_empty() {
                synced_raw
            } else {
                plain_raw
            };
            clean_online_lyrics(Some(raw), cand_duration)
        };
        if require_lyrics && lyrics.is_none() {
            continue;
        }
        let score = score_candidate(
            title,
            artist,
            duration,
            &cand_title,
            cand_artist.as_deref(),
            cand_duration,
            lyrics.is_some(),
            synced,
        );
        if score < 55.0 {
            continue;
        }
        let album = trimmed_text(obj.get("albumName").and_then(Value::as_str));
        let entry = OnlineTrack {
            title: cand_title,
            artist: cand_artist.or_else(|| artist.map(str::to_string)),
            album,
            duration: cand_duration,
            lyrics,
            synced,
            source: Some("lrclib".into()),
        };
        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((score, entry));
        }
    }
    Ok(best.map(|(_, entry)| entry))
}

async fn netease_lyric(song_id: &str) -> Result<Option<String>, String> {
    let payload = get_json(
        &format!("{NETEASE_API}/song/lyric"),
        &[
            ("id", song_id.to_string()),
            ("lv", "1".into()),
            ("kv", "1".into()),
            ("tv", "-1".into()),
        ],
        Some("https://music.163.com/"),
    )
    .await?;
    let Some(obj) = payload.as_object() else {
        return Ok(None);
    };
    for key in ["lrc", "klyric"] {
        if let Some(lyric) = obj
            .get(key)
            .and_then(|v| v.get("lyric"))
            .and_then(Value::as_str)
        {
            let text = lyric.trim();
            if !text.is_empty() {
                return Ok(Some(text.to_string()));
            }
        }
    }
    Ok(None)
}

async fn search_netease(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
    require_lyrics: bool,
) -> Result<Option<OnlineTrack>, String> {
    let query = match artist.filter(|a| !a.is_empty()) {
        Some(artist) => format!("{title} {artist}").trim().to_string(),
        None => title.to_string(),
    };
    let payload = get_json(
        &format!("{NETEASE_API}/search/get/web"),
        &[
            ("s", query),
            ("type", "1".into()),
            ("limit", "10".into()),
            ("offset", "0".into()),
        ],
        Some("https://music.163.com/"),
    )
    .await?;
    let Some(songs) = payload
        .get("result")
        .and_then(|r| r.get("songs"))
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    if songs.is_empty() {
        return Ok(None);
    }
    struct Ranked {
        score: f64,
        id: Option<String>,
        title: String,
        artist: Option<String>,
        album: Option<String>,
        duration: Option<i64>,
    }
    let mut ranked: Vec<Ranked> = Vec::new();
    for song in songs {
        let Some(obj) = song.as_object() else {
            continue;
        };
        let artists_raw = obj
            .get("artists")
            .or_else(|| obj.get("ar"))
            .and_then(Value::as_array);
        let cand_artist = artists_raw.and_then(|arr| {
            let names: Vec<String> = arr
                .iter()
                .filter_map(|item| item.get("name").and_then(Value::as_str))
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
                .collect();
            if names.is_empty() {
                None
            } else {
                Some(names.join(" / "))
            }
        });
        let album = obj
            .get("album")
            .or_else(|| obj.get("al"))
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        let cand_duration =
            duration_seconds(obj.get("duration")).or_else(|| duration_seconds(obj.get("dt")));
        let cand_title = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| title.to_string());
        let score = score_candidate(
            title,
            artist,
            duration,
            &cand_title,
            cand_artist.as_deref(),
            cand_duration,
            true,
            true,
        );
        if score < 55.0 {
            continue;
        }
        ranked.push(Ranked {
            score,
            id: value_text(obj.get("id")),
            title: cand_title,
            artist: cand_artist,
            album,
            duration: cand_duration,
        });
    }
    ranked.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    for entry in ranked.into_iter().take(3) {
        let Some(id) = entry.id else {
            continue;
        };
        let Some(raw) = netease_lyric(&id).await? else {
            continue;
        };
        let (lyrics, synced) = clean_online_lyrics(Some(&raw), entry.duration);
        if require_lyrics && lyrics.is_none() {
            continue;
        }
        return Ok(Some(OnlineTrack {
            title: entry.title,
            artist: entry.artist,
            album: entry.album,
            duration: entry.duration,
            lyrics,
            synced,
            source: Some("netease".into()),
        }));
    }
    Ok(None)
}

async fn search_netease_metadata(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
) -> Result<Option<OnlineTrack>, String> {
    let query = match artist.filter(|a| !a.is_empty()) {
        Some(artist) => format!("{title} {artist}").trim().to_string(),
        None => title.to_string(),
    };
    let payload = get_json(
        &format!("{NETEASE_API}/search/get/web"),
        &[
            ("s", query),
            ("type", "1".into()),
            ("limit", "10".into()),
            ("offset", "0".into()),
        ],
        Some("https://music.163.com/"),
    )
    .await?;
    let Some(songs) = payload
        .get("result")
        .and_then(|r| r.get("songs"))
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    let mut best: Option<(f64, OnlineTrack)> = None;
    for song in songs {
        let Some(obj) = song.as_object() else {
            continue;
        };
        let cand_artist = obj
            .get("artists")
            .or_else(|| obj.get("ar"))
            .and_then(Value::as_array)
            .and_then(|arr| {
                let names: Vec<String> = arr
                    .iter()
                    .filter_map(|item| item.get("name").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_string)
                    .collect();
                if names.is_empty() {
                    None
                } else {
                    Some(names.join(" / "))
                }
            });
        let album = obj
            .get("album")
            .or_else(|| obj.get("al"))
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        let cand_duration =
            duration_seconds(obj.get("duration")).or_else(|| duration_seconds(obj.get("dt")));
        let cand_title = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| title.to_string());
        let score = score_candidate(
            title,
            artist,
            duration,
            &cand_title,
            cand_artist.as_deref(),
            cand_duration,
            false,
            false,
        );
        if score < 55.0 {
            continue;
        }
        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((
                score,
                OnlineTrack {
                    title: cand_title,
                    artist: cand_artist,
                    album,
                    duration: cand_duration,
                    lyrics: None,
                    synced: false,
                    source: Some("netease".into()),
                },
            ));
        }
    }
    Ok(best.map(|(_, track)| track))
}

async fn search_qq_metadata(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
) -> Result<Option<OnlineTrack>, String> {
    let query = match artist.filter(|a| !a.is_empty()) {
        Some(artist) => format!("{title} {artist}").trim().to_string(),
        None => title.to_string(),
    };
    let payload = get_json(
        "https://c.y.qq.com/soso/fcgi-bin/client_search_cp",
        &[
            ("w", query),
            ("format", "json".into()),
            ("p", "1".into()),
            ("n", "10".into()),
            ("cr", "1".into()),
            ("new_json", "1".into()),
        ],
        Some("https://y.qq.com/"),
    )
    .await?;
    let Some(songs) = payload
        .get("data")
        .and_then(|d| d.get("song"))
        .and_then(|s| s.get("list"))
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    let mut best: Option<(f64, OnlineTrack)> = None;
    for song in songs {
        let Some(obj) = song.as_object() else {
            continue;
        };
        let cand_title = obj
            .get("name")
            .or_else(|| obj.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| title.to_string());
        let cand_artist = obj
            .get("singer")
            .or_else(|| obj.get("ar"))
            .and_then(Value::as_array)
            .and_then(|arr| {
                let names: Vec<String> = arr
                    .iter()
                    .filter_map(|item| item.get("name").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_string)
                    .collect();
                if names.is_empty() {
                    None
                } else {
                    Some(names.join(" / "))
                }
            });
        let album = obj
            .get("album")
            .or_else(|| obj.get("al"))
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string);
        let cand_duration =
            duration_seconds(obj.get("interval")).or_else(|| duration_seconds(obj.get("duration")));
        let score = score_candidate(
            title,
            artist,
            duration,
            &cand_title,
            cand_artist.as_deref(),
            cand_duration,
            false,
            false,
        );
        if score < 55.0 {
            continue;
        }
        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((
                score,
                OnlineTrack {
                    title: cand_title,
                    artist: cand_artist,
                    album,
                    duration: cand_duration,
                    lyrics: None,
                    synced: false,
                    source: Some("qq".into()),
                },
            ));
        }
    }
    Ok(best.map(|(_, track)| track))
}

async fn search_kugou_metadata(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
) -> Result<Option<OnlineTrack>, String> {
    let query = match artist.filter(|a| !a.is_empty()) {
        Some(artist) => format!("{title} {artist}").trim().to_string(),
        None => title.to_string(),
    };
    let payload = get_json(
        KUGOU_SEARCH_API,
        &[
            ("format", "json".into()),
            ("keyword", query),
            ("page", "1".into()),
            ("pagesize", "10".into()),
        ],
        None,
    )
    .await?;
    let Some(songs) = payload
        .get("data")
        .and_then(|d| d.get("info"))
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    let mut best: Option<(f64, OnlineTrack)> = None;
    for song in songs {
        let Some(obj) = song.as_object() else {
            continue;
        };
        let cand_title = obj
            .get("songname")
            .or_else(|| obj.get("filename"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| title.to_string());
        let cand_artist = obj
            .get("singername")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let album = obj
            .get("album_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let cand_duration = duration_seconds(obj.get("duration"));
        let score = score_candidate(
            title,
            artist,
            duration,
            &cand_title,
            cand_artist.as_deref(),
            cand_duration,
            false,
            false,
        );
        if score < 55.0 {
            continue;
        }
        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((
                score,
                OnlineTrack {
                    title: cand_title,
                    artist: cand_artist,
                    album,
                    duration: cand_duration,
                    lyrics: None,
                    synced: false,
                    source: Some("kugou".into()),
                },
            ));
        }
    }
    Ok(best.map(|(_, track)| track))
}

#[derive(Debug, Clone)]
pub struct OnlineMetadataMatch {
    pub track: OnlineTrack,
    pub score: f64,
}

/// 聚合多个音乐网站的曲目信息，优先返回匹配度高且带专辑信息的来源。
pub async fn find_best_metadata(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
) -> Result<Option<OnlineMetadataMatch>, String> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Ok(None);
    }
    let clean_artist = artist.map(str::trim).filter(|s| !s.is_empty());
    let mut best: Option<OnlineMetadataMatch> = None;
    let mut errors: Vec<String> = Vec::new();
    for provider in 0..4 {
        let result = match provider {
            0 => search_qq_metadata(clean_title, clean_artist, duration).await,
            1 => search_kugou_metadata(clean_title, clean_artist, duration).await,
            2 => search_netease_metadata(clean_title, clean_artist, duration).await,
            _ => search_lrclib(clean_title, clean_artist, duration, false).await,
        };
        match result {
            Ok(Some(track)) => {
                let score = score_candidate(
                    clean_title,
                    clean_artist,
                    duration,
                    &track.title,
                    track.artist.as_deref(),
                    track.duration,
                    false,
                    false,
                );
                if score >= 150.0 && track.album.is_some() {
                    return Ok(Some(OnlineMetadataMatch { track, score }));
                }
                if best.as_ref().map(|found| score > found.score).unwrap_or(true) {
                    best = Some(OnlineMetadataMatch { track, score });
                }
            }
            Ok(None) => {}
            Err(err) => errors.push(err),
        }
    }
    if let Some(found) = best {
        return Ok(Some(found));
    }
    if errors.len() == 4 {
        if let Some(last) = errors.last() {
            return Err(last.clone());
        }
    }
    Ok(None)
}

pub async fn find_track(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
    require_lyrics: bool,
) -> Result<Option<OnlineTrack>, String> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Ok(None);
    }
    let clean_artist = artist.map(str::trim).filter(|s| !s.is_empty());
    let mut errors: Vec<String> = Vec::new();
    let mut found: Option<OnlineTrack> = None;
    for provider in [0, 1] {
        let result = if provider == 0 {
            search_lrclib(clean_title, clean_artist, duration, require_lyrics).await
        } else {
            search_netease(clean_title, clean_artist, duration, require_lyrics).await
        };
        match result {
            Ok(Some(result)) => {
                if found.is_none() {
                    found = Some(result.clone());
                }
                if !require_lyrics || result.lyrics.is_some() {
                    return Ok(Some(result));
                }
                if let Some(existing) = found.as_mut() {
                    if existing.lyrics.is_none() && result.lyrics.is_some() {
                        existing.lyrics = result.lyrics;
                        existing.synced = result.synced;
                        existing.source = result.source.or(existing.source.clone());
                    }
                }
            }
            Ok(None) => {}
            Err(err) => errors.push(err),
        }
    }
    if found.is_some() {
        return Ok(found);
    }
    if errors.len() == 2 {
        return Err(errors
            .last()
            .cloned()
            .unwrap_or_else(|| "在线搜索失败".into()));
    }
    Ok(None)
}

pub async fn search_lyrics(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
) -> Result<Option<OnlineTrack>, String> {
    find_track(title, artist, duration, true).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSong {
    pub source: String,
    pub id: String,
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub duration: Option<i64>,
    pub quality: Option<String>,
    pub cover: Option<String>,
    pub paid: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSourceError {
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSearchResult {
    pub items: Vec<OnlineSong>,
    pub errors: Vec<OnlineSourceError>,
}

#[derive(Debug, Clone)]
pub struct ResolvedAudio {
    pub url: String,
    pub format: String,
    pub bitrate: Option<u32>,
    pub size: Option<u64>,
    pub quality: Option<String>,
}

fn browser_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::http::client_builder(ONLINE_USER_AGENT)
            .connect_timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS))
            .timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS))
            .build()
            .expect("build browser client")
    })
}

fn download_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::http::client_builder(ONLINE_USER_AGENT)
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(300))
            .build()
            .expect("build download client")
    })
}

async fn get_api_json_with_headers(
    url: &str,
    params: &[(&str, String)],
    referer: Option<&str>,
    extra_headers: &[(&str, &str)],
) -> Result<Value, String> {
    wait_online_slot().await;
    let mut request = browser_client()
        .get(url)
        .query(params)
        .header("Accept", "application/json, text/plain, */*")
        .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8");
    if let Some(referer) = referer {
        request = request.header("Referer", referer);
    }
    for (name, value) in extra_headers {
        request = request.header(*name, *value);
    }
    let resp = request
        .send()
        .await
        .map_err(|_| "在线搜索失败：网络错误".to_string())?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(http_status_error(status));
    }
    resp.json::<Value>()
        .await
        .map_err(|_| "在线搜索返回数据异常".to_string())
}

async fn get_api_json(
    url: &str,
    params: &[(&str, String)],
    referer: Option<&str>,
) -> Result<Value, String> {
    get_api_json_with_headers(url, params, referer, &[]).await
}

async fn get_api_text(
    url: &str,
    params: &[(&str, String)],
    referer: Option<&str>,
) -> Result<String, String> {
    wait_online_slot().await;
    let mut request = browser_client().get(url).query(params);
    if let Some(referer) = referer {
        request = request.header("Referer", referer);
    }
    let resp = request
        .send()
        .await
        .map_err(|_| "在线搜索失败：网络错误".to_string())?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(http_status_error(status));
    }
    resp.text()
        .await
        .map_err(|_| "在线搜索返回数据异常".to_string())
}

fn parse_duration_text(value: &str) -> Option<i64> {
    let text = value.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(number) = text.parse::<f64>() {
        if number > 0.0 {
            return Some(number.round() as i64);
        }
    }
    let mut total = 0i64;
    let mut number = String::new();
    let mut any = false;
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            number.push(ch);
            continue;
        }
        let n: i64 = number.parse().unwrap_or(0);
        match ch {
            '小' => {}
            '时' => {
                total += n * 3600;
                any = true;
                number.clear();
            }
            '分' => {
                total += n * 60;
                any = true;
                number.clear();
            }
            '秒' => {
                total += n;
                any = true;
                number.clear();
            }
            _ => number.clear(),
        }
    }
    if any && total > 0 {
        Some(total)
    } else {
        None
    }
}

fn ms_duration_to_seconds(value: Option<&Value>) -> Option<i64> {
    let raw = duration_seconds(value)?;
    if raw > 10_000 {
        Some((raw + 500) / 1000)
    } else {
        Some(raw)
    }
}

fn parse_kbps(value: &str) -> Option<u32> {
    let digits: String = value.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse::<u32>().ok().filter(|v| *v > 0)
}

fn parse_size_text(value: &str) -> Option<u64> {
    let text = value.trim();
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    let (num_part, multiplier) = if let Some(part) = lower.strip_suffix("gb") {
        (part, 1024.0 * 1024.0 * 1024.0)
    } else if let Some(part) = lower.strip_suffix("mb") {
        (part, 1024.0 * 1024.0)
    } else if let Some(part) = lower.strip_suffix("kb") {
        (part, 1024.0)
    } else if let Some(part) = lower.strip_suffix('b') {
        (part, 1.0)
    } else {
        (lower.as_str(), 1.0)
    };
    let number = num_part.trim().parse::<f64>().ok()?;
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    Some((number * multiplier).round() as u64)
}

fn decode_unicode_escapes(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut out = String::new();
    let mut index = 0;
    while index < chars.len() {
        if chars[index] != '\\' {
            out.push(chars[index]);
            index += 1;
            continue;
        }
        let start = index;
        while index < chars.len() && chars[index] == '\\' {
            index += 1;
        }
        if index + 4 < chars.len() && chars[index] == 'u' {
            let hex: String = chars[index + 1..index + 5].iter().collect();
            if let Ok(code) = u32::from_str_radix(&hex, 16) {
                if let Some(ch) = char::from_u32(code) {
                    out.push(ch);
                    index += 5;
                    continue;
                }
            }
        }
        for _ in start..index {
            out.push('\\');
        }
    }
    out
}

fn decode_entities(value: &str) -> String {
    let text = value
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">");
    decode_unicode_escapes(&text).trim().to_string()
}

fn kuwo_entries(text: &str) -> Vec<String> {
    let Some(start) = text.find("'abslist':[") else {
        return Vec::new();
    };
    let rest = &text[start + "'abslist':[".len()..];
    let mut entries = Vec::new();
    let mut depth = 0i32;
    let mut current = String::new();
    for ch in rest.chars() {
        if depth == 0 && ch != '{' {
            if ch == ']' {
                break;
            }
            continue;
        }
        if ch == '{' {
            depth += 1;
            if depth == 1 {
                current.clear();
            }
        }
        if depth > 0 {
            current.push(ch);
        }
        if ch == '}' {
            depth -= 1;
            if depth == 0 && !current.is_empty() {
                entries.push(std::mem::take(&mut current));
            }
        }
        if entries.len() >= 60 {
            break;
        }
    }
    entries
}

fn kuwo_field(entry: &str, key: &str) -> Option<String> {
    let pattern = format!("'{key}':'");
    let start = entry.find(&pattern)? + pattern.len();
    let rest = &entry[start..];
    let mut out = String::new();
    let mut chars = rest.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        if ch == '\\' {
            if let Some((_, next)) = chars.next() {
                out.push(next);
            }
            continue;
        }
        if ch == '\'' {
            let next = rest[index + 1..].trim_start().chars().next();
            if matches!(next, Some(',') | Some('}')) {
                break;
            }
        }
        out.push(ch);
    }
    Some(decode_entities(&out))
}

fn netease_song_artists(obj: &Value) -> Option<String> {
    let arr = obj
        .get("artists")
        .or_else(|| obj.get("ar"))
        .and_then(Value::as_array)?;
    let names: Vec<String> = arr
        .iter()
        .filter_map(|item| item.get("name").and_then(Value::as_str))
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect();
    if names.is_empty() {
        None
    } else {
        Some(names.join(" / "))
    }
}

fn netease_song_album(obj: &Value) -> Option<String> {
    obj.get("album")
        .or_else(|| obj.get("al"))
        .and_then(|a| a.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

fn level_bitrate_kbps(song: &Value, key: &str) -> Option<u32> {
    let br = song
        .get(key)
        .and_then(|item| item.get("br"))
        .and_then(Value::as_u64)?;
    let kbps = (br / 1000) as u32;
    (kbps > 0).then_some(kbps)
}

fn netease_quality_hint(song: &Value) -> Option<String> {
    let mut kbps = ["h", "m", "l"]
        .iter()
        .filter_map(|key| level_bitrate_kbps(song, key))
        .max()
        .or_else(|| {
            song.get("privilege")
                .and_then(|privilege| privilege.get("fl"))
                .and_then(Value::as_u64)
                .map(|br| (br / 1000) as u32)
                .filter(|value| *value > 0)
        })?;
    kbps = kbps.min(320);
    Some(format!("最高 {kbps}kbps"))
}

async fn search_netease_songs(keyword: &str, limit: usize) -> Result<Vec<OnlineSong>, String> {
    ensure_source_ready("netease")?;
    let payload = get_api_json_with_headers(
        &format!("{NETEASE_API}/cloudsearch/pc"),
        &[
            ("s", keyword.to_string()),
            ("type", "1".into()),
            ("limit", limit.to_string()),
            ("offset", "0".into()),
        ],
        Some("https://music.163.com/"),
        &[
            ("Origin", "https://music.163.com"),
            ("Cookie", NETEASE_WEB_COOKIE),
        ],
    )
    .await
    .map_err(|err| source_error_message("netease", &err))?;
    let code = payload.get("code").and_then(Value::as_i64);
    if code.is_some_and(|value| value != 200) {
        let message = payload_error_text(&payload)
            .unwrap_or_else(|| format!("网易云音乐搜索失败（code {}）", code.unwrap_or_default()));
        return Err(source_error_message("netease", &message));
    }
    let songs = payload
        .get("result")
        .and_then(|r| r.get("songs"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for song in songs {
        let Some(id) = value_text(song.get("id")) else {
            continue;
        };
        let title = song
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string();
        if title.is_empty() {
            continue;
        }
        let artist = netease_song_artists(&song);
        let album = netease_song_album(&song);
        let duration = ms_duration_to_seconds(song.get("duration"))
            .or_else(|| ms_duration_to_seconds(song.get("dt")));
        let quality = netease_quality_hint(&song);
        let paid = song
            .get("fee")
            .or_else(|| song.pointer("/privilege/fee"))
            .and_then(Value::as_i64)
            .is_some_and(|value| matches!(value, 1 | 4));
        out.push(OnlineSong {
            source: "netease".into(),
            id,
            title,
            artist,
            album,
            duration,
            quality,
            cover: None,
            paid,
        });
    }
    out.truncate(limit);
    Ok(out)
}

fn qq_media_mid_cache() -> &'static std::sync::Mutex<HashMap<String, String>> {
    static CACHE: OnceLock<std::sync::Mutex<HashMap<String, String>>> = OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn remember_qq_media_mid(song_mid: &str, media_mid: &str) {
    let song_mid = song_mid.trim();
    let media_mid = media_mid.trim();
    if song_mid.is_empty() || media_mid.is_empty() {
        return;
    }
    let mut cache = qq_media_mid_cache()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if cache.len() > 512 {
        cache.clear();
    }
    cache.insert(song_mid.to_string(), media_mid.to_string());
}

fn cached_qq_media_mid(song_mid: &str) -> Option<String> {
    qq_media_mid_cache()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .get(song_mid.trim())
        .cloned()
}

fn join_names(value: Option<&Value>) -> Option<String> {
    let arr = value?.as_array()?;
    let names: Vec<String> = arr
        .iter()
        .filter_map(|item| {
            item.get("name")
                .or_else(|| item.get("title"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect();
    if names.is_empty() {
        None
    } else {
        Some(names.join(" / "))
    }
}

fn qq_quality_hint(song: &Value) -> Option<String> {
    let file = song.get("file")?;
    let has_size = |key: &str| {
        file.get(key)
            .and_then(Value::as_u64)
            .is_some_and(|value| value > 0)
    };
    if has_size("size_320mp3") {
        Some("最高 320kbps".into())
    } else if has_size("size_128mp3") {
        Some("最高 128kbps".into())
    } else {
        None
    }
}

async fn search_qq_songs_direct(keyword: &str, limit: usize) -> Result<Vec<OnlineSong>, String> {
    let payload = get_api_json_with_headers(
        QQ_SEARCH_API,
        &[
            ("w", keyword.to_string()),
            ("format", "json".into()),
            ("p", "1".into()),
            ("n", limit.to_string()),
            ("cr", "1".into()),
            ("new_json", "1".into()),
        ],
        Some("https://y.qq.com/portal/search.html"),
        &[("Origin", "https://y.qq.com")],
    )
    .await?;
    let code = payload.get("code").and_then(Value::as_i64);
    if code.is_some_and(|value| value != 0) {
        let message = payload_error_text(&payload)
            .unwrap_or_else(|| format!("QQ 音乐搜索失败（code {}）", code.unwrap_or_default()));
        return Err(message);
    }
    let songs = payload
        .pointer("/data/song/list")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for song in songs {
        let Some(mid) = value_text(song.get("mid")).or_else(|| value_text(song.get("id"))) else {
            continue;
        };
        if mid.is_empty() {
            continue;
        }
        if let Some(media_mid) = song
            .pointer("/file/media_mid")
            .and_then(Value::as_str)
            .or_else(|| song.pointer("/file/strMediaMid").and_then(Value::as_str))
        {
            remember_qq_media_mid(&mid, media_mid);
        }
        let title = song
            .get("name")
            .or_else(|| song.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("")
            .to_string();
        if title.is_empty() {
            continue;
        }
        let artist = join_names(song.get("singer"))
            .or_else(|| value_text(song.get("singer")))
            .filter(|value| !value.is_empty() && value != "[object Object]");
        let album = song
            .pointer("/album/name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let duration = duration_seconds(song.get("interval"))
            .or_else(|| duration_seconds(song.get("duration")));
        let cover = song
            .pointer("/album/mid")
            .and_then(Value::as_str)
            .filter(|mid| !mid.trim().is_empty())
            .map(|mid| format!("https://y.qq.com/music/photo_new/T002R300x300M000{mid}.jpg"));
        let quality = qq_quality_hint(&song);
        let paid = song
            .pointer("/pay/pay_play")
            .and_then(Value::as_i64)
            .is_some_and(|value| value == 1);
        out.push(OnlineSong {
            source: "qq".into(),
            id: mid,
            title,
            artist,
            album,
            duration,
            quality,
            cover,
            paid,
        });
    }
    out.truncate(limit);
    Ok(out)
}

async fn search_qq_songs(keyword: &str, limit: usize) -> Result<Vec<OnlineSong>, String> {
    ensure_source_ready("qq")?;
    // 优先走 QQ 网页搜索接口（匿名可用），避免公共解析站搜索配额/风控影响列表。
    match search_qq_songs_direct(keyword, limit).await {
        Ok(items) if !items.is_empty() => return Ok(items),
        Ok(_) => {}
        Err(err) => {
            let mapped = source_error_message("qq", &err);
            if source_is_cooling_down("qq") {
                return Err(mapped);
            }
        }
    }
    ensure_source_ready("qq")?;
    let payload = get_api_json(
        &format!("{VKEYS_API}/tencent"),
        &[
            ("word", keyword.to_string()),
            ("page", "1".into()),
            ("num", limit.to_string()),
        ],
        None,
    )
    .await
    .map_err(|err| source_error_message("qq", &err))?;
    let code = payload
        .get("code")
        .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
    if code != Some(200) {
        let message = payload_error_text(&payload).unwrap_or_else(|| "QQ 音乐搜索失败".to_string());
        return Err(source_error_message("qq", &message));
    }
    let items: Vec<Value> = match payload.get("data") {
        Some(Value::Array(list)) => list.clone(),
        Some(Value::Object(_)) => vec![payload.get("data").cloned().unwrap_or(Value::Null)],
        _ => Vec::new(),
    };
    let mut out = Vec::new();
    for item in items {
        let mid = value_text(item.get("mid"))
            .or_else(|| value_text(item.get("id")))
            .unwrap_or_default();
        if mid.is_empty() {
            continue;
        }
        let title = item
            .get("song")
            .or_else(|| item.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("")
            .to_string();
        if title.is_empty() {
            continue;
        }
        let artist = value_text(item.get("singer"));
        let album = value_text(item.get("album"));
        let duration = item
            .get("interval")
            .and_then(Value::as_str)
            .and_then(parse_duration_text);
        let quality = value_text(item.get("quality"));
        let cover = value_text(item.get("cover"));
        out.push(OnlineSong {
            source: "qq".into(),
            id: mid,
            title,
            artist,
            album,
            duration,
            quality,
            cover,
            paid: false,
        });
    }
    out.truncate(limit);
    Ok(out)
}

fn kuwo_quality_hint(entry: &str) -> Option<String> {
    static BITRATE_RE: OnceLock<Regex> = OnceLock::new();
    let re = BITRATE_RE.get_or_init(|| Regex::new(r"bitrate:(\d+)").expect("bitrate regex"));
    let minfo = format!(
        "{} {}",
        kuwo_field(entry, "N_MINFO").unwrap_or_default(),
        kuwo_field(entry, "MINFO").unwrap_or_default()
    );
    let lower = minfo.to_ascii_lowercase();
    let max = re
        .captures_iter(&lower)
        .filter_map(|cap| cap.get(1).and_then(|m| m.as_str().parse::<u32>().ok()))
        .max()
        .map(|value| value.min(320));
    match max {
        Some(value) if value >= 320 => Some("最高 320kbps".into()),
        Some(value) if value >= 128 => Some(format!("最高 {value}kbps")),
        _ => None,
    }
}

async fn search_kuwo_songs(keyword: &str, limit: usize) -> Result<Vec<OnlineSong>, String> {
    ensure_source_ready("kuwo")?;
    let text = get_api_text(
        KUWO_SEARCH_API,
        &[
            ("all", keyword.to_string()),
            ("ft", "music".into()),
            ("itemset", "web_2013".into()),
            ("client", "kt".into()),
            ("pn", "0".into()),
            ("rn", limit.to_string()),
            ("rformat", "json".into()),
            ("encoding", "utf8".into()),
        ],
        Some("https://www.kuwo.cn/"),
    )
    .await
    .map_err(|err| source_error_message("kuwo", &err))?;
    let mut out = Vec::new();
    for entry in kuwo_entries(&text) {
        let raw_id = kuwo_field(&entry, "MUSICRID")
            .or_else(|| kuwo_field(&entry, "DC_TARGETID"))
            .unwrap_or_default();
        let id = raw_id
            .trim()
            .trim_start_matches("MUSIC_")
            .trim()
            .to_string();
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let title = kuwo_field(&entry, "SONGNAME")
            .or_else(|| kuwo_field(&entry, "NAME"))
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let artist = kuwo_field(&entry, "ARTIST").filter(|v| !v.is_empty());
        let album = kuwo_field(&entry, "ALBUM").filter(|v| !v.is_empty());
        let duration = kuwo_field(&entry, "DURATION")
            .and_then(|value| parse_duration_text(&value));
        let quality = kuwo_quality_hint(&entry);
        let paid = kuwo_field(&entry, "PAY").as_deref() == Some("1");
        out.push(OnlineSong {
            source: "kuwo".into(),
            id,
            title,
            artist,
            album,
            duration,
            quality,
            cover: None,
            paid,
        });
    }
    out.truncate(limit);
    Ok(out)
}

fn source_label(source: &str) -> &'static str {
    match source {
        "netease" => "网易云音乐",
        "qq" => "QQ 音乐",
        "kuwo" => "酷我音乐",
        "kugou" => "酷狗音乐",
        _ => "音乐来源",
    }
}

fn kugou_song_is_paid(song: &Value) -> bool {
    song.get("privilege")
        .and_then(Value::as_i64)
        .is_some_and(|value| value >= 10)
}

fn kugou_quality_hint(song: &Value) -> Option<String> {
    let has = |key: &str| {
        song.get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty())
    };
    if has("320hash") {
        Some("最高 320kbps".into())
    } else if has("hash") {
        Some("最高 128kbps".into())
    } else {
        None
    }
}

fn parse_kugou_song(song: &Value) -> Option<OnlineSong> {
    let raw_id = ["hash", "128hash", "320hash"]
        .iter()
        .find_map(|key| {
            song.get(*key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("");
    if raw_id.len() != 32 || !raw_id.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let title = value_text(song.get("songname"))
        .or_else(|| value_text(song.get("filename")))
        .unwrap_or_default();
    if title.is_empty() {
        return None;
    }
    let artist = value_text(song.get("singername")).filter(|value| !value.is_empty());
    let album = value_text(song.get("album_name")).filter(|value| !value.is_empty());
    let duration = duration_seconds(song.get("duration"));
    let quality = kugou_quality_hint(song);
    Some(OnlineSong {
        source: "kugou".into(),
        id: raw_id.to_ascii_lowercase(),
        title,
        artist,
        album,
        duration,
        quality,
        cover: None,
        paid: kugou_song_is_paid(song),
    })
}

async fn search_kugou_songs(keyword: &str, limit: usize) -> Result<Vec<OnlineSong>, String> {
    ensure_source_ready("kugou")?;
    let payload = get_api_json(
        KUGOU_SEARCH_API,
        &[
            ("format", "json".into()),
            ("keyword", keyword.to_string()),
            ("page", "1".into()),
            ("pagesize", limit.to_string()),
        ],
        Some("https://www.kugou.com/"),
    )
    .await
    .map_err(|err| source_error_message("kugou", &err))?;
    let status = payload.get("status").and_then(Value::as_i64);
    if status.is_some_and(|value| value != 1) {
        let message = payload_error_text(&payload)
            .unwrap_or_else(|| format!("酷狗音乐搜索失败（status {}）", status.unwrap_or_default()));
        return Err(source_error_message("kugou", &message));
    }
    let songs = payload
        .pointer("/data/info")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut out: Vec<OnlineSong> = songs.iter().filter_map(parse_kugou_song).collect();
    out.truncate(limit);
    Ok(out)
}

pub async fn search_songs(
    keyword: &str,
    source: &str,
    per_source_limit: usize,
    focus_title: Option<&str>,
    focus_artist: Option<&str>,
) -> Result<OnlineSearchResult, String> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Err("请输入搜索关键词".into());
    }
    let limit = per_source_limit.clamp(1, 30);
    let source = source.trim().to_ascii_lowercase();
    let providers: Vec<&str> = match source.as_str() {
        "netease" | "qq" | "kuwo" | "kugou" => vec![source.as_str()],
        _ => vec!["netease", "qq", "kuwo", "kugou"],
    };
    let mut items: Vec<OnlineSong> = Vec::new();
    let mut errors: Vec<OnlineSourceError> = Vec::new();
    for provider in &providers {
        let result = match *provider {
            "netease" => search_netease_songs(keyword, limit).await,
            "qq" => search_qq_songs(keyword, limit).await,
            "kugou" => search_kugou_songs(keyword, limit).await,
            _ => search_kuwo_songs(keyword, limit).await,
        };
        match result {
            Ok(mut list) => items.append(&mut list),
            Err(message) => errors.push(OnlineSourceError {
                source: (*provider).to_string(),
                message,
            }),
        }
    }
    if let Some(title) = focus_title.map(str::trim).filter(|v| !v.is_empty()) {
        let artist = focus_artist.map(str::trim).filter(|v| !v.is_empty());
        items.sort_by(|a, b| {
            let score_a = score_candidate(
                title,
                artist,
                None,
                &a.title,
                a.artist.as_deref(),
                a.duration,
                false,
                false,
            );
            let score_b = score_candidate(
                title,
                artist,
                None,
                &b.title,
                b.artist.as_deref(),
                b.duration,
                false,
                false,
            );
            score_b
                .partial_cmp(&score_a)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.paid.cmp(&b.paid))
        });
    } else {
        // 未指定聚焦歌曲时，把标注为付费的结果稳定排到后面，优先展示可下载版本。
        items.sort_by_key(|song| song.paid);
    }
    if items.is_empty() && !errors.is_empty() && errors.len() == providers.len() {
        let detail = errors
            .iter()
            .map(|item| format!("{}：{}", source_label(&item.source), item.message))
            .collect::<Vec<_>>()
            .join("；");
        return Err(format!("在线搜索失败：{detail}"));
    }
    Ok(OnlineSearchResult { items, errors })
}

fn extension_from_url(url: &str) -> Option<String> {
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    let name = without_query.rsplit('/').next().unwrap_or(without_query);
    let (_, ext) = name.rsplit_once('.')?;
    let ext = ext.to_ascii_lowercase();
    if matches!(
        ext.as_str(),
        "mp3" | "flac" | "m4a" | "aac" | "ogg" | "opus" | "wav"
    ) {
        Some(ext)
    } else {
        None
    }
}

fn upgrade_audio_url(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(rest) = trimmed.strip_prefix("http://") {
        let host = rest.split('/').next().unwrap_or("");
        if host.contains("qqmusic.qq.com")
            || host.contains("kuwo.cn")
            || host.contains("126.net")
        {
            return format!("https://{rest}");
        }
    }
    trimmed.to_string()
}

fn quality_label_from_br(br: u32) -> String {
    if br >= 192 {
        format!("高品质 MP3 · {br}kbps")
    } else if br > 0 {
        format!("标准 MP3 · {br}kbps")
    } else {
        "MP3".into()
    }
}

fn mp3_format_from_url(url: &str) -> Result<String, String> {
    match extension_from_url(url) {
        Some(ext) if ext == "mp3" => Ok(ext),
        Some(ext) => Err(format!(
            "音源返回 {} 格式，已跳过（仅支持 MP3）",
            ext.to_ascii_uppercase()
        )),
        None => Ok("mp3".into()),
    }
}

fn value_has_trial_marker(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(text)) => !text.trim().is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

fn netease_response_is_trial(item: &Value) -> bool {
    value_has_trial_marker(item.get("freeTrialInfo"))
}

fn qq_trial_url(url_or_name: &str) -> bool {
    let without_query = url_or_name
        .trim()
        .split(['?', '#'])
        .next()
        .unwrap_or(url_or_name);
    let name = without_query.rsplit('/').next().unwrap_or(without_query);
    name.to_ascii_lowercase().starts_with("rs02") || name.contains("试听")
}

fn vkeys_data_looks_trial(data: &Value) -> bool {
    let label = value_text(data.get("quality")).unwrap_or_default();
    if label.contains("试听") || label.contains("片段") {
        return true;
    }
    let kbps = value_text(data.get("kbps")).and_then(|value| parse_kbps(&value));
    kbps.is_some_and(|value| value <= 64)
}

async fn netease_direct_audio(id: &str, br: u32) -> Result<Option<ResolvedAudio>, String> {
    let payload = get_api_json_with_headers(
        &format!("{NETEASE_API}/song/enhance/player/url"),
        &[
            ("id", id.to_string()),
            ("ids", format!("[{id}]")),
            ("br", br.to_string()),
        ],
        Some("https://music.163.com/"),
        &[
            ("Origin", "https://music.163.com"),
            ("Cookie", NETEASE_WEB_COOKIE),
        ],
    )
    .await?;
    if let Some(message) = payload_error_text(&payload).filter(|text| is_risk_control_text(text)) {
        return Err(message);
    }
    let Some(item) = payload
        .get("data")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
    else {
        return Err("网易云音乐返回数据异常".into());
    };
    let url = item
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(url) = url else {
        return Ok(None);
    };
    if netease_response_is_trial(item) {
        return Err("网易云音乐仅提供付费歌曲试听片段，请选择其他来源或其他搜索结果".into());
    }
    let url = url.to_string();
    let actual_br = item
        .get("br")
        .and_then(Value::as_u64)
        .map(|value| value as u32)
        .unwrap_or(br);
    // 网易云接口返回的 br 单位是 bps（如 128012 / 320000），无损通常 >= 600000。
    if actual_br >= 600_000 {
        return Err("网易云音乐返回了非 MP3 音质，已重试（仅支持 MP3）".into());
    }
    let kbps = (actual_br + 500) / 1000;
    let kind = item
        .get("type")
        .and_then(Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if !kind.is_empty() && kind != "mp3" {
        return Err(format!(
            "网易云音乐返回 {} 格式，已跳过（仅支持 MP3）",
            kind.to_ascii_uppercase()
        ));
    }
    let format = mp3_format_from_url(&url)?;
    let size = item
        .get("size")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0);
    Ok(Some(ResolvedAudio {
        url: upgrade_audio_url(&url),
        format,
        bitrate: if kbps > 0 { Some(kbps) } else { None },
        size,
        quality: Some(quality_label_from_br(kbps)),
    }))
}

async fn resolve_netease_audio(id: &str, quality: &str) -> Result<ResolvedAudio, String> {
    ensure_source_ready("netease")?;
    let plan: &[u32] = if quality == "standard" {
        &[128_000]
    } else {
        &[320_000, 128_000]
    };
    let mut last_error: Option<String> = None;
    for br in plan {
        match netease_direct_audio(id, *br).await {
            Ok(Some(audio)) => return Ok(audio),
            Ok(None) => {
                last_error = Some("网易云音乐未找到可下载音频（可能受版权或会员限制）".into());
            }
            Err(err) => {
                if is_rate_limit_text(&err) {
                    return Err(source_error_message("netease", &err));
                }
                let trial = err.contains("试听片段");
                last_error = Some(err);
                if trial {
                    break;
                }
            }
        }
    }
    // 最后尝试公共解析站兜底（多数歌曲仍受会员限制，仅作补充）。
    if let Ok(payload) = get_api_json(
        &format!("{VKEYS_API}/netease"),
        &[("id", id.to_string())],
        None,
    )
    .await
    {
        let data = payload.get("data").cloned().unwrap_or(Value::Null);
        if !vkeys_data_looks_trial(&data) {
            if let Some(url) = data
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if let Ok(format) = mp3_format_from_url(url) {
                    return Ok(ResolvedAudio {
                        url: upgrade_audio_url(url),
                        format,
                        bitrate: None,
                        size: None,
                        quality: Some("MP3".into()),
                    });
                }
            }
        }
    }
    let message = last_error.unwrap_or_else(|| "网易云音乐解析失败".into());
    Err(source_error_message("netease", &message))
}

fn random_qq_digits(length: usize) -> String {
    let mut out = String::with_capacity(length);
    let mut bytes = [0u8; 8];
    let _ = getrandom::getrandom(&mut bytes);
    let mut value = u64::from_le_bytes(bytes);
    while out.len() < length {
        if value == 0 {
            let _ = getrandom::getrandom(&mut bytes);
            value = u64::from_le_bytes(bytes);
        }
        out.push(char::from(b'0' + (value % 10) as u8));
        value /= 10;
    }
    out
}

async fn qq_media_mid(song_mid: &str) -> Result<String, String> {
    if let Some(media_mid) = cached_qq_media_mid(song_mid) {
        return Ok(media_mid);
    }
    let payload = get_api_json_with_headers(
        QQ_SONG_DETAIL_API,
        &[
            ("songmid", song_mid.to_string()),
            ("format", "json".into()),
            ("platform", "yqq".into()),
        ],
        Some("https://y.qq.com/"),
        &[("Origin", "https://y.qq.com")],
    )
    .await?;
    let media_mid = payload
        .pointer("/data/0/file/media_mid")
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .pointer("/data/0/file/strMediaMid")
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "QQ 音乐未找到可下载音频".to_string())?;
    remember_qq_media_mid(song_mid, &media_mid);
    Ok(media_mid)
}

async fn resolve_qq_direct_vkey(song_mid: &str, quality_key: &str) -> Result<ResolvedAudio, String> {
    let media_mid = qq_media_mid(song_mid).await?;
    let (prefix, bitrate) = if quality_key == "320" {
        ("M800", 320u32)
    } else {
        ("M500", 128u32)
    };
    let filename = format!("{prefix}{media_mid}.mp3");
    let guid = random_qq_digits(10);
    let uin = random_qq_digits(10);
    let data = serde_json::json!({
        "req_0": {
            "module": "vkey.GetVkeyServer",
            "method": "CgiGetVkey",
            "param": {
                "guid": guid,
                "songmid": [song_mid],
                "songtype": [0],
                "uin": uin,
                "loginflag": 1,
                "platform": "20",
                "filename": [filename],
            }
        },
        "comm": {
            "uin": uin,
            "format": "json",
            "ct": 24,
            "cv": 0,
        }
    });
    let payload = get_api_json_with_headers(
        QQ_MUSICU_API,
        &[("data", data.to_string())],
        Some("https://y.qq.com/portal/player.html"),
        &[("Origin", "https://y.qq.com")],
    )
    .await?;
    if let Some(message) = payload_error_text(&payload).filter(|text| is_risk_control_text(text)) {
        return Err(message);
    }
    let info = payload
        .pointer("/req_0/data/midurlinfo/0")
        .or_else(|| {
            payload
                .pointer("/req_0/data/midurlinfo")
                .and_then(Value::as_array)
                .and_then(|items| items.first())
        });
    let purl = info
        .and_then(|item| item.get("purl"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if purl.is_empty() {
        return Err("QQ 音乐未找到可下载音频（可能受版权或会员限制）".into());
    }
    let returned_filename = info
        .and_then(|item| item.get("filename"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if qq_trial_url(purl) || qq_trial_url(returned_filename) {
        return Err("QQ 音乐仅提供付费歌曲试听片段，请选择其他来源或其他搜索结果".into());
    }
    let url = if purl.starts_with("http") {
        purl.to_string()
    } else {
        format!("https://ws.stream.qqmusic.qq.com/{purl}")
    };
    let quality_label = if bitrate >= 192 {
        format!("高品质 MP3 · {bitrate}kbps")
    } else {
        format!("标准 MP3 · {bitrate}kbps")
    };
    Ok(ResolvedAudio {
        url: upgrade_audio_url(&url),
        format: "mp3".into(),
        bitrate: Some(bitrate),
        size: None,
        quality: Some(quality_label),
    })
}

async fn fetch_vkeys_qq_url(mid: &str, quality_code: &str) -> Result<Value, String> {
    let params = [
        ("mid", mid.to_string()),
        ("quality", quality_code.to_string()),
    ];
    let mut first_error: Option<String> = None;
    for url in [
        VKEYS_QQ_LINK_API.to_string(),
        format!("{VKEYS_API}/tencent/geturl"),
    ] {
        match get_api_json(&url, &params, None).await {
            Ok(payload) => {
                let code = payload
                    .get("code")
                    .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
                let data = payload.get("data").filter(|data| {
                    data.get("url")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .is_some_and(|value| !value.is_empty())
                });
                if matches!(code, Some(0) | Some(200)) && data.is_some() {
                    return Ok(data.cloned().unwrap_or(Value::Null));
                }
                let message = payload
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("QQ 音乐解析失败")
                    .to_string();
                if first_error.is_none() {
                    first_error = Some(message);
                }
            }
            Err(err) => {
                if first_error.is_none() {
                    first_error = Some(err);
                }
            }
        }
    }
    Err(first_error.unwrap_or_else(|| "QQ 音乐解析失败".to_string()))
}

async fn resolve_qq_from_vkeys(mid: &str, quality_code: &str) -> Result<ResolvedAudio, String> {
    let data = fetch_vkeys_qq_url(mid, quality_code).await?;
    let url = data
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("");
    if url.is_empty() {
        return Err("QQ 音乐未找到可下载音频".into());
    }
    let label = value_text(data.get("quality")).unwrap_or_default();
    let kbps = value_text(data.get("kbps")).and_then(|value| parse_kbps(&value));
    if vkeys_data_looks_trial(&data) || qq_trial_url(url) {
        return Err("QQ 音乐仅提供付费歌曲试听片段，请选择其他来源或其他搜索结果".into());
    }
    if label.contains("无损") || label.contains("SQ") || label.contains("母带") {
        return Err("QQ 音乐返回了非 MP3 音质，已重试（仅支持 MP3）".into());
    }
    let format = mp3_format_from_url(url)?;
    let size = value_text(data.get("size")).and_then(|value| parse_size_text(&value));
    let quality_label = if label.is_empty() {
        kbps.map(|value| {
            if value >= 192 {
                format!("高品质 MP3 · {value}kbps")
            } else {
                format!("标准 MP3 · {value}kbps")
            }
        })
    } else {
        Some(format!(
            "{}{}",
            label,
            kbps.map(|value| format!(" · {value}kbps")).unwrap_or_default()
        ))
    };
    Ok(ResolvedAudio {
        url: upgrade_audio_url(url),
        format,
        bitrate: kbps,
        size,
        quality: quality_label,
    })
}

async fn resolve_qq_audio(mid: &str, quality: &str) -> Result<ResolvedAudio, String> {
    ensure_source_ready("qq")?;
    // 公共解析站的 QQ 音频优先标准/高品质 MP3 档位（8=320kbps、6=128kbps，均为 .mp3）；
    // 4 等档位会返回 m4a，不再使用。第三方失败时回退 QQ 直连 vkey（免费歌曲可匿名拿 128k MP3）。
    let attempts: &[(&str, &str)] = if quality == "standard" {
        &[("direct", "128"), ("vkeys", "6")]
    } else {
        &[("vkeys", "8"), ("direct", "128"), ("vkeys", "6")]
    };
    let mut last_error: Option<String> = None;
    for (kind, arg) in attempts {
        let result = if *kind == "direct" {
            resolve_qq_direct_vkey(mid, arg).await
        } else {
            resolve_qq_from_vkeys(mid, arg).await
        };
        match result {
            Ok(audio) => return Ok(audio),
            Err(err) => {
                last_error = Some(err);
            }
        }
    }
    let message = last_error.unwrap_or_else(|| "QQ 音乐解析失败".into());
    Err(source_error_message("qq", &message))
}

async fn resolve_kuwo_audio(id: &str, quality: &str) -> Result<ResolvedAudio, String> {
    if quality == "standard" {
        return resolve_kuwo_plan(id, &["128kmp3", "192kmp3", "320kmp3"]).await;
    }
    resolve_kuwo_plan(id, &["320kmp3", "192kmp3", "128kmp3"]).await
}

async fn resolve_kuwo_plan(id: &str, plan: &[&str]) -> Result<ResolvedAudio, String> {
    ensure_source_ready("kuwo")?;
    let mut last_error: Option<String> = None;
    for br in plan {
        let params = [
            ("f", "web".to_string()),
            ("source", "kwplayer_ar_5.1.0.0_B_jiakong_vh.apk".to_string()),
            ("type", "convert_url_with_sign".to_string()),
            ("br", (*br).to_string()),
            ("rid", id.to_string()),
        ];
        match get_api_json(KUWO_MOBI_API, &params, Some("https://www.kuwo.cn/")).await {
            Ok(payload) => {
                if let Some(message) =
                    payload_error_text(&payload).filter(|text| is_risk_control_text(text))
                {
                    return Err(source_error_message("kuwo", &message));
                }
                let data = payload.get("data").cloned().unwrap_or(Value::Null);
                let url = data
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("");
                let bitrate = data
                    .get("bitrate")
                    .and_then(|v| v.as_u64())
                    .map(|v| v as u32)
                    .unwrap_or(0);
                if url.is_empty() || bitrate <= 1 {
                    last_error = Some("酷我音乐未找到可下载音频".into());
                    continue;
                }
                let format = value_text(data.get("format"))
                    .map(|v| v.to_ascii_lowercase())
                    .or_else(|| extension_from_url(url))
                    .unwrap_or_else(|| "mp3".into());
                if format != "mp3" {
                    last_error = Some(format!(
                        "酷我音乐返回了 {} 格式，已重试（仅支持 MP3）",
                        format.to_ascii_uppercase()
                    ));
                    continue;
                }
                let quality_label = match bitrate {
                    value if value >= 128 => Some(format!("MP3 · {value}kbps")),
                    _ => None,
                };
                return Ok(ResolvedAudio {
                    url: upgrade_audio_url(url),
                    format: "mp3".into(),
                    bitrate: Some(bitrate),
                    size: None,
                    quality: quality_label,
                });
            }
            Err(err) => {
                let mapped = source_error_message("kuwo", &err);
                if is_risk_control_text(&err) || is_risk_control_text(&mapped) {
                    return Err(mapped);
                }
                last_error = Some(mapped);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "酷我音乐解析失败".into()))
}

async fn resolve_kugou_audio(id: &str, _quality: &str) -> Result<ResolvedAudio, String> {
    ensure_source_ready("kugou")?;
    let payload = get_api_json(
        KUGOU_SONG_INFO_API,
        &[
            ("cmd", "playInfo".into()),
            ("hash", id.to_string()),
        ],
        Some("https://m.kugou.com/"),
    )
    .await
    .map_err(|err| source_error_message("kugou", &err))?;
    let error = value_text(payload.get("error")).unwrap_or_default();
    let status = payload.get("status").and_then(Value::as_i64).unwrap_or(0);
    let url = payload
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("");
    if error.contains("付费") || error.contains("试听") || error.contains("会员") {
        return Err("酷狗音乐仅提供付费歌曲试听片段，请选择其他来源或其他搜索结果".into());
    }
    if status != 1 || url.is_empty() {
        return Err("酷狗音乐未找到可下载音频（可能受版权或会员限制）".into());
    }
    let file_name = value_text(payload.get("fileName")).unwrap_or_default();
    if file_name.contains("试听") || url.contains("/part/") {
        return Err("酷狗音乐仅提供付费歌曲试听片段，请选择其他来源或其他搜索结果".into());
    }
    let format = value_text(payload.get("extName"))
        .map(|value| value.to_ascii_lowercase())
        .or_else(|| extension_from_url(url))
        .unwrap_or_else(|| "mp3".into());
    if format != "mp3" {
        return Err(format!(
            "酷狗音乐返回了 {} 格式，已重试（仅支持 MP3）",
            format.to_ascii_uppercase()
        ));
    }
    let bitrate = payload
        .get("bitRate")
        .and_then(Value::as_u64)
        .map(|value| value as u32)
        .filter(|value| *value > 0);
    let size = payload
        .get("fileSize")
        .and_then(Value::as_u64)
        .filter(|value| *value > 0);
    let quality_label = bitrate.map(|value| {
        if value >= 192 {
            format!("高品质 MP3 · {value}kbps")
        } else {
            format!("标准 MP3 · {value}kbps")
        }
    });
    Ok(ResolvedAudio {
        url: upgrade_audio_url(url),
        format: "mp3".into(),
        bitrate,
        size,
        quality: quality_label,
    })
}

pub async fn resolve_audio(
    source: &str,
    id: &str,
    quality: &str,
) -> Result<ResolvedAudio, String> {
    let id = id.trim();
    if id.is_empty() {
        return Err("在线歌曲 ID 无效".into());
    }
    match source.trim().to_ascii_lowercase().as_str() {
        "netease" => resolve_netease_audio(id, quality).await,
        "qq" => resolve_qq_audio(id, quality).await,
        "kuwo" => resolve_kuwo_audio(id, quality).await,
        "kugou" => resolve_kugou_audio(id, quality).await,
        _ => Err("不支持的在线音乐来源".into()),
    }
}

pub async fn download_audio<F>(
    source: &str,
    url: &str,
    target: &Path,
    mut on_progress: F,
) -> Result<u64, String>
where
    F: FnMut(u64, Option<u64>) -> bool,
{
    let referer = match source.trim().to_ascii_lowercase().as_str() {
        "netease" => Some("https://music.163.com/"),
        "qq" => Some("https://y.qq.com/"),
        "kuwo" => Some("https://www.kuwo.cn/"),
        "kugou" => Some("https://www.kugou.com/"),
        _ => None,
    };
    let mut request = download_client()
        .get(url)
        .header("Accept", "*/*");
    if let Some(referer) = referer {
        request = request.header("Referer", referer);
    }
    let mut resp = request
        .send()
        .await
        .map_err(|_| "下载音频失败：网络错误".to_string())?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Err(format!("下载音频失败（HTTP {status}）"));
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("text/html") || content_type.contains("application/json") {
        return Err("下载链接未返回音频文件（可能无版权或链接已失效）".into());
    }
    let total = resp.content_length().filter(|value| *value > 0);
    let mut file = fs::File::create(target).map_err(|err| format!("创建音频临时文件失败：{err}"))?;
    let mut received: u64 = 0;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "下载音频失败：网络中断".to_string())?
    {
        if chunk.is_empty() {
            continue;
        }
        file.write_all(&chunk)
            .map_err(|err| format!("写入音频临时文件失败：{err}"))?;
        received += chunk.len() as u64;
        if !on_progress(received, total) {
            let _ = file.flush();
            drop(file);
            return Err("已取消下载".into());
        }
    }
    file.flush()
        .map_err(|err| format!("写入音频临时文件失败：{err}"))?;
    drop(file);
    if received == 0 {
        return Err("下载的音频文件为空".into());
    }
    Ok(received)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_lyrics_are_converted_to_timed_lrc() {
        let (lyrics, synced) = clean_online_lyrics(Some("第一句\n第二句"), Some(10));
        let lyrics = lyrics.expect("lyrics");
        assert!(!synced);
        assert!(lyrics.starts_with("[00:01.00]第一句"));
        assert_eq!(lyrics.lines().count(), 2);
        assert!(lyrics.lines().nth(1).unwrap().starts_with("[00:"));
    }

    #[test]
    fn candidate_scoring_prefers_matching_artist_and_title() {
        let good = score_candidate(
            "晴天",
            Some("周杰伦"),
            Some(270),
            "晴天",
            Some("周杰伦"),
            Some(270),
            true,
            true,
        );
        let mismatch = score_candidate(
            "晴天",
            Some("周杰伦"),
            Some(270),
            "七里香",
            Some("周杰伦"),
            Some(299),
            true,
            true,
        );
        assert!(good > 150.0);
        assert!(mismatch < 0.0);
    }

    #[test]
    fn timed_lrc_is_preserved() {
        let raw = "[00:01.00]窗外的麻雀\n[00:05.20]在电线杆上多嘴";
        let (lyrics, synced) = clean_online_lyrics(Some(raw), Some(269));
        assert!(synced);
        assert_eq!(lyrics.as_deref(), Some(raw));
    }

    #[test]
    fn online_duration_and_size_text_are_parsed() {
        assert_eq!(parse_duration_text("4分29秒"), Some(269));
        assert_eq!(parse_duration_text("3分"), Some(180));
        assert_eq!(parse_duration_text("245"), Some(245));
        assert_eq!(parse_size_text("11.94MB"), Some((11.94_f64 * 1024.0 * 1024.0).round() as u64));
        assert_eq!(parse_size_text("812KB"), Some(812 * 1024));
        assert_eq!(parse_kbps("320kbps"), Some(320));
    }

    #[test]
    fn kuwo_search_payload_is_parsed() {
        let raw = "{'abslist':[{'NAME':'晴天&nbsp;(Live)','SONGNAME':'晴天&nbsp;(Live)','ARTIST':'周杰伦','ALBUM':'','DURATION':'269','MUSICRID':'MUSIC_51685512','MINFO':'level:p,bitrate:320,format:mp3,size:10Mb'}]}";
        let entries = kuwo_entries(raw);
        assert_eq!(entries.len(), 1);
        assert_eq!(kuwo_field(&entries[0], "SONGNAME").as_deref(), Some("晴天 (Live)"));
        assert_eq!(kuwo_field(&entries[0], "MUSICRID").as_deref(), Some("MUSIC_51685512"));
        assert_eq!(kuwo_field(&entries[0], "DURATION").as_deref(), Some("269"));
        assert_eq!(kuwo_quality_hint(&entries[0]).as_deref(), Some("最高 320kbps"));
    }

    #[test]
    fn search_quality_hints_are_extracted() {
        let netease = serde_json::json!({
            "h": {"br": 320000},
            "m": {"br": 192000},
            "l": {"br": 128000},
            "privilege": {"fl": 320000}
        });
        assert_eq!(netease_quality_hint(&netease).as_deref(), Some("最高 320kbps"));
        let netease_low = serde_json::json!({"l": {"br": 128000}});
        assert_eq!(netease_quality_hint(&netease_low).as_deref(), Some("最高 128kbps"));
        let netease_none = serde_json::json!({});
        assert_eq!(netease_quality_hint(&netease_none), None);

        let qq_high = serde_json::json!({
            "file": {"size_128mp3": 4000000, "size_320mp3": 10000000}
        });
        assert_eq!(qq_quality_hint(&qq_high).as_deref(), Some("最高 320kbps"));
        let qq_standard = serde_json::json!({"file": {"size_128mp3": 4000000}});
        assert_eq!(qq_quality_hint(&qq_standard).as_deref(), Some("最高 128kbps"));
        let qq_none = serde_json::json!({"file": {}});
        assert_eq!(qq_quality_hint(&qq_none), None);
    }

    #[test]
    fn kugou_search_song_is_parsed() {
        let song = serde_json::json!({
            "songname": "光",
            "singername": "陈粒",
            "album_name": "如也",
            "duration": 141,
            "hash": "3B29B4742B15AEB3706125595222822B",
            "320hash": "BB34C7EF0CE67ED6C3591FD36E793003",
            "privilege": 10
        });
        let parsed = parse_kugou_song(&song).expect("kugou song");
        assert_eq!(parsed.source, "kugou");
        assert_eq!(parsed.id, "3b29b4742b15aeb3706125595222822b");
        assert_eq!(parsed.title, "光");
        assert_eq!(parsed.artist.as_deref(), Some("陈粒"));
        assert_eq!(parsed.album.as_deref(), Some("如也"));
        assert_eq!(parsed.duration, Some(141));
        assert_eq!(parsed.quality.as_deref(), Some("最高 320kbps"));
        assert!(parsed.paid);

        let free = serde_json::json!({
            "songname": "光",
            "singername": "陈粒",
            "duration": 233,
            "hash": "a6b9a84455ca95c0ce2b74bc4ec3c436",
            "privilege": 0
        });
        let parsed_free = parse_kugou_song(&free).expect("free kugou song");
        assert!(!parsed_free.paid);
        assert_eq!(parsed_free.quality.as_deref(), Some("最高 128kbps"));
        assert!(parse_kugou_song(&serde_json::json!({"hash": "short"})).is_none());
    }

    #[test]
    fn trial_preview_sources_are_detected() {
        let trial = serde_json::json!({"freeTrialInfo": {"fragmentType": -1, "start": 0, "end": 30}});
        let full = serde_json::json!({"freeTrialInfo": null});
        assert!(netease_response_is_trial(&trial));
        assert!(!netease_response_is_trial(&full));
        assert!(!netease_response_is_trial(&serde_json::json!({})));

        assert!(qq_trial_url("RS02003Qui1q2u1Zho.mp3?guid=1"));
        assert!(qq_trial_url(
            "https://ws.stream.qqmusic.qq.com/RS02003Qui1q2u1Zho.mp3"
        ));
        assert!(!qq_trial_url("M5000036s6SN3OzVrH.mp3?guid=1"));
        assert!(!qq_trial_url(
            "https://ws.stream.qqmusic.qq.com/M5000036s6SN3OzVrH.mp3"
        ));

        assert!(vkeys_data_looks_trial(
            &serde_json::json!({"quality": "试听", "kbps": "128"})
        ));
        assert!(vkeys_data_looks_trial(
            &serde_json::json!({"quality": "标准", "kbps": "64kbps"})
        ));
        assert!(!vkeys_data_looks_trial(
            &serde_json::json!({"quality": "高品质", "kbps": "320kbps"})
        ));
    }

    #[test]
    fn online_url_helpers_detect_format_and_upgrade_https() {
        assert_eq!(extension_from_url("https://a/b/c.flac?x=1").as_deref(), Some("flac"));
        assert_eq!(extension_from_url("http://a/b/c.mp3").as_deref(), Some("mp3"));
        assert_eq!(mp3_format_from_url("https://a/b/c.mp3?x=1").unwrap(), "mp3");
        assert_eq!(mp3_format_from_url("https://a/b/stream").unwrap(), "mp3");
        assert!(mp3_format_from_url("https://a/b/c.flac").is_err());
        assert_eq!(
            upgrade_audio_url("http://ws.stream.qqmusic.qq.com/a.mp3"),
            "https://ws.stream.qqmusic.qq.com/a.mp3"
        );
        assert_eq!(
            upgrade_audio_url("http://kw-er.kuwo.cn/a.mp3"),
            "https://kw-er.kuwo.cn/a.mp3"
        );
    }

    #[test]
    fn risk_control_error_enters_and_clears_source_cooldown() {
        clear_online_cooldown("online");
        assert!(!source_is_cooling_down("online"));
        assert!(is_risk_control_text("cookie异常：账号被风控无法获取"));
        assert!(is_rate_limit_text("请求过于频繁，请稍后再试"));
        assert!(is_rate_limit_text("HTTP 429 Too Many Requests"));
        assert!(!is_risk_control_text("未找到可下载音频"));

        // 第三方公共接口 Cookie 失效不应冻结整个来源，且文案改为友好提示。
        let cookie_message = source_error_message("online", "cookie异常：账号被风控无法获取");
        assert!(cookie_message.contains("公共解析接口暂时受限"));
        assert!(!cookie_message.contains("暂停该来源"));
        assert!(!source_is_cooling_down("online"));

        let message = source_error_message("online", "请求过于频繁，请稍后再试");
        assert!(message.contains("已触发上游风控"));
        assert!(source_is_cooling_down("online"));
        let cooldown = source_cooldown_message("online").expect("cooldown message");
        assert!(cooldown.contains("冷却中"));
        assert!(ensure_source_ready("online").is_err());

        clear_online_cooldown("online");
        assert!(!source_is_cooling_down("online"));
    }

    #[test]
    fn ordinary_parse_error_does_not_enter_cooldown() {
        clear_online_cooldown("online");
        let message = source_error_message("online", "网易云音乐未找到可下载音频");
        assert_eq!(message, "网易云音乐未找到可下载音频");
        assert!(!source_is_cooling_down("online"));
        assert_eq!(http_status_error(429), "在线搜索失败：请求过于频繁（HTTP 429）");
    }

    #[test]
    fn payload_error_text_reads_common_fields() {
        let payload = serde_json::json!({"code": 500, "message": "cookie异常：账号被风控无法获取"});
        assert_eq!(
            payload_error_text(&payload).as_deref(),
            Some("cookie异常：账号被风控无法获取")
        );
        let json = serde_json::json!({"code": 0, "data": {}});
        assert_eq!(payload_error_text(&json), None);
    }
}
