use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const LRCLIB_API: &str = "https://lrclib.net/api";
const NETEASE_API: &str = "https://music.163.com/api";
const HK0_API: &str = "https://api.hk0.cc/api/kuwo";
const HK0_MIGU_API: &str = "https://api.hk0.cc/api/migu";
const HK0_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const HK0_REFERER: &str = "https://www.kuwo.cn/";
const MIGU_REFERER: &str = "https://music.migu.cn/";
const NETEASE_REFERER: &str = "https://music.163.com/";
const LOSSLESS_EXTS: &[&str] = &["flac", "wav", "aiff", "aif", "alac", "ape", "wv", "dsf", "dff"];
const USER_AGENT: &str = "jt-workbench-client (https://github.com/jiangood/jt_workbench)";
const SEARCH_TIMEOUT_SECS: u64 = 15;
const HK0_TIMEOUT_SECS: u64 = 25;
const ONLINE_REQUEST_INTERVAL_MS: u64 = 1200;
const ONLINE_REQUEST_JITTER_MS: u64 = 600;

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

fn http_status_error(status: u16) -> String {
    if status == 429 {
        "请求过于频繁（HTTP 429），请稍后重试".to_string()
    } else {
        format!("在线请求失败（HTTP {status}）")
    }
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

fn hk0_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::http::client_builder(HK0_UA)
            .connect_timeout(Duration::from_secs(SEARCH_TIMEOUT_SECS))
            .timeout(Duration::from_secs(HK0_TIMEOUT_SECS))
            .build()
            .expect("build hk0 client")
    })
}

fn download_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::http::client_builder(HK0_UA)
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(900))
            .build()
            .expect("build download client")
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

fn cover_marker_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(^|[^a-z0-9])(cover|live|remix|instrumental|karaoke|ktv|demo|acoustic|nightcore|speed\s*up|slowed|reverb|8d|mashup|medley|tribute|dj|0\.8x|1\.2x)([^a-z0-9]|$)",
        )
        .expect("cover marker regex")
    })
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

const ENCRYPTED_EXTS: &[&str] = &[
    "mgg", "mflac", "qmcflac", "qmc0", "qmc3", "ncm", "kgm", "kwm", "bkcmp3", "bkcflac",
    "tkm",
];

/// 随机发现使用的关键词池：以歌手为主，混入少量风格/场景词。
const DISCOVER_KEYWORDS: &[&str] = &[
    "周杰伦",
    "林俊杰",
    "陈奕迅",
    "邓紫棋",
    "五月天",
    "薛之谦",
    "李荣浩",
    "毛不易",
    "蔡依林",
    "孙燕姿",
    "王菲",
    "张学友",
    "刘德华",
    "周深",
    "张杰",
    "张惠妹",
    "莫文蔚",
    "梁静茹",
    "许巍",
    "朴树",
    "许嵩",
    "汪苏泷",
    "陈粒",
    "房东的猫",
    "告五人",
    "赵雷",
    "宋冬野",
    "李健",
    "那英",
    "陶喆",
    "王力宏",
    "张信哲",
    "伍佰",
    "任贤齐",
    "杨千嬅",
    "容祖儿",
    "Twins",
    "Beyond",
    "Taylor Swift",
    "Coldplay",
    "Ed Sheeran",
    "Adele",
    "Maroon 5",
    "华语流行",
    "经典老歌",
    "粤语经典",
    "国语流行",
    "民谣",
    "摇滚",
    "R&B",
    "电子",
    "治愈系",
    "怀旧金曲",
    "校园民谣",
    "影视原声",
    "动漫音乐",
    "旅行",
    "雨天",
];

async fn hk0_get(api: &str, params: &[(&str, String)]) -> Result<Value, String> {
    let mut last_error: Option<String> = None;
    for attempt in 0..3u64 {
        wait_online_slot().await;
        let response = hk0_client()
            .get(api)
            .query(params)
            .header("Accept", "application/json")
            .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
            .send()
            .await;
        let response = match response {
            Ok(response) => response,
            Err(_) => {
                last_error = Some("网络错误".into());
                tokio::time::sleep(Duration::from_millis(1000 + attempt * 1000)).await;
                continue;
            }
        };
        let status = response.status().as_u16();
        if status == 429 {
            last_error = Some("请求过于频繁".into());
            tokio::time::sleep(Duration::from_millis(2000 + attempt * 1000)).await;
            continue;
        }
        if status >= 400 {
            return Err(http_status_error(status));
        }
        let payload = match response.json::<Value>().await {
            Ok(payload) => payload,
            Err(_) => {
                last_error = Some("返回数据异常".into());
                tokio::time::sleep(Duration::from_millis(1000 + attempt * 1000)).await;
                continue;
            }
        };
        if payload.get("code").and_then(Value::as_i64) == Some(429) {
            last_error = Some("请求过于频繁".into());
            tokio::time::sleep(Duration::from_millis(2000 + attempt * 1000)).await;
            continue;
        }
        return Ok(payload);
    }
    Err(format!(
        "HK0 请求失败：{}",
        last_error.unwrap_or_else(|| "请稍后重试".into())
    ))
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

fn normalize_for_match(value: &str) -> String {
    value
        .chars()
        .flat_map(char::to_lowercase)
        .filter(|ch| ch.is_alphanumeric())
        .collect()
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

fn value_i64(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|value| value.round() as i64)),
        Value::String(text) => text.trim().parse::<f64>().ok().map(|value| value.round() as i64),
        _ => None,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSourceError {
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlinePlaylist {
    pub id: String,
    pub name: String,
    pub creator: Option<String>,
    pub cover: Option<String>,
    pub track_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSearchResult {
    pub items: Vec<OnlineSong>,
    pub errors: Vec<OnlineSourceError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist: Option<OnlinePlaylist>,
}

#[derive(Debug, Clone)]
pub struct ResolvedAudio {
    pub source: String,
    pub url: String,
    pub format: String,
    pub bitrate: Option<u32>,
    pub size: Option<u64>,
    pub quality: Option<String>,
}

fn looks_like_cover_or_variant(title: &str) -> bool {
    let lowered = title.to_lowercase();
    if COVER_MARKERS_CN.iter().any(|marker| lowered.contains(marker)) {
        return true;
    }
    if cover_marker_re().is_match(title) {
        return true;
    }
    title.contains('+') || title.contains('＋')
}

/// 允许同音字/错别字匹配：长标题（3 字及以上）对等长子串最多容忍 1 个字符差异，
/// 例如搜索“安河桥”可以匹配歌名“安和桥”。
fn contains_with_single_typo(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    if haystack.contains(needle) {
        return true;
    }
    let haystack_chars: Vec<char> = haystack.chars().collect();
    let needle_chars: Vec<char> = needle.chars().collect();
    let needle_len = needle_chars.len();
    if needle_len < 3 || haystack_chars.len() < needle_len {
        return false;
    }
    haystack_chars
        .windows(needle_len)
        .any(|window| {
            window
                .iter()
                .zip(needle_chars.iter())
                .filter(|(left, right)| left != right)
                .count()
                <= 1
        })
}

fn matches_keyword_query(
    title: &str,
    artist: Option<&str>,
    keyword: &str,
    expected_title: &str,
    expected_artist: &str,
) -> bool {
    let normalized_title = normalize_for_match(title);
    let normalized_artist = normalize_for_match(artist.unwrap_or(""));
    let combined = format!("{normalized_title}{normalized_artist}");
    let expected_title_norm = normalize_for_match(expected_title);
    let expected_artist_norm = normalize_for_match(expected_artist);
    if !expected_title_norm.is_empty()
        && !contains_with_single_typo(&normalized_title, &expected_title_norm)
    {
        return false;
    }
    if !expected_artist_norm.is_empty()
        && !contains_with_single_typo(&normalized_artist, &expected_artist_norm)
    {
        return false;
    }
    let tokens: Vec<String> = keyword
        .split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | '，' | '、' | '/'))
        .map(normalize_for_match)
        .filter(|token| !token.is_empty())
        .collect();
    if tokens.is_empty() {
        return true;
    }
    if !tokens
        .iter()
        .any(|token| contains_with_single_typo(&combined, token))
    {
        return false;
    }
    if tokens.len() >= 2 {
        if !tokens
            .iter()
            .any(|token| contains_with_single_typo(&normalized_title, token))
        {
            return false;
        }
        if !tokens
            .iter()
            .any(|token| contains_with_single_typo(&normalized_artist, token))
        {
            return false;
        }
    }
    true
}

fn parse_hk0_search_payload(payload: &Value) -> Result<(Vec<OnlineSong>, usize), String> {
    let code = payload.get("code").and_then(Value::as_i64);
    if code != Some(200) {
        let message = payload_error_text(payload).unwrap_or_else(|| "HK0 搜索失败".into());
        return Err(message);
    }
    let data = payload.get("data").cloned().unwrap_or(Value::Null);
    let total = data
        .get("total")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(0);
    let list = data
        .get("list")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut items = Vec::new();
    for candidate in list {
        if !candidate.is_object() {
            continue;
        }
        if candidate.get("pay").and_then(Value::as_bool) == Some(true)
            || candidate.get("vip").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let Some(id) = value_text(candidate.get("id")).or_else(|| value_text(candidate.get("rid")))
        else {
            continue;
        };
        let title = value_text(candidate.get("name")).unwrap_or_default();
        if id.is_empty() || title.is_empty() {
            continue;
        }
        let artist = value_text(candidate.get("artist"));
        let album = value_text(candidate.get("album"));
        let duration = duration_seconds(candidate.get("duration"));
        let cover = value_text(candidate.get("cover"));
        items.push(OnlineSong {
            source: "hk0".into(),
            id,
            title,
            artist,
            album,
            duration,
            quality: None,
            cover,
            paid: false,
            ext: None,
        });
    }
    Ok((items, total))
}

fn random_u64() -> u64 {
    let mut bytes = [0u8; 8];
    if getrandom::getrandom(&mut bytes).is_ok() {
        u64::from_le_bytes(bytes)
    } else {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos() as u64)
            .unwrap_or(0)
    }
}

fn shuffle_items<T>(items: &mut [T]) {
    if items.len() < 2 {
        return;
    }
    for index in (1..items.len()).rev() {
        let swap_with = (random_u64() % (index as u64 + 1)) as usize;
        items.swap(index, swap_with);
    }
}

async fn hk0_search_page(
    keyword: &str,
    page: usize,
    limit: usize,
) -> Result<(Vec<OnlineSong>, usize), String> {
    let payload = hk0_get(
        HK0_API,
        &[
            ("type", "search".into()),
            ("keyword", keyword.to_string()),
            ("page", page.to_string()),
            ("limit", limit.to_string()),
            ("br", "1".into()),
            ("lyric", "0".into()),
        ],
    )
    .await?;
    parse_hk0_search_payload(&payload)
}

fn parse_migu_search_payload(payload: &Value) -> Result<(Vec<OnlineSong>, usize), String> {
    let code = payload.get("code").and_then(Value::as_i64);
    if code != Some(200) {
        let message = payload_error_text(payload).unwrap_or_else(|| "咪咕搜索失败".into());
        return Err(message);
    }
    let data = payload.get("data").cloned().unwrap_or(Value::Null);
    let total = data
        .get("total")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(0);
    let list = data
        .get("list")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut items = Vec::new();
    for candidate in list {
        if !candidate.is_object() {
            continue;
        }
        if candidate
            .get("lossless_available")
            .and_then(Value::as_bool)
            == Some(false)
        {
            continue;
        }
        if candidate.get("playable").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let Some(id) = value_text(candidate.get("id")).or_else(|| value_text(candidate.get("contentId")))
        else {
            continue;
        };
        let title = value_text(candidate.get("name")).unwrap_or_default();
        if id.is_empty() || title.is_empty() {
            continue;
        }
        items.push(OnlineSong {
            source: "migu".into(),
            id,
            title,
            artist: value_text(candidate.get("artist")),
            album: value_text(candidate.get("album")),
            duration: duration_seconds(candidate.get("duration")),
            quality: Some("FLAC 无损".into()),
            cover: value_text(candidate.get("cover")),
            paid: false,
            ext: Some("flac".into()),
        });
    }
    Ok((items, total))
}

async fn migu_search_page(
    keyword: &str,
    limit: usize,
) -> Result<(Vec<OnlineSong>, usize), String> {
    let payload = hk0_get(
        HK0_MIGU_API,
        &[
            ("type", "search".into()),
            ("keyword", keyword.to_string()),
            ("page", "1".into()),
            ("limit", limit.clamp(1, 30).to_string()),
            ("br", "1".into()),
            ("lyric", "0".into()),
        ],
    )
    .await?;
    parse_migu_search_payload(&payload)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NeteaseLink {
    Song(String),
    Playlist(String),
}

fn netease_link_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)music\.163\.com[^\s"'<>]+"#).expect("netease link regex"))
}

fn netease_id_param_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)[?&#]id=(\d+)").expect("netease id param regex"))
}

fn netease_path_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)/(?:song|playlist)/(\d+)").expect("netease path regex"))
}

fn parse_netease_link(input: &str) -> Result<Option<NeteaseLink>, String> {
    let raw = input.trim();
    let Some(matched) = netease_link_re().find(raw) else {
        if raw.to_ascii_lowercase().contains("music.163.com") {
            return Err("无法识别网易云链接，请复制完整的歌曲或歌单链接".into());
        }
        return Ok(None);
    };
    let mut candidate = matched.as_str().to_string();
    if let Some(index) = candidate.find(['(', '（', ')', '）', '，', '。']) {
        candidate.truncate(index);
    }
    let candidate = candidate.trim_end_matches(['.', ',', ';', '；', '、', '!', '！']);
    let lower = candidate.to_ascii_lowercase();
    let is_playlist = lower.contains("playlist");
    let is_song = lower.contains("song") || lower.contains("/track");
    if !is_playlist && !is_song {
        return Err("仅支持网易云歌曲或歌单链接".into());
    }
    let id = netease_id_param_re()
        .captures(candidate)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_string())
        .or_else(|| {
            netease_path_id_re()
                .captures(candidate)
                .and_then(|caps| caps.get(1))
                .map(|m| m.as_str().to_string())
        });
    let Some(id) = id else {
        return Err("网易云链接中未找到歌曲或歌单 ID".into());
    };
    if is_playlist {
        Ok(Some(NeteaseLink::Playlist(id)))
    } else {
        Ok(Some(NeteaseLink::Song(id)))
    }
}

#[derive(Debug, Clone, Default)]
struct NeteaseSong {
    id: String,
    title: String,
    artist: Option<String>,
    album: Option<String>,
    duration: Option<i64>,
    cover: Option<String>,
}

impl NeteaseSong {
    fn to_online_song(&self) -> OnlineSong {
        OnlineSong {
            source: "netease".into(),
            id: self.id.clone(),
            title: self.title.clone(),
            artist: self.artist.clone(),
            album: self.album.clone(),
            duration: self.duration,
            quality: Some("FLAC 无损".into()),
            cover: self.cover.clone(),
            paid: false,
            ext: Some("flac".into()),
        }
    }
}

fn netease_cache() -> &'static tokio::sync::Mutex<HashMap<String, NeteaseSong>> {
    static CACHE: OnceLock<tokio::sync::Mutex<HashMap<String, NeteaseSong>>> = OnceLock::new();
    CACHE.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

async fn cache_netease_songs(songs: &[NeteaseSong]) {
    if songs.is_empty() {
        return;
    }
    let mut cache = netease_cache().lock().await;
    for song in songs {
        cache.insert(song.id.clone(), song.clone());
    }
}

async fn cached_netease_song(id: &str) -> Option<NeteaseSong> {
    netease_cache().lock().await.get(id).cloned()
}

fn parse_netease_song(value: &Value) -> Option<NeteaseSong> {
    let obj = value.as_object()?;
    let id = value_text(obj.get("id"))?;
    let title = value_text(obj.get("name"))?;
    if id.is_empty() || title.is_empty() {
        return None;
    }
    let artists = obj
        .get("ar")
        .or_else(|| obj.get("artists"))
        .and_then(Value::as_array);
    let artist = artists.and_then(|items| {
        let names: Vec<String> = items
            .iter()
            .filter_map(|item| value_text(item.get("name")))
            .collect();
        if names.is_empty() {
            None
        } else {
            Some(names.join(" / "))
        }
    });
    let album_obj = obj
        .get("al")
        .or_else(|| obj.get("album"))
        .and_then(Value::as_object);
    let album = album_obj.and_then(|album| value_text(album.get("name")));
    let cover = album_obj
        .and_then(|album| value_text(album.get("picUrl")))
        .or_else(|| value_text(obj.get("picUrl")));
    let duration_ms = value_i64(obj.get("dt")).or_else(|| value_i64(obj.get("duration")));
    let duration = duration_ms
        .filter(|value| *value > 0)
        .map(|ms| ((ms + 500) / 1000).max(1));
    Some(NeteaseSong {
        id,
        title,
        artist,
        album,
        duration,
        cover,
    })
}

async fn fetch_netease_songs(ids: &[String]) -> Result<Vec<NeteaseSong>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut songs = Vec::new();
    for chunk in ids.chunks(100) {
        let items: Vec<Value> = chunk
            .iter()
            .map(|id| match id.parse::<u64>() {
                Ok(number) => json!({ "id": number }),
                Err(_) => json!({ "id": id }),
            })
            .collect();
        let c = Value::Array(items).to_string();
        let payload = get_json(
            &format!("{NETEASE_API}/v3/song/detail"),
            &[("c", c)],
            Some(NETEASE_REFERER),
        )
        .await?;
        if let Some(code) = payload.get("code").and_then(Value::as_i64) {
            if code != 200 {
                let message =
                    payload_error_text(&payload).unwrap_or_else(|| "网易云歌曲详情获取失败".into());
                return Err(message);
            }
        }
        let list = payload
            .get("songs")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for item in list {
            if let Some(song) = parse_netease_song(&item) {
                songs.push(song);
            }
        }
    }
    Ok(songs)
}

async fn netease_song(id: &str) -> Result<NeteaseSong, String> {
    if let Some(song) = cached_netease_song(id).await {
        return Ok(song);
    }
    let songs = fetch_netease_songs(&[id.to_string()]).await?;
    let song = songs
        .into_iter()
        .find(|song| song.id == id)
        .ok_or_else(|| "未找到该网易云歌曲，可能已下架或 ID 无效".to_string())?;
    cache_netease_songs(std::slice::from_ref(&song)).await;
    Ok(song)
}

async fn fetch_netease_playlist(id: &str) -> Result<OnlineSearchResult, String> {
    let payload = get_json(
        &format!("{NETEASE_API}/v6/playlist/detail"),
        &[("id", id.to_string()), ("n", "1000".into())],
        Some(NETEASE_REFERER),
    )
    .await?;
    if payload.get("code").and_then(Value::as_i64) != Some(200) {
        let message =
            payload_error_text(&payload).unwrap_or_else(|| "网易云歌单获取失败".into());
        return Err(format!("网易云歌单解析失败：{message}"));
    }
    let Some(playlist) = payload.get("playlist").and_then(Value::as_object) else {
        return Err("网易云歌单不存在或链接无效".into());
    };
    let name = value_text(playlist.get("name")).unwrap_or_else(|| format!("网易云歌单 {id}"));
    let creator = playlist
        .get("creator")
        .and_then(|value| value_text(value.get("nickname")));
    let cover = value_text(playlist.get("coverImgUrl"));
    let mut ids: Vec<String> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    if let Some(track_ids) = playlist.get("trackIds").and_then(Value::as_array) {
        for item in track_ids {
            if let Some(track_id) = value_text(item.get("id")) {
                if seen_ids.insert(track_id.clone()) {
                    ids.push(track_id);
                }
            }
        }
    }
    if let Some(tracks) = playlist.get("tracks").and_then(Value::as_array) {
        for item in tracks {
            if let Some(track_id) = value_text(item.get("id")) {
                if seen_ids.insert(track_id.clone()) {
                    ids.push(track_id);
                }
            }
        }
    }
    if ids.is_empty() {
        return Err("网易云歌单中没有可解析的歌曲".into());
    }
    let details = fetch_netease_songs(&ids).await?;
    if details.is_empty() {
        return Err("网易云歌单歌曲详情获取失败".into());
    }
    cache_netease_songs(&details).await;
    let by_id: HashMap<String, NeteaseSong> = details
        .into_iter()
        .map(|song| (song.id.clone(), song))
        .collect();
    let items: Vec<OnlineSong> = ids
        .iter()
        .filter_map(|track_id| by_id.get(track_id))
        .map(NeteaseSong::to_online_song)
        .collect();
    if items.is_empty() {
        return Err("网易云歌单中没有可解析的歌曲".into());
    }
    Ok(OnlineSearchResult {
        items,
        errors: Vec::new(),
        playlist: Some(OnlinePlaylist {
            id: id.to_string(),
            name,
            creator,
            cover,
            track_count: by_id.len(),
        }),
    })
}

pub async fn search_songs(
    keyword: &str,
    limit: usize,
    focus_title: Option<&str>,
    focus_artist: Option<&str>,
) -> Result<OnlineSearchResult, String> {
    let keyword = keyword.trim();
    if keyword.is_empty() {
        return Err("请输入搜索关键词".into());
    }
    if let Some(link) = parse_netease_link(keyword)? {
        return match link {
            NeteaseLink::Song(id) => {
                let song = netease_song(&id).await?;
                Ok(OnlineSearchResult {
                    items: vec![song.to_online_song()],
                    errors: Vec::new(),
                    playlist: None,
                })
            }
            NeteaseLink::Playlist(id) => fetch_netease_playlist(&id).await,
        };
    }
    let limit = limit.clamp(1, 30);
    let expected_title = focus_title.unwrap_or("").trim();
    let expected_artist = focus_artist.unwrap_or("").trim();
    let mut source_results: Vec<Vec<OnlineSong>> = Vec::new();
    let mut errors: Vec<OnlineSourceError> = Vec::new();
    match hk0_search_page(keyword, 1, 30).await {
        Ok((items, _)) => source_results.push(items),
        Err(err) => errors.push(OnlineSourceError {
            source: "hk0".into(),
            message: err,
        }),
    }
    match migu_search_page(keyword, 30).await {
        Ok((items, _)) => source_results.push(items),
        Err(err) => errors.push(OnlineSourceError {
            source: "migu".into(),
            message: err,
        }),
    }
    if source_results.is_empty() {
        let message = errors
            .first()
            .map(|item| item.message.clone())
            .unwrap_or_else(|| "请稍后重试".into());
        return Err(format!("在线搜索失败：{message}"));
    }
    let filtered: Vec<Vec<OnlineSong>> = source_results
        .into_iter()
        .map(|items| {
            items
                .into_iter()
                .filter(|song| !looks_like_cover_or_variant(&song.title))
                .filter(|song| {
                    matches_keyword_query(
                        &song.title,
                        song.artist.as_deref(),
                        keyword,
                        expected_title,
                        expected_artist,
                    )
                })
                .collect()
        })
        .collect();
    let mut seen = HashSet::new();
    let mut seen_pairs = HashSet::new();
    let mut out = Vec::new();
    let mut cursors = vec![0usize; filtered.len()];
    loop {
        if out.len() >= limit {
            break;
        }
        let mut advanced = false;
        for (index, items) in filtered.iter().enumerate() {
            if out.len() >= limit {
                break;
            }
            while cursors[index] < items.len() {
                let song = &items[cursors[index]];
                cursors[index] += 1;
                if !seen.insert(format!("{}:{}", song.source, song.id)) {
                    continue;
                }
                let pair = format!(
                    "{}|{}",
                    normalize_for_match(&song.title),
                    normalize_for_match(song.artist.as_deref().unwrap_or(""))
                );
                if !seen_pairs.insert(pair) {
                    continue;
                }
                out.push(song.clone());
                advanced = true;
                break;
            }
        }
        if !advanced {
            break;
        }
    }
    Ok(OnlineSearchResult {
        items: out,
        errors,
        playlist: None,
    })
}

struct ExcludeFilter {
    pairs: HashSet<String>,
    titles_without_artist: HashSet<String>,
}

impl ExcludeFilter {
    fn new(entries: &[String]) -> Self {
        let mut pairs = HashSet::new();
        let mut titles_without_artist = HashSet::new();
        for raw in entries {
            let (title, artist) = match raw.split_once('\t') {
                Some((title, artist)) => (title, artist),
                None => (raw.as_str(), ""),
            };
            let normalized_title = normalize_for_match(title);
            if normalized_title.is_empty() {
                continue;
            }
            let normalized_artist = normalize_for_match(artist);
            if normalized_artist.is_empty() {
                titles_without_artist.insert(normalized_title);
            } else {
                pairs.insert(format!("{normalized_title}|{normalized_artist}"));
            }
        }
        Self {
            pairs,
            titles_without_artist,
        }
    }

    fn contains(&self, title: &str, artist: Option<&str>) -> bool {
        let normalized_title = normalize_for_match(title);
        if normalized_title.is_empty() {
            return false;
        }
        if self.titles_without_artist.contains(&normalized_title) {
            return true;
        }
        let normalized_artist = normalize_for_match(artist.unwrap_or(""));
        self.pairs
            .contains(&format!("{normalized_title}|{normalized_artist}"))
    }
}

pub async fn discover_songs(
    exclude: &[String],
    exclude_ids: &[String],
    limit: usize,
) -> Result<OnlineSearchResult, String> {
    let limit = limit.clamp(1, 30);
    let excluded = ExcludeFilter::new(exclude);
    let excluded_ids: HashSet<String> = exclude_ids
        .iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect();
    let mut seen_keys = HashSet::new();
    let mut collected: Vec<OnlineSong> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let max_attempts = 4usize;
    for _ in 0..max_attempts {
        if collected.len() >= limit {
            break;
        }
        let keyword = DISCOVER_KEYWORDS[(random_u64() % DISCOVER_KEYWORDS.len() as u64) as usize];
        let page = 1 + (random_u64() % 20) as usize;
        match hk0_search_page(keyword, page, 30).await {
            Ok((items, _)) => {
                for song in items {
                    if looks_like_cover_or_variant(&song.title) {
                        continue;
                    }
                    if excluded.contains(&song.title, song.artist.as_deref()) {
                        continue;
                    }
                    if excluded_ids.contains(&song.id) {
                        continue;
                    }
                    let key = format!(
                        "{}|{}",
                        normalize_for_match(&song.title),
                        normalize_for_match(song.artist.as_deref().unwrap_or(""))
                    );
                    if !seen_keys.insert(key) {
                        continue;
                    }
                    collected.push(song);
                    if collected.len() >= limit * 2 {
                        break;
                    }
                }
            }
            Err(err) => errors.push(err),
        }
    }
    if collected.is_empty() && !errors.is_empty() {
        return Err(format!("发现歌曲失败：{}", errors.remove(0)));
    }
    shuffle_items(&mut collected);
    collected.truncate(limit);
    Ok(OnlineSearchResult {
        items: collected,
        errors: Vec::new(),
        playlist: None,
    })
}

struct Hk0SongDetail {
    url: String,
    ext: String,
    bitrate: Option<u32>,
    duration: Option<i64>,
    quality: Option<String>,
    album: Option<String>,
    cover: Option<String>,
    lyric: Option<String>,
}

fn is_lossless_ext(ext: &str) -> bool {
    let normalized = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    LOSSLESS_EXTS.contains(&normalized.as_str())
}

fn is_lossless_quality(ext: &str, bitrate: Option<u32>, quality: Option<&str>) -> bool {
    let normalized = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    if is_lossless_ext(&normalized) {
        return true;
    }
    if matches!(
        normalized.as_str(),
        "" | "mp3" | "aac" | "m4a" | "ogg" | "opus" | "wma"
    ) {
        return false;
    }
    let quality = quality.unwrap_or("").to_ascii_lowercase();
    quality.contains("lossless")
        || quality.contains("hires")
        || quality.contains("hi-res")
        || quality.contains("无损")
        || quality == "sq"
        || bitrate.unwrap_or(0) >= 700
}

async fn hk0_song_detail(rid: &str) -> Result<Hk0SongDetail, String> {
    let payload = hk0_get(
        HK0_API,
        &[
            ("type", "song".into()),
            ("rid", rid.to_string()),
            ("br", "1".into()),
            ("lyric", "1".into()),
        ],
    )
    .await?;
    let code = payload.get("code").and_then(Value::as_i64);
    if code != Some(200) {
        let message = payload_error_text(&payload).unwrap_or_else(|| "HK0 解析失败".into());
        return Err(message);
    }
    let detail = payload.get("data").cloned().unwrap_or(Value::Null);
    if detail.get("playable").and_then(Value::as_bool) == Some(false) {
        return Err("该歌曲当前不可播放".into());
    }
    let raw_url = value_text(detail.get("url")).unwrap_or_default();
    if !raw_url.starts_with("http") {
        return Err("未返回有效音频链接".into());
    }
    let url = upgrade_audio_url(&raw_url);
    let mut ext = value_text(detail.get("ext"))
        .unwrap_or_else(|| "flac".into())
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if ext.is_empty() || ext.len() > 8 || !ext.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        ext = "flac".into();
    }
    if ENCRYPTED_EXTS.contains(&ext.as_str()) {
        return Err(format!(
            "HK0 返回了加密音频格式（{}），请换一首试试",
            ext.to_ascii_uppercase()
        ));
    }
    let bitrate = value_i64(detail.get("bit_rate"))
        .filter(|value| *value > 0)
        .map(|value| value as u32);
    Ok(Hk0SongDetail {
        url,
        ext,
        bitrate,
        duration: duration_seconds(detail.get("duration")),
        quality: value_text(detail.get("quality")),
        album: value_text(detail.get("album")),
        cover: value_text(detail.get("cover")),
        lyric: value_text(detail.get("lyric")),
    })
}

fn upgrade_audio_url(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(rest) = trimmed.strip_prefix("http://") {
        return format!("https://{rest}");
    }
    trimmed.to_string()
}

fn hk0_quality_label(ext: &str, bitrate: Option<u32>) -> String {
    match ext {
        "flac" => "FLAC 无损".to_string(),
        "wav" => "WAV 无损".to_string(),
        "aiff" | "aif" => "AIFF 无损".to_string(),
        "alac" => "ALAC 无损".to_string(),
        "ape" => "APE 无损".to_string(),
        "wv" => "WavPack 无损".to_string(),
        "mp3" => match bitrate {
            Some(value) if value > 0 => format!("MP3 · {value}kbps"),
            _ => "MP3".to_string(),
        },
        "m4a" | "aac" => match bitrate {
            Some(value) if value > 0 => {
                format!("{} · {value}kbps", ext.to_ascii_uppercase())
            }
            _ => ext.to_ascii_uppercase(),
        },
        "" => "未知格式".to_string(),
        other => other.to_ascii_uppercase(),
    }
}

async fn migu_song_detail(id: &str) -> Result<Hk0SongDetail, String> {
    let payload = hk0_get(
        HK0_MIGU_API,
        &[
            ("type", "song".into()),
            ("contentId", id.to_string()),
            ("br", "1".into()),
            ("lyric", "1".into()),
        ],
    )
    .await?;
    let code = payload.get("code").and_then(Value::as_i64);
    if code != Some(200) {
        let message = payload_error_text(&payload).unwrap_or_else(|| "咪咕解析失败".into());
        return Err(message);
    }
    let detail = payload.get("data").cloned().unwrap_or(Value::Null);
    if detail.get("playable").and_then(Value::as_bool) == Some(false) {
        let reason = value_text(detail.get("reason"));
        return Err(reason.unwrap_or_else(|| "该歌曲当前不可播放".into()));
    }
    let raw_url = value_text(detail.get("url")).unwrap_or_default();
    if !raw_url.starts_with("http") {
        return Err("未返回有效音频链接".into());
    }
    let url = upgrade_audio_url(&raw_url);
    let mut ext = value_text(detail.get("ext"))
        .or_else(|| value_text(detail.get("format")))
        .unwrap_or_else(|| "flac".into())
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if ext.is_empty() || ext.len() > 8 || !ext.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        ext = "flac".into();
    }
    if ENCRYPTED_EXTS.contains(&ext.as_str()) {
        return Err(format!(
            "咪咕返回了加密音频格式（{}），请换一首试试",
            ext.to_ascii_uppercase()
        ));
    }
    let bitrate = value_i64(detail.get("bit_rate"))
        .filter(|value| *value > 0)
        .map(|value| value as u32);
    Ok(Hk0SongDetail {
        url,
        ext,
        bitrate,
        duration: duration_seconds(detail.get("duration")),
        quality: value_text(detail.get("quality")),
        album: value_text(detail.get("album")),
        cover: value_text(detail.get("cover")),
        lyric: value_text(detail.get("lyric")),
    })
}

async fn netease_direct_audio(id: &str) -> Result<Option<ResolvedAudio>, String> {
    let payload = get_json(
        &format!("{NETEASE_API}/song/enhance/player/url"),
        &[
            ("id", id.to_string()),
            ("ids", format!("[{id}]")),
            ("br", "999000".into()),
        ],
        Some(NETEASE_REFERER),
    )
    .await?;
    if payload.get("code").and_then(Value::as_i64) != Some(200) {
        return Ok(None);
    }
    let Some(item) = payload
        .get("data")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
    else {
        return Ok(None);
    };
    if item
        .get("freeTrialInfo")
        .is_some_and(|value| !value.is_null())
    {
        return Ok(None);
    }
    let raw_url = value_text(item.get("url")).unwrap_or_default();
    if !raw_url.starts_with("http") {
        return Ok(None);
    }
    let ext = value_text(item.get("type"))
        .unwrap_or_default()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if !is_lossless_ext(&ext) {
        return Ok(None);
    }
    let bitrate = value_i64(item.get("br"))
        .filter(|value| *value > 0)
        .map(|value| (value / 1000) as u32);
    let size = value_i64(item.get("size"))
        .filter(|value| *value > 0)
        .map(|value| value as u64);
    let quality = Some(hk0_quality_label(&ext, bitrate));
    Ok(Some(ResolvedAudio {
        source: "netease".into(),
        url: upgrade_audio_url(&raw_url),
        format: ext,
        bitrate,
        size,
        quality,
    }))
}

async fn resolve_netease_audio(id: &str) -> Result<ResolvedAudio, String> {
    let meta = netease_song(id).await?;
    let keyword = match meta.artist.as_deref().filter(|value| !value.trim().is_empty()) {
        Some(artist) => format!("{} {}", meta.title, artist),
        None => meta.title.clone(),
    };
    let mut candidates: Vec<OnlineSong> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    match hk0_search_page(&keyword, 1, 30).await {
        Ok((items, _)) => candidates.extend(items),
        Err(err) => errors.push(err),
    }
    match migu_search_page(&keyword, 30).await {
        Ok((items, _)) => candidates.extend(items),
        Err(err) => errors.push(err),
    }
    let query_is_variant = looks_like_cover_or_variant(&meta.title);
    let mut ranked: Vec<(f64, OnlineSong)> = Vec::new();
    for song in candidates {
        if !query_is_variant && looks_like_cover_or_variant(&song.title) {
            continue;
        }
        if let (Some(expected), Some(candidate)) = (meta.duration, song.duration) {
            if expected > 0 && candidate > 0 && (expected - candidate).abs() > 20 {
                continue;
            }
        }
        let score = score_candidate(
            &meta.title,
            meta.artist.as_deref(),
            meta.duration,
            &song.title,
            song.artist.as_deref(),
            song.duration,
            true,
            true,
        );
        if score < 120.0 {
            continue;
        }
        ranked.push((score, song));
    }
    if ranked.is_empty() && !errors.is_empty() {
        return Err(format!(
            "网易云无损解析失败：{}",
            errors.remove(0)
        ));
    }
    ranked.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut detail_errors: Vec<String> = Vec::new();
    for (_, candidate) in ranked.into_iter().take(5) {
        let detail = if candidate.source == "migu" {
            migu_song_detail(&candidate.id).await
        } else {
            hk0_song_detail(&candidate.id).await
        };
        let detail = match detail {
            Ok(detail) => detail,
            Err(err) => {
                if detail_errors.len() < 2 {
                    detail_errors.push(err);
                }
                continue;
            }
        };
        let format = detail.ext.trim_start_matches('.').to_ascii_lowercase();
        if !is_lossless_quality(&format, detail.bitrate, detail.quality.as_deref()) {
            continue;
        }
        if let (Some(expected), Some(actual)) = (meta.duration, detail.duration) {
            if expected > 0 && actual > 0 && (expected - actual).abs() > 15 {
                continue;
            }
        }
        return Ok(ResolvedAudio {
            source: candidate.source,
            url: detail.url,
            format: format.clone(),
            bitrate: detail.bitrate,
            size: None,
            quality: Some(hk0_quality_label(&format, detail.bitrate)),
        });
    }
    if let Ok(Some(direct)) = netease_direct_audio(id).await {
        return Ok(direct);
    }
    let hint = detail_errors
        .first()
        .map(|err| format!("（{err}）"))
        .unwrap_or_default();
    Err(format!(
        "未找到《{}》的无损完整版音源{hint}，已避免下载有损或试听版本",
        meta.title
    ))
}

pub async fn resolve_audio(
    source: &str,
    id: &str,
    _quality: &str,
    ext: Option<&str>,
) -> Result<ResolvedAudio, String> {
    let source = source.trim().to_ascii_lowercase();
    let id = id.trim();
    if id.is_empty() {
        return Err("在线歌曲 ID 无效".into());
    }
    if source == "netease" {
        return resolve_netease_audio(id).await;
    }
    if !source.is_empty() && source != "hk0" && source != "migu" {
        return Err(format!("不支持的在线音源：{source}"));
    }
    let detail = if source == "migu" {
        migu_song_detail(id).await?
    } else {
        hk0_song_detail(id).await?
    };
    let format = if detail.ext.is_empty() {
        ext.unwrap_or("flac")
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase()
    } else {
        detail.ext.clone()
    };
    let _ = (&detail.album, &detail.cover, &detail.lyric);
    Ok(ResolvedAudio {
        source: if source.is_empty() { "hk0".into() } else { source },
        url: detail.url,
        format: format.clone(),
        bitrate: detail.bitrate,
        size: None,
        quality: Some(hk0_quality_label(&format, detail.bitrate)),
    })
}

fn download_candidates(source: &str, raw_url: &str) -> Vec<String> {
    let raw_url = raw_url.trim();
    let mut candidates: Vec<String> = Vec::new();
    let mut add = |url: String| {
        if !url.is_empty() && !candidates.contains(&url) {
            candidates.push(url);
        }
    };
    if let Ok(parsed) = url::Url::parse(raw_url) {
        if parsed.scheme() == "http" {
            let mut upgraded = parsed.clone();
            if upgraded.set_scheme("https").is_ok() {
                add(upgraded.to_string());
            }
        }
    }
    add(raw_url.to_string());
    if source == "hk0" {
        if let Ok(parsed) = url::Url::parse(raw_url) {
            if parsed
                .host_str()
                .is_some_and(|host| host.to_ascii_lowercase().ends_with("kuwo.cn"))
            {
                for host in ["kw-er.kuwo.cn", "kw-lw.kuwo.cn"] {
                    let mut candidate = parsed.clone();
                    if candidate.set_host(Some(host)).is_ok() {
                        candidate.set_scheme("https").ok();
                        add(candidate.to_string());
                    }
                }
            }
        }
    }
    candidates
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
    let source = source.trim().to_ascii_lowercase();
    if !source.is_empty() && source != "hk0" && source != "migu" && source != "netease" {
        return Err(format!("不支持的在线音源：{source}"));
    }
    let candidates = download_candidates(&source, url);
    if candidates.is_empty() {
        return Err("下载音频失败：缺少有效音频链接".into());
    }
    let referer = if source == "migu" {
        MIGU_REFERER
    } else if source == "netease" {
        NETEASE_REFERER
    } else {
        HK0_REFERER
    };
    let mut last_error: Option<String> = None;
    for candidate in candidates {
        let request = download_client()
            .get(&candidate)
            .header("Accept", "*/*")
            .header("Referer", referer);
        let mut resp = match request.send().await {
            Ok(resp) => resp,
            Err(_) => {
                last_error = Some("网络错误".into());
                continue;
            }
        };
        let status = resp.status().as_u16();
        if status >= 400 {
            last_error = Some(format!("HTTP {status}"));
            continue;
        }
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if content_type.contains("text/html") || content_type.contains("application/json") {
            last_error = Some("链接未返回音频文件".into());
            continue;
        }
        let total = resp.content_length().filter(|value| *value > 0);
        let mut file = match fs::File::create(target) {
            Ok(file) => file,
            Err(err) => return Err(format!("创建音频临时文件失败：{err}")),
        };
        let mut received: u64 = 0;
        let mut failed = false;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    if let Err(err) = file.write_all(&chunk) {
                        last_error = Some(format!("写入音频临时文件失败：{err}"));
                        failed = true;
                        break;
                    }
                    received += chunk.len() as u64;
                    if !on_progress(received, total) {
                        let _ = file.flush();
                        drop(file);
                        let _ = fs::remove_file(target);
                        return Err("已取消下载".into());
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    last_error = Some("网络中断".into());
                    failed = true;
                    break;
                }
            }
        }
        let _ = file.flush();
        drop(file);
        if failed {
            let _ = fs::remove_file(target);
            continue;
        }
        if received == 0 {
            let _ = fs::remove_file(target);
            last_error = Some("音频文件为空".into());
            continue;
        }
        return Ok(received);
    }
    Err(format!(
        "下载音频失败：{}",
        last_error.unwrap_or_else(|| "音频链接不可用".into())
    ))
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
    fn hk0_search_payload_is_parsed_and_paid_skipped() {
        let payload = serde_json::json!({
            "code": 200,
            "data": {
                "total": 3571,
                "list": [
                    {
                        "id": "228908",
                        "name": "晴天",
                        "artist": "周杰伦",
                        "album": "叶惠美",
                        "duration": 269,
                        "pay": false,
                        "cover": ""
                    },
                    {
                        "id": "1",
                        "name": "付费歌曲",
                        "artist": "某歌手",
                        "duration": 200,
                        "pay": true
                    }
                ]
            }
        });
        let (items, total) = parse_hk0_search_payload(&payload).unwrap();
        assert_eq!(total, 3571);
        assert_eq!(items.len(), 1);
        let song = &items[0];
        assert_eq!(song.source, "hk0");
        assert_eq!(song.id, "228908");
        assert_eq!(song.title, "晴天");
        assert_eq!(song.artist.as_deref(), Some("周杰伦"));
        assert_eq!(song.album.as_deref(), Some("叶惠美"));
        assert_eq!(song.duration, Some(269));
    }

    #[test]
    fn cover_and_variant_titles_are_filtered() {
        assert!(looks_like_cover_or_variant("晴天 (Live)"));
        assert!(looks_like_cover_or_variant("晴天 伴奏"));
        assert!(looks_like_cover_or_variant("晴天 DJ版"));
        assert!(looks_like_cover_or_variant("晴天 + 七里香"));
        assert!(!looks_like_cover_or_variant("晴天"));
        assert!(!looks_like_cover_or_variant("夜曲"));
        assert!(!looks_like_cover_or_variant("Alive"));
    }

    #[test]
    fn keyword_query_matches_title_and_artist_tokens() {
        assert!(matches_keyword_query(
            "晴天",
            Some("周杰伦"),
            "晴天 周杰伦",
            "",
            ""
        ));
        assert!(!matches_keyword_query(
            "晴天",
            Some("汪苏泷"),
            "晴天 周杰伦",
            "",
            ""
        ));
        assert!(!matches_keyword_query(
            "像晴天像雨天",
            Some("汪苏泷"),
            "晴天 周杰伦",
            "",
            ""
        ));
        assert!(matches_keyword_query(
            "晴天",
            Some("周杰伦"),
            "晴天 周杰伦",
            "晴天",
            "周杰伦"
        ));
        assert!(matches_keyword_query(
            "安和桥",
            Some("宋冬野"),
            "安河桥",
            "",
            ""
        ));
        assert!(matches_keyword_query(
            "安和桥",
            Some("宋冬野"),
            "安河桥 宋冬野",
            "安河桥",
            "宋冬野"
        ));
        assert!(!matches_keyword_query("晴天", Some("周杰伦"), "雨天", "", ""));
        assert!(!matches_keyword_query(
            "安和桥",
            Some("宋冬野"),
            "安河桥",
            "李",
            ""
        ));
    }

    #[test]
    fn exclude_filter_matches_owned_tracks() {
        let filter = ExcludeFilter::new(&[
            "晴天\t周杰伦".to_string(),
            "七里香\t".to_string(),
            "Feat Song\tA / B".to_string(),
        ]);
        assert!(filter.contains("晴天", Some("周杰伦")));
        assert!(!filter.contains("晴天", Some("汪苏泷")));
        assert!(filter.contains("七里香", Some("周杰伦")));
        assert!(filter.contains("Feat Song", Some("A&B")));
        assert!(!filter.contains("夜曲", Some("周杰伦")));
    }

    #[test]
    fn hk0_detail_format_and_url_helpers_work() {
        assert_eq!(hk0_quality_label("flac", Some(2000)), "FLAC 无损");
        assert_eq!(hk0_quality_label("mp3", Some(320)), "MP3 · 320kbps");
        assert_eq!(
            upgrade_audio_url("http://kw-er.kuwo.cn/a.flac"),
            "https://kw-er.kuwo.cn/a.flac"
        );
        let candidates = download_candidates("hk0", "http://kw-er.kuwo.cn/a.flac?x=1");
        assert!(candidates[0].starts_with("https://kw-er.kuwo.cn/a.flac"));
        assert!(candidates
            .iter()
            .any(|url| url.contains("kw-lw.kuwo.cn/a.flac")));
        assert!(ENCRYPTED_EXTS.contains(&"mgg"));
    }

    #[test]
    fn migu_search_keeps_only_lossless_items_and_parses_fields() {
        let payload = serde_json::json!({
            "code": 200,
            "data": {
                "total": 20,
                "list": [
                    {
                        "id": "600930000008132099",
                        "name": "安河桥",
                        "artist": "羞涩的短笛",
                        "album": "单曲发行",
                        "duration": 246,
                        "cover": "https://example.com/a.jpg",
                        "lossless_available": true,
                        "formats": ["PQ", "HQ", "SQ"]
                    },
                    {
                        "id": "600930000001610876",
                        "name": "安河桥（Cover 宋冬野）",
                        "artist": "季骁萌",
                        "duration": 229,
                        "lossless_available": false,
                        "formats": ["PQ", "HQ"]
                    }
                ]
            }
        });
        let (items, total) = parse_migu_search_payload(&payload).unwrap();
        assert_eq!(total, 20);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].source, "migu");
        assert_eq!(items[0].id, "600930000008132099");
        assert_eq!(items[0].quality.as_deref(), Some("FLAC 无损"));
        assert_eq!(items[0].duration, Some(246));
    }

    #[test]
    fn payload_error_text_reads_common_fields() {
        let payload = serde_json::json!({"code": 500, "msg": "请求失败"});
        assert_eq!(payload_error_text(&payload).as_deref(), Some("请求失败"));
        let json = serde_json::json!({"code": 0, "data": {}});
        assert_eq!(payload_error_text(&json), None);
    }

    #[test]
    fn netease_share_links_are_recognized() {
        let song = "分享Emiliana Torrini的单曲《Sounds of silence》: https://y.music.163.com/m/song?id=1369107422&ts-wakeup=t1&uct2=A%2Fjn3QXbHD3F1BzrAww%2FPg%3D%3D&sc=wm&tn=&dlt=0846 (来自@网易云音乐)";
        assert_eq!(
            parse_netease_link(song).unwrap(),
            Some(NeteaseLink::Song("1369107422".into()))
        );
        let playlist = "分享歌单: 经典老歌丨500首精选老歌金曲 青春回忆杀 恒星master https://music.163.com/m/playlist?id=17742378880&creatorId=3903565928，下载源不限定";
        assert_eq!(
            parse_netease_link(playlist).unwrap(),
            Some(NeteaseLink::Playlist("17742378880".into()))
        );
        let hash = "https://music.163.com/#/playlist?id=12345";
        assert_eq!(
            parse_netease_link(hash).unwrap(),
            Some(NeteaseLink::Playlist("12345".into()))
        );
        let path = "https://music.163.com/song/6789";
        assert_eq!(
            parse_netease_link(path).unwrap(),
            Some(NeteaseLink::Song("6789".into()))
        );
        assert_eq!(parse_netease_link("晴天 周杰伦").unwrap(), None);
        assert!(parse_netease_link("https://music.163.com/playlist").is_err());
    }

    #[test]
    fn netease_song_payload_is_parsed() {
        let payload = serde_json::json!({
            "id": 1369107422,
            "name": "Sounds of silence",
            "ar": [{"name": "Emiliana Torrini"}],
            "al": {
                "name": "Stone Free",
                "picUrl": "https://p2.music.126.net/cover.jpg"
            },
            "dt": 211719,
            "fee": 8
        });
        let song = parse_netease_song(&payload).expect("song");
        assert_eq!(song.id, "1369107422");
        assert_eq!(song.title, "Sounds of silence");
        assert_eq!(song.artist.as_deref(), Some("Emiliana Torrini"));
        assert_eq!(song.album.as_deref(), Some("Stone Free"));
        assert_eq!(song.duration, Some(212));
        assert_eq!(
            song.cover.as_deref(),
            Some("https://p2.music.126.net/cover.jpg")
        );
        let online = song.to_online_song();
        assert_eq!(online.source, "netease");
        assert_eq!(online.ext.as_deref(), Some("flac"));
    }

    #[test]
    fn lossless_quality_filter_rejects_lossy_sources() {
        assert!(is_lossless_quality("flac", Some(2000), Some("lossless")));
        assert!(is_lossless_quality(".wav", Some(1411), None));
        assert!(is_lossless_quality("flac", Some(900), Some("lossless")));
        assert!(!is_lossless_quality("mp3", Some(320), Some("lossless")));
        assert!(!is_lossless_quality("m4a", Some(256), Some("hq")));
        assert!(!is_lossless_quality("", None, None));
        assert!(!is_lossless_ext("mp3"));
        assert!(is_lossless_ext("ape"));
    }
}
