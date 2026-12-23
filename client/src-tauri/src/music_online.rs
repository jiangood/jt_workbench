use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

const LRCLIB_API: &str = "https://lrclib.net/api";
const NETEASE_API: &str = "https://music.163.com/api";
const USER_AGENT: &str = "jt-workbench-client (https://github.com/jiangood/jt_workbench)";
const SEARCH_TIMEOUT_SECS: u64 = 10;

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
        return Err(format!("在线搜索失败（HTTP {status}）"));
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
        "https://msearch.kugou.com/api/v3/search/song",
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

/// 聚合多个音乐网站的曲目信息，优先返回匹配度高且带专辑信息的来源。
pub async fn find_best_metadata(
    title: &str,
    artist: Option<&str>,
    duration: Option<i64>,
) -> Result<Option<OnlineTrack>, String> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Ok(None);
    }
    let clean_artist = artist.map(str::trim).filter(|s| !s.is_empty());
    let mut best: Option<(f64, OnlineTrack)> = None;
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
                    return Ok(Some(track));
                }
                if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
                    best = Some((score, track));
                }
            }
            Ok(None) => {}
            Err(err) => errors.push(err),
        }
    }
    if let Some((_, track)) = best {
        return Ok(Some(track));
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
}
