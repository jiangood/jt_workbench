use flate2::read::DeflateDecoder;
use serde::Deserialize;
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::fs;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
#[cfg(target_os = "android")]
use tauri::Manager;
use tauri::{AppHandle, Emitter};

const TARGET_OS: &str = if cfg!(target_os = "android") {
    "android"
} else if cfg!(target_os = "windows") {
    "windows"
} else if cfg!(target_os = "macos") {
    "macos"
} else {
    "unknown"
};
const API_URL: &str = "https://api.github.com/repos/jiangood/jt_workbench/releases/latest";
const MIRROR_PREFIX: &str = "https://gh-proxy.com/";
#[allow(dead_code)]
const ANDROID_UPDATE_FILE: &str = "jt-workbench-update.apk";
#[allow(dead_code)]
const ANDROID_UPDATE_META_FILE: &str = "jt-workbench-update.meta";
static ANDROID_DOWNLOAD_CANCEL: AtomicBool = AtomicBool::new(false);
const ANDROID_CANCEL_MESSAGE: &str = "已取消下载";

fn android_download_cancelled() -> bool {
    ANDROID_DOWNLOAD_CANCEL.load(AtomicOrdering::SeqCst)
}

fn update_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::http::client_builder("jt-workbench-client-updater")
            .connect_timeout(Duration::from_secs(20))
            .build()
            .expect("build update client")
    })
}

#[derive(Debug, Clone, Deserialize)]
struct ReleaseAsset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
struct Release {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    published_at: String,
    #[serde(default)]
    assets: Vec<ReleaseAsset>,
    #[serde(default)]
    message: Option<String>,
}

fn parse_version(raw: &str) -> Vec<u64> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = Vec::new();
    for piece in trimmed.split('.') {
        let digits: String = piece.chars().take_while(|c| c.is_ascii_digit()).collect();
        parts.push(digits.parse::<u64>().unwrap_or(0));
        if parts.len() == 3 {
            break;
        }
    }
    while parts.len() < 3 {
        parts.push(0);
    }
    parts
}

fn compare_versions(a: &str, b: &str) -> Ordering {
    parse_version(a).cmp(&parse_version(b))
}

fn version_to_code(raw: &str) -> Option<u32> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = trimmed.split('-').next()?.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    let patch: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(major * 1_000_000 + minor * 1_000 + patch)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ApkVersion {
    name: String,
    code: u32,
}

fn le_u16(data: &[u8], offset: usize) -> Option<u16> {
    let bytes = data.get(offset..offset + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn le_u32(data: &[u8], offset: usize) -> Option<u32> {
    let bytes = data.get(offset..offset + 4)?;
    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn read_varint8(data: &[u8], pos: &mut usize) -> Option<usize> {
    let first = *data.get(*pos)? as usize;
    *pos += 1;
    if first & 0x80 != 0 {
        let second = *data.get(*pos)? as usize;
        *pos += 1;
        Some(((first & 0x7f) << 8) | second)
    } else {
        Some(first)
    }
}

fn parse_string_pool(xml: &[u8], start: usize) -> Result<Vec<String>, String> {
    let header_size = le_u16(xml, start + 2).ok_or("XML 头不完整")? as usize;
    let count = le_u32(xml, start + 8).ok_or("字符串池不完整")? as usize;
    let flags = le_u32(xml, start + 16).ok_or("字符串池标记缺失")?;
    let strings_start = le_u32(xml, start + 20).ok_or("字符串池偏移缺失")? as usize;
    let utf8 = flags & 0x100 != 0;
    let offset_table = start + header_size;
    let data_start = start + strings_start;
    let mut strings = Vec::with_capacity(count);
    for index in 0..count {
        let relative = le_u32(xml, offset_table + index * 4).ok_or("字符串偏移越界")? as usize;
        let mut pos = data_start + relative;
        if pos >= xml.len() {
            return Err("字符串数据越界".into());
        }
        if utf8 {
            let _utf16_len = read_varint8(xml, &mut pos).ok_or("UTF-8 字符串长度无效")?;
            let byte_len = read_varint8(xml, &mut pos).ok_or("UTF-8 字符串长度无效")?;
            let bytes = xml
                .get(pos..pos + byte_len)
                .ok_or("UTF-8 字符串越界")?;
            strings.push(String::from_utf8_lossy(bytes).into_owned());
        } else {
            let mut len = le_u16(xml, pos).ok_or("UTF-16 字符串长度无效")? as usize;
            pos += 2;
            if len & 0x8000 != 0 {
                let low = le_u16(xml, pos).ok_or("UTF-16 字符串长度无效")? as usize;
                pos += 2;
                len = ((len & 0x7fff) << 16) | low;
            }
            let bytes = xml
                .get(pos..pos + len * 2)
                .ok_or("UTF-16 字符串越界")?;
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            strings.push(String::from_utf16_lossy(&units));
        }
    }
    Ok(strings)
}

fn parse_manifest_version(xml: &[u8]) -> Result<ApkVersion, String> {
    if xml.len() < 8 || le_u16(xml, 0) != Some(0x0003) {
        return Err("AndroidManifest.xml 格式无效".into());
    }
    let mut strings: Vec<String> = Vec::new();
    let mut pos = le_u16(xml, 2).unwrap_or(8) as usize;
    while pos + 8 <= xml.len() {
        let chunk_type = le_u16(xml, pos).ok_or("清单块头无效")?;
        let chunk_size = le_u32(xml, pos + 4).ok_or("清单块大小无效")? as usize;
        if chunk_size < 8 || pos + chunk_size > xml.len() {
            break;
        }
        match chunk_type {
            0x0001 => {
                strings = parse_string_pool(xml, pos)?;
            }
            0x0102 => {
                let name_index = le_u32(xml, pos + 20).ok_or("元素名缺失")? as usize;
                if strings.get(name_index).map(String::as_str) == Some("manifest") {
                    let attr_start = le_u16(xml, pos + 24).ok_or("属性区缺失")? as usize;
                    let attr_size = le_u16(xml, pos + 26).ok_or("属性大小缺失")? as usize;
                    let attr_count = le_u16(xml, pos + 28).ok_or("属性数量缺失")? as usize;
                    if attr_size < 20 {
                        return Err("清单属性大小无效".into());
                    }
                    let base = pos + 16 + attr_start;
                    let mut version_name = None;
                    let mut version_code = None;
                    for index in 0..attr_count {
                        let attr = base + index * attr_size;
                        if attr + 20 > xml.len() {
                            break;
                        }
                        let attr_name_index = le_u32(xml, attr + 4).unwrap_or(0) as usize;
                        let raw_value = le_u32(xml, attr + 8).unwrap_or(u32::MAX);
                        let value_type = xml[attr + 15];
                        let value_data = le_u32(xml, attr + 16).unwrap_or(0);
                        match strings.get(attr_name_index).map(String::as_str) {
                            Some("versionName") => {
                                version_name = if value_type == 0x03 {
                                    strings.get(value_data as usize).cloned()
                                } else if raw_value != u32::MAX {
                                    strings.get(raw_value as usize).cloned()
                                } else {
                                    None
                                };
                            }
                            Some("versionCode") => {
                                if value_type == 0x10 || value_type == 0x11 {
                                    version_code = Some(value_data);
                                }
                            }
                            _ => {}
                        }
                    }
                    let name = version_name.ok_or("APK 缺少 versionName")?;
                    let code = version_code.ok_or("APK 缺少 versionCode")?;
                    return Ok(ApkVersion { name, code });
                }
            }
            _ => {}
        }
        pos += chunk_size;
    }
    Err("APK 清单中未找到 manifest 节点".into())
}

#[allow(dead_code)]
fn read_apk_manifest_bytes(path: &Path) -> Result<Vec<u8>, String> {
    const EOCD_SIG: u32 = 0x0605_4b50;
    const CENTRAL_SIG: u32 = 0x0201_4b50;
    const LOCAL_SIG: u32 = 0x0403_4b50;
    let mut file = File::open(path).map_err(|e| format!("打开 APK 失败：{e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("读取 APK 信息失败：{e}"))?
        .len();
    if file_len < 22 {
        return Err("APK 文件不完整".into());
    }
    let tail_len = file_len.min(65_557) as usize;
    file.seek(SeekFrom::Start(file_len - tail_len as u64))
        .map_err(|e| format!("读取 APK 失败：{e}"))?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)
        .map_err(|e| format!("读取 APK 失败：{e}"))?;
    let mut eocd = None;
    let mut index = tail.len().saturating_sub(22);
    loop {
        if le_u32(&tail, index) == Some(EOCD_SIG) {
            eocd = Some(index);
            break;
        }
        if index == 0 {
            break;
        }
        index -= 1;
    }
    let eocd = eocd.ok_or("APK 目录无效")?;
    let cd_size = le_u32(&tail, eocd + 12).ok_or("APK 目录大小无效")? as usize;
    let cd_offset = le_u32(&tail, eocd + 16).ok_or("APK 目录偏移无效")? as u64;
    if cd_size == 0 || cd_offset + cd_size as u64 > file_len {
        return Err("APK 目录越界".into());
    }
    file.seek(SeekFrom::Start(cd_offset))
        .map_err(|e| format!("读取 APK 目录失败：{e}"))?;
    let mut cd = vec![0u8; cd_size];
    file.read_exact(&mut cd)
        .map_err(|e| format!("读取 APK 目录失败：{e}"))?;
    let mut manifest = None;
    let mut pos = 0usize;
    while pos + 46 <= cd.len() && le_u32(&cd, pos) == Some(CENTRAL_SIG) {
        let method = le_u16(&cd, pos + 10).unwrap_or(0);
        let compressed_size = le_u32(&cd, pos + 20).unwrap_or(0) as usize;
        let name_len = le_u16(&cd, pos + 28).unwrap_or(0) as usize;
        let extra_len = le_u16(&cd, pos + 30).unwrap_or(0) as usize;
        let comment_len = le_u16(&cd, pos + 32).unwrap_or(0) as usize;
        let local_offset = le_u32(&cd, pos + 42).unwrap_or(0) as u64;
        let name = cd
            .get(pos + 46..pos + 46 + name_len)
            .ok_or("APK 条目名越界")?;
        if name == b"AndroidManifest.xml" {
            manifest = Some((method, compressed_size, local_offset));
            break;
        }
        pos += 46 + name_len + extra_len + comment_len;
    }
    let (method, compressed_size, local_offset) =
        manifest.ok_or("APK 缺少 AndroidManifest.xml")?;
    file.seek(SeekFrom::Start(local_offset))
        .map_err(|e| format!("读取 APK 清单失败：{e}"))?;
    let mut local = [0u8; 30];
    file.read_exact(&mut local)
        .map_err(|e| format!("读取 APK 清单失败：{e}"))?;
    if le_u32(&local, 0) != Some(LOCAL_SIG) {
        return Err("APK 清单头无效".into());
    }
    let name_len = le_u16(&local, 26).unwrap_or(0) as u64;
    let extra_len = le_u16(&local, 28).unwrap_or(0) as u64;
    file.seek(SeekFrom::Start(local_offset + 30 + name_len + extra_len))
        .map_err(|e| format!("读取 APK 清单失败：{e}"))?;
    let mut compressed = vec![0u8; compressed_size];
    file.read_exact(&mut compressed)
        .map_err(|e| format!("读取 APK 清单失败：{e}"))?;
    match method {
        0 => Ok(compressed),
        8 => {
            let mut xml = Vec::new();
            DeflateDecoder::new(&compressed[..])
                .read_to_end(&mut xml)
                .map_err(|e| format!("解压 APK 清单失败：{e}"))?;
            Ok(xml)
        }
        other => Err(format!("不支持的 APK 压缩方式：{other}")),
    }
}

#[allow(dead_code)]
fn read_apk_version(path: &Path) -> Result<ApkVersion, String> {
    let xml = read_apk_manifest_bytes(path)?;
    parse_manifest_version(&xml)
}

#[allow(dead_code)]
fn validate_apk_for_update(
    path: &Path,
    requested_version: &str,
    current_version: &str,
) -> Result<ApkVersion, String> {
    let apk = read_apk_version(path)?;
    if compare_versions(&apk.name, current_version) != Ordering::Greater {
        return Err(format!(
            "更新包版本不高于当前已安装版本（当前 v{current_version}，安装包 v{}）",
            apk.name
        ));
    }
    let current_code = version_to_code(current_version);
    if current_code.is_some_and(|code| apk.code <= code) {
        return Err(format!(
            "更新包 versionCode 不高于当前版本（当前 {current_version}，安装包 {} / {}）",
            apk.name, apk.code
        ));
    }
    if !requested_version.is_empty()
        && compare_versions(&apk.name, requested_version) != Ordering::Equal
    {
        return Err(format!(
            "更新包版本不匹配（期望 v{requested_version}，实际 v{}）",
            apk.name
        ));
    }
    Ok(apk)
}

fn pick_android_asset(assets: &[ReleaseAsset]) -> Option<ReleaseAsset> {
    assets
        .iter()
        .filter(|a| {
            !a.name.is_empty()
                && !a.name.ends_with(".sha256")
                && !a.browser_download_url.is_empty()
                && a.name.ends_with(".apk")
        })
        .max_by_key(|a| {
            let arm64 = a.name.contains("arm64");
            let arm = a.name.contains("arm");
            (arm64, arm, a.name.clone())
        })
        .cloned()
}

async fn fetch_release() -> Result<Release, String> {
    let urls = [API_URL.to_string(), format!("{MIRROR_PREFIX}{API_URL}")];
    let mut last_err = String::new();
    for (index, url) in urls.iter().enumerate() {
        let result = update_client()
            .get(url)
            .header("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(if index == 0 { 15 } else { 25 }))
            .send()
            .await;
        match result {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if !status.is_success() {
                    last_err = format!("检查更新失败：HTTP {}", status.as_u16());
                    continue;
                }
                match serde_json::from_str::<Release>(&text) {
                    Ok(release) if !release.tag_name.trim().is_empty() => return Ok(release),
                    Ok(release) => {
                        last_err = release
                            .message
                            .unwrap_or_else(|| "检查更新失败：未找到发布版本".into());
                    }
                    Err(err) => last_err = format!("检查更新失败：返回数据格式错误（{err}）"),
                }
            }
            Err(err) => last_err = format!("检查更新失败：网络错误（{err}）"),
        }
    }
    Err(last_err)
}

#[allow(dead_code)]
fn remove_update_cache_files(cache_dir: &Path) -> u64 {
    let target = cache_dir.join(ANDROID_UPDATE_FILE);
    let temp = cache_dir.join(format!("{ANDROID_UPDATE_FILE}.part"));
    let meta_path = cache_dir.join(ANDROID_UPDATE_META_FILE);
    let mut freed: u64 = 0;
    for path in [target, temp, meta_path] {
        if let Ok(info) = fs::metadata(&path) {
            if info.is_file() {
                freed += info.len();
            }
        }
        let _ = fs::remove_file(&path);
    }
    freed
}

/// 清理残留的旧更新包与过期安装通知，避免重复安装当前版本或已过期的更新包。
#[cfg(target_os = "android")]
async fn prune_stale_update_cache(app: &AppHandle, current: &str, latest: &str) {
    let Ok(cache_dir) = app.path().app_cache_dir() else {
        return;
    };
    let meta_path = cache_dir.join(ANDROID_UPDATE_META_FILE);
    let cached_version = fs::read_to_string(&meta_path)
        .map(|value| value.trim().trim_start_matches(['v', 'V']).to_string())
        .unwrap_or_default();
    let cached_is_latest = !cached_version.is_empty()
        && compare_versions(&cached_version, current) == Ordering::Greater
        && compare_versions(&cached_version, latest) == Ordering::Equal;
    if !cached_is_latest {
        remove_update_cache_files(&cache_dir);
        crate::update_service::dismiss().await;
    }
}

/// 应用启动时清理不高于当前版本的缓存更新包标记；返回是否需要清理残留安装通知。
#[cfg(target_os = "android")]
pub(crate) fn prune_stale_cache_for_current(cache_dir: &Path, current: &str) -> bool {
    let meta_path = cache_dir.join(ANDROID_UPDATE_META_FILE);
    let cached_version = fs::read_to_string(&meta_path)
        .map(|value| value.trim().trim_start_matches(['v', 'V']).to_string())
        .unwrap_or_default();
    let cached_is_newer = !cached_version.is_empty()
        && compare_versions(&cached_version, current) == Ordering::Greater;
    if cached_is_newer {
        return false;
    }
    remove_update_cache_files(cache_dir);
    true
}

/// 清除本机已缓存的更新包（Android 的 APK 与元数据），便于重新下载。
#[tauri::command]
pub async fn clear_update_cache(app: AppHandle) -> Result<Value, String> {
    ANDROID_DOWNLOAD_CANCEL.store(false, AtomicOrdering::SeqCst);
    #[cfg(target_os = "android")]
    {
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("获取应用缓存目录失败：{e}"))?;
        let freed = remove_update_cache_files(&cache_dir);
        crate::update_service::dismiss().await;
        Ok(json!({
            "cleared": freed > 0,
            "freedBytes": freed,
        }))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = &app;
        Ok(json!({
            "cleared": false,
            "freedBytes": 0,
        }))
    }
}

/// 供 Android 检查 GitHub Release APK（桌面端使用 tauri-plugin-updater）。
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Value, String> {
    let release = fetch_release().await?;
    let current = env!("CARGO_PKG_VERSION");
    let latest = release.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let has_update = compare_versions(&latest, current) == Ordering::Greater;
    #[cfg(target_os = "android")]
    prune_stale_update_cache(&app, current, &latest).await;
    #[cfg(not(target_os = "android"))]
    let _ = &app;
    let asset = pick_android_asset(&release.assets).map(|asset| {
        json!({
            "name": asset.name,
            "size": asset.size,
            "downloadUrl": asset.browser_download_url,
        })
    });
    Ok(json!({
        "currentVersion": current,
        "latestVersion": latest,
        "hasUpdate": has_update,
        "tag": release.tag_name,
        "name": release.name,
        "notes": release.body,
        "publishedAt": release.published_at,
        "htmlUrl": release.html_url,
        "platform": TARGET_OS,
        "asset": asset,
        "manualInstall": false,
    }))
}

#[allow(dead_code)]
fn validate_download_url(raw: &str) -> Result<url::Url, String> {
    let parsed =
        url::Url::parse(raw.trim()).map_err(|e| format!("更新包下载地址无效：{e}"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("更新包下载地址仅支持 http/https".into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let allowed = host == "github.com"
        || host == "gh-proxy.com"
        || host.ends_with(".githubusercontent.com");
    if !allowed {
        return Err("更新包下载地址来源不受支持".into());
    }
    Ok(parsed)
}

#[allow(dead_code)]
fn android_download_candidates(raw: &str) -> Result<Vec<String>, String> {
    let parsed = validate_download_url(raw)?;
    let primary = parsed.to_string();
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let mut candidates = vec![primary.clone()];
    if host == "github.com" && !primary.starts_with(MIRROR_PREFIX) {
        candidates.push(format!("{MIRROR_PREFIX}{primary}"));
    }
    Ok(candidates)
}

#[allow(dead_code)]
async fn download_apk_to_file(
    app: &AppHandle,
    url: &str,
    target: &Path,
    expected_size: Option<u64>,
) -> Result<u64, String> {
    let mut response = update_client()
        .get(url)
        .header("Accept", "application/octet-stream")
        .header("Accept-Encoding", "identity")
        .timeout(Duration::from_secs(900))
        .send()
        .await
        .map_err(|e| format!("更新包下载失败：网络错误（{e}）"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("更新包下载失败：HTTP {status}"));
    }
    let content_length = response.content_length().filter(|size| *size > 0);
    let known_total = content_length.or(expected_size).filter(|size| *size > 0);
    let mut file =
        fs::File::create(target).map_err(|e| format!("创建更新包临时文件失败：{e}"))?;
    let mut received: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut last_service_emit = Instant::now() - Duration::from_secs(1);
    loop {
        if android_download_cancelled() {
            return Err(ANDROID_CANCEL_MESSAGE.into());
        }
        let next = response
            .chunk()
            .await
            .map_err(|e| format!("更新包下载失败：网络错误（{e}）"))?;
        let Some(chunk) = next else {
            break;
        };
        if chunk.is_empty() {
            continue;
        }
        file.write_all(&chunk)
            .map_err(|e| format!("写入更新包失败：{e}"))?;
        received += chunk.len() as u64;
        if android_download_cancelled() {
            return Err(ANDROID_CANCEL_MESSAGE.into());
        }
        let now = Instant::now();
        let percent = known_total
            .filter(|total| *total > 0)
            .map(|total| ((received as f64 / total as f64) * 100.0).round().min(100.0) as u32);
        if now.duration_since(last_emit).as_millis() >= 120 {
            last_emit = now;
            let _ = app.emit(
                "update-download-progress",
                json!({
                    "downloaded": received,
                    "total": known_total,
                    "percent": percent,
                    "done": false,
                }),
            );
        }
        if now.duration_since(last_service_emit).as_millis() >= 250 {
            last_service_emit = now;
            if crate::update_service::progress(received, known_total, percent).await {
                ANDROID_DOWNLOAD_CANCEL.store(true, AtomicOrdering::SeqCst);
                return Err(ANDROID_CANCEL_MESSAGE.into());
            }
        }
    }
    file.flush().map_err(|e| format!("写入更新包失败：{e}"))?;
    drop(file);
    if android_download_cancelled() {
        return Err(ANDROID_CANCEL_MESSAGE.into());
    }
    if let Some(expected) = expected_size {
        if received != expected {
            return Err(format!(
                "更新包校验失败：大小不一致（{received}/{expected}）"
            ));
        }
    } else if let Some(length) = content_length {
        if received != length {
            return Err(format!(
                "更新包校验失败：大小不一致（{received}/{length}）"
            ));
        }
    }
    if received == 0 {
        return Err("更新包为空".into());
    }
    Ok(received)
}

#[tauri::command]
pub async fn download_android_update(
    app: AppHandle,
    url: String,
    expected_size: Option<u64>,
    version: Option<String>,
) -> Result<Value, String> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = (&app, &url, expected_size, version);
        Err("仅 Android 支持应用内更新下载".into())
    }
    #[cfg(target_os = "android")]
    {
        let candidates = android_download_candidates(&url)?;
        let version = version
            .unwrap_or_default()
            .trim()
            .trim_start_matches(['v', 'V'])
            .to_string();
        let current = env!("CARGO_PKG_VERSION");
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("获取应用缓存目录失败：{e}"))?;
        fs::create_dir_all(&cache_dir).map_err(|e| format!("创建更新缓存目录失败：{e}"))?;
        let target = cache_dir.join(ANDROID_UPDATE_FILE);
        let temp = cache_dir.join(format!("{ANDROID_UPDATE_FILE}.part"));
        let meta_path = cache_dir.join(ANDROID_UPDATE_META_FILE);
        if !version.is_empty() && compare_versions(&version, current) != Ordering::Greater {
            let _ = fs::remove_file(&target);
            let _ = fs::remove_file(&meta_path);
            crate::update_service::dismiss().await;
            return Err(format!(
                "当前已是最新版本（v{current}），无需重复下载安装"
            ));
        }
        let expected = expected_size.filter(|size| *size > 0);
        let cached_version = fs::read_to_string(&meta_path)
            .map(|value| value.trim().trim_start_matches(['v', 'V']).to_string())
            .unwrap_or_default();
        if !version.is_empty() && cached_version == version {
            if let Ok(meta) = fs::metadata(&target) {
                if meta.is_file() && meta.len() > 0 && expected.map_or(true, |size| meta.len() == size) {
                    if let Ok(apk) = validate_apk_for_update(&target, &version, current) {
                        let size = meta.len();
                        let _ = app.emit(
                            "update-download-progress",
                            json!({
                                "downloaded": size,
                                "total": size,
                                "percent": 100,
                                "done": true,
                            }),
                        );
                        return Ok(json!({
                            "path": target.to_string_lossy().to_string(),
                            "size": size,
                            "version": apk.name,
                            "cached": true,
                            "background": false,
                        }));
                    }
                }
            }
        }
        // 缓存缺失、版本不符或 APK 清单版本不匹配时，清理后重新下载。
        let _ = fs::remove_file(&target);
        let _ = fs::remove_file(&meta_path);
        ANDROID_DOWNLOAD_CANCEL.store(false, AtomicOrdering::SeqCst);
        let _ = crate::update_service::start(&version).await;
        let mut last_err = String::from("更新包下载失败");
        for candidate in candidates {
            if android_download_cancelled() {
                let _ = fs::remove_file(&temp);
                crate::update_service::stop().await;
                return Err(ANDROID_CANCEL_MESSAGE.into());
            }
            match download_apk_to_file(&app, &candidate, &temp, expected).await {
                Ok(size) => {
                    let apk = match validate_apk_for_update(&temp, &version, current) {
                        Ok(apk) => apk,
                        Err(err) => {
                            let _ = fs::remove_file(&temp);
                            last_err = err;
                            continue;
                        }
                    };
                    let actual_version = apk.name.trim_start_matches(['v', 'V']).to_string();
                    if target.exists() {
                        let _ = fs::remove_file(&target);
                    }
                    if let Err(err) = fs::rename(&temp, &target) {
                        let _ = fs::remove_file(&temp);
                        crate::update_service::stop().await;
                        return Err(format!("保存更新包失败：{err}"));
                    }
                    let _ = fs::write(&meta_path, &actual_version);
                    let _ = app.emit(
                        "update-download-progress",
                        json!({
                            "downloaded": size,
                            "total": size,
                            "percent": 100,
                            "done": true,
                        }),
                    );
                    let path = target.to_string_lossy().to_string();
                    let background = crate::update_service::finish(&actual_version, &path).await;
                    return Ok(json!({
                        "path": path,
                        "size": size,
                        "version": actual_version,
                        "cached": false,
                        "background": background,
                    }));
                }
                Err(err) => {
                    let _ = fs::remove_file(&temp);
                    if err == ANDROID_CANCEL_MESSAGE {
                        crate::update_service::stop().await;
                        return Err(err);
                    }
                    last_err = err;
                }
            }
        }
        crate::update_service::fail(&version, &last_err).await;
        Err(last_err)
    }
}

#[tauri::command]
pub async fn android_update_is_foreground() -> bool {
    crate::update_service::is_foreground().await
}

#[tauri::command]
pub fn cancel_android_update() {
    ANDROID_DOWNLOAD_CANCEL.store(true, AtomicOrdering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare_works() {
        assert_eq!(compare_versions("2.5.0", "2.5.0"), Ordering::Equal);
        assert_eq!(compare_versions("v2.6.0", "2.5.0"), Ordering::Greater);
        assert_eq!(compare_versions("2.5.0", "2.6.0"), Ordering::Less);
        assert_eq!(compare_versions("2.10.0", "2.9.9"), Ordering::Greater);
        assert_eq!(compare_versions("2.5", "2.5.0"), Ordering::Equal);
    }

    #[test]
    fn pick_android_arm64_asset() {
        let assets = vec![
            ReleaseAsset {
                name: "jt-workbench-2.6.0-windows-x64-setup.exe".into(),
                size: 1,
                browser_download_url: "https://example.com/a.exe".into(),
            },
            ReleaseAsset {
                name: "jt-workbench-2.6.0-android-arm64.apk".into(),
                size: 2,
                browser_download_url: "https://example.com/a.apk".into(),
            },
            ReleaseAsset {
                name: "jt-workbench-2.6.0-android-arm64.apk.sha256".into(),
                size: 3,
                browser_download_url: "https://example.com/a.apk.sha256".into(),
            },
        ];
        let picked = pick_android_asset(&assets).expect("pick apk");
        assert_eq!(picked.name, "jt-workbench-2.6.0-android-arm64.apk");
    }

    #[test]
    fn android_download_candidates_include_mirror() {
        let urls = android_download_candidates(
            "https://github.com/jiangood/jt_workbench/releases/download/v2.7.0/app.apk",
        )
        .expect("candidates");
        assert_eq!(urls.len(), 2);
        assert_eq!(
            urls[1],
            "https://gh-proxy.com/https://github.com/jiangood/jt_workbench/releases/download/v2.7.0/app.apk"
        );
        let mirror =
            android_download_candidates("https://gh-proxy.com/https://github.com/a/b.apk")
                .expect("mirror candidates");
        assert_eq!(mirror.len(), 1);
    }

    #[test]
    fn android_download_candidates_reject_untrusted_urls() {
        assert!(android_download_candidates("https://example.com/app.apk").is_err());
        assert!(android_download_candidates("file:///etc/passwd").is_err());
        assert!(android_download_candidates("").is_err());
    }

    #[test]
    fn version_code_matches_android_build() {
        assert_eq!(version_to_code("2.17.0"), Some(2_017_000));
        assert_eq!(version_to_code("v2.19.1"), Some(2_019_001));
        assert_eq!(version_to_code("2.5.0-beta.1"), Some(2_005_000));
        assert_eq!(version_to_code("2.5"), None);
        assert_eq!(version_to_code("bad"), None);
    }

    fn build_manifest_xml(version_name: &str, version_code: u32) -> Vec<u8> {
        let strings = ["versionCode", "versionName", "manifest", version_name];
        let mut string_data = Vec::new();
        let mut offsets = Vec::new();
        for text in strings {
            offsets.push(string_data.len() as u32);
            let units: Vec<u16> = text.encode_utf16().collect();
            string_data.extend_from_slice(&(units.len() as u16).to_le_bytes());
            for unit in units {
                string_data.extend_from_slice(&unit.to_le_bytes());
            }
        }
        let header_size = 28u16;
        let strings_start = header_size as usize + offsets.len() * 4;
        let pool_size = strings_start + string_data.len();
        let mut pool = Vec::new();
        pool.extend_from_slice(&0x0001u16.to_le_bytes());
        pool.extend_from_slice(&header_size.to_le_bytes());
        pool.extend_from_slice(&(pool_size as u32).to_le_bytes());
        pool.extend_from_slice(&(strings.len() as u32).to_le_bytes());
        pool.extend_from_slice(&0u32.to_le_bytes());
        pool.extend_from_slice(&0u32.to_le_bytes());
        pool.extend_from_slice(&(strings_start as u32).to_le_bytes());
        pool.extend_from_slice(&0u32.to_le_bytes());
        for offset in offsets {
            pool.extend_from_slice(&offset.to_le_bytes());
        }
        pool.extend_from_slice(&string_data);

        let mut element = Vec::new();
        element.extend_from_slice(&0x0102u16.to_le_bytes());
        element.extend_from_slice(&16u16.to_le_bytes());
        element.extend_from_slice(&76u32.to_le_bytes());
        element.extend_from_slice(&0u32.to_le_bytes());
        element.extend_from_slice(&0u32.to_le_bytes());
        element.extend_from_slice(&u32::MAX.to_le_bytes());
        element.extend_from_slice(&2u32.to_le_bytes());
        element.extend_from_slice(&20u16.to_le_bytes());
        element.extend_from_slice(&20u16.to_le_bytes());
        element.extend_from_slice(&2u16.to_le_bytes());
        element.extend_from_slice(&0u16.to_le_bytes());
        element.extend_from_slice(&0u16.to_le_bytes());
        element.extend_from_slice(&0u16.to_le_bytes());
        element.extend_from_slice(&u32::MAX.to_le_bytes());
        element.extend_from_slice(&0u32.to_le_bytes());
        element.extend_from_slice(&u32::MAX.to_le_bytes());
        element.extend_from_slice(&8u16.to_le_bytes());
        element.push(0);
        element.push(0x10);
        element.extend_from_slice(&version_code.to_le_bytes());
        element.extend_from_slice(&u32::MAX.to_le_bytes());
        element.extend_from_slice(&1u32.to_le_bytes());
        element.extend_from_slice(&u32::MAX.to_le_bytes());
        element.extend_from_slice(&8u16.to_le_bytes());
        element.push(0);
        element.push(0x03);
        element.extend_from_slice(&3u32.to_le_bytes());

        let mut xml = Vec::new();
        xml.extend_from_slice(&0x0003u16.to_le_bytes());
        xml.extend_from_slice(&8u16.to_le_bytes());
        xml.extend_from_slice(&((8 + pool.len() + element.len()) as u32).to_le_bytes());
        xml.extend_from_slice(&pool);
        xml.extend_from_slice(&element);
        xml
    }

    #[test]
    fn remove_update_cache_files_reports_freed_bytes() {
        let dir = std::env::temp_dir().join(format!(
            "jt-workbench-update-cache-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test dir");
        fs::write(dir.join(ANDROID_UPDATE_FILE), b"12345").expect("write apk");
        fs::write(dir.join(format!("{ANDROID_UPDATE_FILE}.part")), b"abc").expect("write part");
        fs::write(dir.join(ANDROID_UPDATE_META_FILE), b"2.24.0").expect("write meta");
        let freed = remove_update_cache_files(&dir);
        assert_eq!(freed, 5 + 3 + 6);
        assert!(!dir.join(ANDROID_UPDATE_FILE).exists());
        assert!(!dir.join(format!("{ANDROID_UPDATE_FILE}.part")).exists());
        assert!(!dir.join(ANDROID_UPDATE_META_FILE).exists());
        assert_eq!(remove_update_cache_files(&dir), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_manifest_version_reads_version_name_and_code() {
        let xml = build_manifest_xml("2.17.0", 2_017_000);
        let version = parse_manifest_version(&xml).expect("parse manifest version");
        assert_eq!(
            version,
            ApkVersion {
                name: "2.17.0".into(),
                code: 2_017_000
            }
        );
    }
}
