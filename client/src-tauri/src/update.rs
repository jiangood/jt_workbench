use flate2::read::DeflateDecoder;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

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
const NETDISK_ANDROID_DIR: &str = "应用/android";
const NETDISK_WINDOWS_DIR: &str = "应用/windows";
/// 与 tauri.conf.json 中 updater.pubkey 一致，用于校验网盘/服务端下载的 Windows 安装包签名。
const UPDATER_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDA1N0FGRUM3ODE2MTFDREUKUldUZUhHR0J4LzU2QmNhUkQrUGlHbEhJMnJrZS9BME8xU2JtU3FwRW1GdjZnL3ZYUm5IR0VDUjUK";
/// 分片下载的最小分片大小；低于该大小直接单连接下载。
const MIN_SEGMENT_BYTES: u64 = 256 * 1024;
#[allow(dead_code)]
const ANDROID_UPDATE_FILE: &str = "jt-workbench-update.apk";
#[allow(dead_code)]
const ANDROID_UPDATE_META_FILE: &str = "jt-workbench-update.meta";
#[allow(dead_code)]
const DESKTOP_UPDATE_TEMP_FILE: &str = "jt-workbench-update-setup.part";
static UPDATE_DOWNLOAD_CANCEL: AtomicBool = AtomicBool::new(false);
#[allow(dead_code)]
static ANDROID_UPDATE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
const ANDROID_CANCEL_MESSAGE: &str = "已取消下载";

/// 防止同一进程内并发触发两次 Android APK 下载（如快速双击、页面重建后重复点击）。
#[allow(dead_code)]
struct AndroidUpdateDownloadGuard;

#[allow(dead_code)]
impl AndroidUpdateDownloadGuard {
    fn acquire() -> Option<Self> {
        ANDROID_UPDATE_IN_FLIGHT
            .compare_exchange(
                false,
                true,
                AtomicOrdering::SeqCst,
                AtomicOrdering::SeqCst,
            )
            .ok()
            .map(|_| Self)
    }
}

impl Drop for AndroidUpdateDownloadGuard {
    fn drop(&mut self) {
        ANDROID_UPDATE_IN_FLIGHT.store(false, AtomicOrdering::SeqCst);
    }
}

fn download_cancelled() -> bool {
    UPDATE_DOWNLOAD_CANCEL.load(AtomicOrdering::SeqCst)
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerAndroidRelease {
    #[serde(default)]
    version: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    file_name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    signature: String,
    #[serde(default)]
    published_at: String,
    #[serde(default)]
    download_path: String,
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

async fn fetch_release_from(url: &str, timeout: Duration) -> Result<Release, String> {
    let resp = update_client()
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| format!("检查更新失败：网络错误（{e}）"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("检查更新失败：HTTP {}", status.as_u16()));
    }
    match serde_json::from_str::<Release>(&text) {
        Ok(release) if !release.tag_name.trim().is_empty() => Ok(release),
        Ok(release) => Err(release
            .message
            .unwrap_or_else(|| "检查更新失败：未找到发布版本".into())),
        Err(err) => Err(format!("检查更新失败：返回数据格式错误（{err}）")),
    }
}

/// 通过 GitHub 直连检查最新发布版本。
async fn fetch_release() -> Result<Release, String> {
    fetch_release_from(API_URL, Duration::from_secs(15)).await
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

/// 本机缓存目录中更新包文件的大小与数量。
pub fn update_cache_stats(app: &AppHandle) -> (u64, u64) {
    let Ok(cache_dir) = app.path().app_cache_dir() else {
        return (0, 0);
    };
    let names = [
        ANDROID_UPDATE_FILE.to_string(),
        format!("{ANDROID_UPDATE_FILE}.part"),
        ANDROID_UPDATE_META_FILE.to_string(),
        DESKTOP_UPDATE_TEMP_FILE.to_string(),
    ];
    let mut bytes = 0u64;
    let mut files = 0u64;
    for name in names {
        let path = cache_dir.join(name);
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_file() {
                bytes += meta.len();
                files += 1;
            }
        }
    }
    (bytes, files)
}

/// 清除本机已缓存的更新包（Android 的 APK 与元数据），便于重新下载。
#[tauri::command]
pub async fn clear_update_cache(app: AppHandle) -> Result<Value, String> {
    UPDATE_DOWNLOAD_CANCEL.store(false, AtomicOrdering::SeqCst);
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("获取应用缓存目录失败：{e}"))?;
    let mut freed = remove_update_cache_files(&cache_dir);
    if let Ok(info) = fs::metadata(cache_dir.join(DESKTOP_UPDATE_TEMP_FILE)) {
        if info.is_file() {
            let _ = fs::remove_file(cache_dir.join(DESKTOP_UPDATE_TEMP_FILE));
            freed += info.len();
        }
    }
    #[cfg(target_os = "android")]
    crate::update_service::dismiss().await;
    Ok(json!({
        "cleared": freed > 0,
        "freedBytes": freed,
    }))
}

async fn fetch_server_android_release(base: &str) -> Result<ServerAndroidRelease, String> {
    let url = format!("{base}/downloads/android/latest.json");
    let resp = update_client()
        .get(&url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("检查更新失败：网络错误（{e}）"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("检查更新失败：HTTP {}", status.as_u16()));
    }
    match serde_json::from_str::<ServerAndroidRelease>(&text) {
        Ok(release) if !release.version.trim().is_empty() => Ok(release),
        Ok(_) => Err("检查更新失败：未找到发布版本".into()),
        Err(err) => Err(format!("检查更新失败：返回数据格式错误（{err}）")),
    }
}

async fn check_server_update(app: &AppHandle, cfg: &crate::store::AppConfig) -> Result<Value, String> {
    let base = crate::store::effective_server_url(cfg);
    let release = fetch_server_android_release(&base).await?;
    let current = env!("CARGO_PKG_VERSION");
    let latest = release
        .version
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let has_update = compare_versions(&latest, current) == Ordering::Greater;
    #[cfg(target_os = "android")]
    prune_stale_update_cache(app, current, &latest).await;
    #[cfg(not(target_os = "android"))]
    let _ = app;
    let raw_path = release.download_path.trim();
    let download_path = if raw_path.is_empty() {
        "/downloads/android/latest.apk"
    } else {
        raw_path
    };
    let download_url = if download_path.starts_with("https://") || download_path.starts_with("http://")
    {
        download_path.to_string()
    } else if download_path.starts_with('/') {
        format!("{base}{download_path}")
    } else {
        format!("{base}/{download_path}")
    };
    let file_name = if release.file_name.trim().is_empty() {
        format!("jt-workbench-{latest}-android-arm64.apk")
    } else {
        release.file_name.trim().to_string()
    };
    let sha256 = release.sha256.trim().to_ascii_lowercase();
    let asset = json!({
        "name": file_name,
        "size": release.size,
        "downloadUrl": download_url,
        "sha256Url": Value::Null,
        "sha256": sha256,
        "signature": release.signature.trim(),
    });
    Ok(json!({
        "currentVersion": current,
        "latestVersion": latest,
        "hasUpdate": has_update,
        "tag": format!("v{latest}"),
        "name": format!("跨端客户端 v{latest}"),
        "notes": release.notes,
        "publishedAt": release.published_at,
        "htmlUrl": Value::Null,
        "platform": TARGET_OS,
        "asset": asset,
        "manualInstall": false,
        "source": "server",
    }))
}

fn netdisk_release_dir() -> &'static str {
    if cfg!(target_os = "android") {
        NETDISK_ANDROID_DIR
    } else {
        NETDISK_WINDOWS_DIR
    }
}

async fn fetch_netdisk_release(app: &AppHandle) -> Result<ServerAndroidRelease, String> {
    let cfg = crate::baidu::ensure_config(app, false)?;
    let rel = format!("{}/latest.json", netdisk_release_dir());
    let bytes = crate::baidu::read_bytes_remote(app, &cfg, &rel)
        .await?
        .ok_or_else(|| format!("检查更新失败：网盘中尚未发布 {rel}"))?;
    match serde_json::from_slice::<ServerAndroidRelease>(&bytes) {
        Ok(release) if !release.version.trim().is_empty() => Ok(release),
        Ok(_) => Err("检查更新失败：网盘发布信息缺少版本号".into()),
        Err(err) => Err(format!("检查更新失败：网盘发布信息格式错误（{err}）")),
    }
}

async fn check_netdisk_update(app: &AppHandle, _cfg: &crate::store::AppConfig) -> Result<Value, String> {
    let release = fetch_netdisk_release(app).await?;
    let current = env!("CARGO_PKG_VERSION");
    let latest = release
        .version
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let has_update = compare_versions(&latest, current) == Ordering::Greater;
    #[cfg(target_os = "android")]
    prune_stale_update_cache(app, current, &latest).await;
    let file_name = if release.file_name.trim().is_empty() {
        format!("jt-workbench-{latest}-android-arm64.apk")
    } else {
        release.file_name.trim().to_string()
    };
    let download_rel = format!("{}/{}", netdisk_release_dir(), file_name);
    let sha256 = release.sha256.trim().to_ascii_lowercase();
    let asset = json!({
        "name": file_name,
        "size": release.size,
        "downloadUrl": format!("netdisk:{download_rel}"),
        "sha256Url": Value::Null,
        "sha256": sha256,
        "signature": release.signature.trim(),
    });
    Ok(json!({
        "currentVersion": current,
        "latestVersion": latest,
        "hasUpdate": has_update,
        "tag": format!("v{latest}"),
        "name": format!("跨端客户端 v{latest}"),
        "notes": release.notes,
        "publishedAt": release.published_at,
        "htmlUrl": Value::Null,
        "platform": TARGET_OS,
        "asset": asset,
        "manualInstall": false,
        "source": "netdisk",
    }))
}

/// 供客户端检查更新：支持 GitHub Releases、自建服务端与百度网盘三种来源。
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Value, String> {
    let cfg = crate::store::load_config(&app)?;
    if crate::store::is_netdisk_update_source(&cfg) {
        return check_netdisk_update(&app, &cfg).await;
    }
    if crate::store::is_server_update_source(&cfg) {
        return check_server_update(&app, &cfg).await;
    }
    let release = fetch_release().await?;
    let current = env!("CARGO_PKG_VERSION");
    let latest = release.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let has_update = compare_versions(&latest, current) == Ordering::Greater;
    #[cfg(target_os = "android")]
    prune_stale_update_cache(&app, current, &latest).await;
    #[cfg(not(target_os = "android"))]
    let _ = &app;
    let asset = pick_android_asset(&release.assets).map(|asset| {
        let sha256_url = release
            .assets
            .iter()
            .find(|other| {
                other.name == format!("{}.sha256", asset.name)
                    && !other.browser_download_url.is_empty()
            })
            .map(|other| other.browser_download_url.clone());
        json!({
            "name": asset.name,
            "size": asset.size,
            "downloadUrl": asset.browser_download_url,
            "sha256Url": sha256_url,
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
        "source": "github",
    }))
}

#[allow(dead_code)]
fn validate_download_url_with(
    raw: &str,
    extra_host: Option<&str>,
) -> Result<url::Url, String> {
    let parsed =
        url::Url::parse(raw.trim()).map_err(|e| format!("更新包下载地址无效：{e}"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("更新包下载地址仅支持 http/https".into());
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let allowed = host == "github.com"
        || host.ends_with(".githubusercontent.com")
        || extra_host.is_some_and(|allowed_host| allowed_host.eq_ignore_ascii_case(&host));
    if !allowed {
        return Err("更新包下载地址来源不受支持".into());
    }
    Ok(parsed)
}

#[allow(dead_code)]
fn validate_download_url(raw: &str) -> Result<url::Url, String> {
    validate_download_url_with(raw, None)
}

#[allow(dead_code)]
fn update_download_candidates_with(
    raw: &str,
    extra_host: Option<&str>,
) -> Result<Vec<String>, String> {
    let parsed = validate_download_url_with(raw, extra_host)?;
    Ok(vec![parsed.to_string()])
}

#[allow(dead_code)]
fn update_download_candidates(raw: &str) -> Result<Vec<String>, String> {
    update_download_candidates_with(raw, None)
}

/// 当更新来源为自建服务端时，允许下载地址使用已配置服务端的域名。
#[allow(dead_code)]
fn configured_server_host(app: &AppHandle) -> Option<String> {
    let cfg = crate::store::load_config(app).ok()?;
    if !crate::store::is_server_update_source(&cfg) {
        return None;
    }
    let base = crate::store::effective_server_url(&cfg);
    url::Url::parse(&base)
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.to_ascii_lowercase()))
}

fn rotate_candidates(candidates: &[String], primary: usize) -> Vec<String> {
    (0..candidates.len())
        .map(|offset| candidates[(primary + offset) % candidates.len()].clone())
        .collect()
}

fn plan_segments(total: u64, max_connections: usize) -> Vec<(u64, u64)> {
    if total == 0 || max_connections == 0 {
        return Vec::new();
    }
    let size_cap = ((total + MIN_SEGMENT_BYTES - 1) / MIN_SEGMENT_BYTES).max(1) as usize;
    let connections = max_connections.min(size_cap).max(1);
    let segment_len = (total + connections as u64 - 1) / connections as u64;
    let mut ranges = Vec::new();
    let mut start = 0u64;
    while start < total {
        let end = (start + segment_len).min(total) - 1;
        ranges.push((start, end));
        start = end + 1;
    }
    ranges
}

fn download_connections() -> usize {
    if cfg!(target_os = "android") {
        6
    } else {
        8
    }
}

#[cfg(unix)]
fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::unix::fs::FileExt;
    while !buf.is_empty() {
        let written = file.write_at(buf, offset)?;
        if written == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "写入更新包失败：没有写入任何数据",
            ));
        }
        buf = &buf[written..];
        offset += written as u64;
    }
    Ok(())
}

#[cfg(windows)]
fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let written = file.seek_write(buf, offset)?;
        if written == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "写入更新包失败：没有写入任何数据",
            ));
        }
        buf = &buf[written..];
        offset += written as u64;
    }
    Ok(())
}

fn parse_content_range_total(value: &str) -> Option<u64> {
    let (_, total) = value.rsplit_once('/')?;
    total.trim().parse::<u64>().ok().filter(|size| *size > 0)
}

#[allow(dead_code)]
fn parse_sha256_text(text: &str) -> Option<String> {
    let digest = text.split_whitespace().next()?.trim();
    if digest.len() == 64 && digest.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(digest.to_ascii_lowercase())
    } else {
        None
    }
}

fn emit_update_download_done(app: &AppHandle, size: u64) {
    let _ = app.emit(
        "update-download-progress",
        json!({
            "downloaded": size,
            "total": size,
            "percent": 100,
            "done": true,
        }),
    );
}

fn spawn_progress_reporter(
    app: &AppHandle,
    received: Arc<AtomicU64>,
    total_hint: Arc<AtomicU64>,
    done: Arc<AtomicBool>,
) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last_service_emit = Instant::now() - Duration::from_secs(1);
        while !done.load(AtomicOrdering::SeqCst) {
            let got = received.load(AtomicOrdering::SeqCst);
            let total = total_hint.load(AtomicOrdering::SeqCst);
            let total_opt = (total > 0).then_some(total);
            let percent = total_opt
                .map(|total| ((got as f64 / total as f64) * 100.0).round().min(100.0) as u32);
            let _ = app.emit(
                "update-download-progress",
                json!({
                    "downloaded": got,
                    "total": total_opt,
                    "percent": percent,
                    "done": false,
                }),
            );
            let now = Instant::now();
            if now.duration_since(last_service_emit).as_millis() >= 250 {
                last_service_emit = now;
                if crate::update_service::progress(got, total_opt, percent).await {
                    UPDATE_DOWNLOAD_CANCEL.store(true, AtomicOrdering::SeqCst);
                }
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
    });
}

struct SourceProbe {
    supports_range: bool,
    total: Option<u64>,
}

async fn probe_download_source(url: &str) -> Result<SourceProbe, String> {
    let resp = update_client()
        .get(url)
        .header("Accept", "application/octet-stream")
        .header("Accept-Encoding", "identity")
        .header("Range", "bytes=0-0")
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| format!("网络错误（{e}）"))?;
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("text/html") {
        return Err(format!("返回异常内容（HTTP {status}）"));
    }
    if status == 206 {
        let total = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(parse_content_range_total);
        return Ok(SourceProbe {
            supports_range: true,
            total,
        });
    }
    if (200..300).contains(&status) {
        let total = resp.content_length().filter(|size| *size > 0);
        return Ok(SourceProbe {
            supports_range: false,
            total,
        });
    }
    Err(format!("HTTP {status}"))
}

async fn pick_download_source(candidates: &[String]) -> Result<(usize, SourceProbe), String> {
    let (tx, mut rx) =
        tokio::sync::mpsc::unbounded_channel::<(usize, Result<SourceProbe, String>)>();
    for (index, url) in candidates.iter().enumerate() {
        let tx = tx.clone();
        let url = url.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tx.send((index, probe_download_source(&url).await));
        });
    }
    drop(tx);
    let mut last_err = String::from("更新包下载失败：没有可用下载源");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Some((index, Ok(probe)))) => return Ok((index, probe)),
            Ok(Some((_, Err(err)))) => last_err = format!("更新包下载失败：{err}"),
            Ok(None) => break,
            Err(_) => break,
        }
    }
    Err(last_err)
}

async fn stream_range(
    file: &File,
    url: &str,
    offset: &mut u64,
    end: u64,
    received: &AtomicU64,
) -> Result<(), String> {
    let range = format!("bytes={}-{}", *offset, end);
    let mut response = update_client()
        .get(url)
        .header("Accept", "application/octet-stream")
        .header("Accept-Encoding", "identity")
        .header("Range", range)
        .timeout(Duration::from_secs(1800))
        .send()
        .await
        .map_err(|e| format!("网络错误（{e}）"))?;
    let status = response.status().as_u16();
    if status != 206 {
        if status == 200 {
            return Err("下载源不支持分片下载".into());
        }
        return Err(format!("HTTP {status}"));
    }
    loop {
        if download_cancelled() {
            return Err(ANDROID_CANCEL_MESSAGE.into());
        }
        let next = response
            .chunk()
            .await
            .map_err(|e| format!("网络错误（{e}）"))?;
        let Some(chunk) = next else {
            break;
        };
        if chunk.is_empty() {
            continue;
        }
        if *offset > end {
            break;
        }
        let remaining = (end - *offset + 1) as usize;
        let take = chunk.len().min(remaining);
        write_all_at(file, &chunk[..take], *offset)
            .map_err(|e| format!("写入更新包失败：{e}"))?;
        *offset += take as u64;
        received.fetch_add(take as u64, AtomicOrdering::SeqCst);
        if take < chunk.len() {
            break;
        }
    }
    Ok(())
}

async fn download_segment(
    file: Arc<File>,
    candidates: Arc<Vec<String>>,
    start: u64,
    end: u64,
    received: Arc<AtomicU64>,
) -> Result<(), String> {
    let mut offset = start;
    let mut failures = 0usize;
    let max_failures = candidates.len().max(1) * 2 + 1;
    let mut last_err = String::from("更新包下载失败：网络错误");
    while offset <= end {
        if download_cancelled() {
            return Err(ANDROID_CANCEL_MESSAGE.into());
        }
        let before = offset;
        let url = &candidates[failures % candidates.len().max(1)];
        if let Err(err) = stream_range(&file, url, &mut offset, end, &received).await {
            if err == ANDROID_CANCEL_MESSAGE || download_cancelled() {
                return Err(ANDROID_CANCEL_MESSAGE.into());
            }
            last_err = format!("更新包下载失败：{err}");
        }
        if offset > before {
            failures = 0;
            continue;
        }
        if offset > end {
            break;
        }
        failures += 1;
        if failures >= max_failures {
            return Err(last_err);
        }
        tokio::time::sleep(Duration::from_millis(250 * failures.min(4) as u64)).await;
    }
    Ok(())
}

async fn download_segmented(
    app: &AppHandle,
    ordered: &[String],
    total: u64,
    target: &Path,
) -> Result<u64, String> {
    let file = Arc::new(
        fs::File::create(target).map_err(|e| format!("创建更新包临时文件失败：{e}"))?,
    );
    file.set_len(total)
        .map_err(|e| format!("创建更新包临时文件失败：{e}"))?;
    let received = Arc::new(AtomicU64::new(0));
    let total_hint = Arc::new(AtomicU64::new(total));
    let done = Arc::new(AtomicBool::new(false));
    spawn_progress_reporter(app, received.clone(), total_hint, done.clone());
    let candidates = Arc::new(ordered.to_vec());
    let mut handles = Vec::new();
    for (start, end) in plan_segments(total, download_connections()) {
        handles.push(tauri::async_runtime::spawn(download_segment(
            file.clone(),
            candidates.clone(),
            start,
            end,
            received.clone(),
        )));
    }
    let mut first_err: Option<String> = None;
    for handle in handles {
        match handle.await {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
            Err(err) => {
                if first_err.is_none() {
                    first_err = Some(format!("更新包下载任务异常：{err}"));
                }
            }
        }
    }
    done.store(true, AtomicOrdering::SeqCst);
    drop(file);
    if let Some(err) = first_err {
        let _ = fs::remove_file(target);
        return Err(err);
    }
    if download_cancelled() {
        let _ = fs::remove_file(target);
        return Err(ANDROID_CANCEL_MESSAGE.into());
    }
    let got = received.load(AtomicOrdering::SeqCst);
    if got != total {
        let _ = fs::remove_file(target);
        return Err(format!("更新包校验失败：大小不一致（{got}/{total}）"));
    }
    Ok(got)
}

async fn download_single_from(
    url: &str,
    target: &Path,
    received: &AtomicU64,
    total_hint: &AtomicU64,
    expected_size: Option<u64>,
) -> Result<u64, String> {
    let mut response = update_client()
        .get(url)
        .header("Accept", "application/octet-stream")
        .header("Accept-Encoding", "identity")
        .timeout(Duration::from_secs(1800))
        .send()
        .await
        .map_err(|e| format!("更新包下载失败：网络错误（{e}）"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("更新包下载失败：HTTP {status}"));
    }
    let content_length = response.content_length().filter(|size| *size > 0);
    let known_total = content_length.or(expected_size).filter(|size| *size > 0);
    if let Some(total) = known_total {
        if total_hint.load(AtomicOrdering::SeqCst) == 0 {
            total_hint.store(total, AtomicOrdering::SeqCst);
        }
    }
    let mut file =
        fs::File::create(target).map_err(|e| format!("创建更新包临时文件失败：{e}"))?;
    let mut local: u64 = 0;
    received.store(0, AtomicOrdering::SeqCst);
    loop {
        if download_cancelled() {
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
        local += chunk.len() as u64;
        received.store(local, AtomicOrdering::SeqCst);
    }
    file.flush()
        .map_err(|e| format!("写入更新包失败：{e}"))?;
    drop(file);
    if download_cancelled() {
        return Err(ANDROID_CANCEL_MESSAGE.into());
    }
    if let Some(expected) = expected_size {
        if local != expected {
            return Err(format!(
                "更新包校验失败：大小不一致（{local}/{expected}）"
            ));
        }
    } else if let Some(length) = content_length {
        if local != length {
            return Err(format!(
                "更新包校验失败：大小不一致（{local}/{length}）"
            ));
        }
    }
    if local == 0 {
        return Err("更新包为空".into());
    }
    Ok(local)
}

async fn download_single(
    app: &AppHandle,
    ordered: &[String],
    target: &Path,
    total: Option<u64>,
    expected_size: Option<u64>,
) -> Result<u64, String> {
    let received = Arc::new(AtomicU64::new(0));
    let total_hint = Arc::new(AtomicU64::new(total.unwrap_or(0)));
    let done = Arc::new(AtomicBool::new(false));
    spawn_progress_reporter(app, received.clone(), total_hint.clone(), done.clone());
    let mut last_err = String::from("更新包下载失败：网络错误");
    for url in ordered {
        let _ = fs::remove_file(target);
        match download_single_from(url, target, &received, &total_hint, expected_size).await {
            Ok(size) => {
                done.store(true, AtomicOrdering::SeqCst);
                return Ok(size);
            }
            Err(err) => {
                if err == ANDROID_CANCEL_MESSAGE || download_cancelled() {
                    done.store(true, AtomicOrdering::SeqCst);
                    let _ = fs::remove_file(target);
                    return Err(ANDROID_CANCEL_MESSAGE.into());
                }
                last_err = err;
            }
        }
    }
    done.store(true, AtomicOrdering::SeqCst);
    let _ = fs::remove_file(target);
    Err(last_err)
}

async fn download_update_file(
    app: &AppHandle,
    candidates: &[String],
    target: &Path,
    expected_size: Option<u64>,
) -> Result<u64, String> {
    if let Ok((primary, probe)) = pick_download_source(candidates).await {
        let total = probe.total.or(expected_size).filter(|size| *size > 0);
        let ordered = rotate_candidates(candidates, primary);
        if probe.supports_range && total.is_some_and(|size| size > MIN_SEGMENT_BYTES) {
            if let Some(size) = total {
                match download_segmented(app, &ordered, size, target).await {
                    Ok(size) => return Ok(size),
                    Err(err) if err == ANDROID_CANCEL_MESSAGE || download_cancelled() => {
                        return Err(ANDROID_CANCEL_MESSAGE.into());
                    }
                    // 分片下载失败时回退普通单连接直连重试
                    Err(_) => {
                        return download_single(app, candidates, target, total, expected_size)
                            .await;
                    }
                }
            }
        }
        return download_single(app, &ordered, target, total, expected_size).await;
    }
    // 探测失败时，回退到普通单连接直连重试
    if download_cancelled() {
        return Err(ANDROID_CANCEL_MESSAGE.into());
    }
    download_single(
        app,
        candidates,
        target,
        expected_size.filter(|size| *size > 0),
        expected_size,
    )
    .await
}

#[allow(dead_code)]
async fn fetch_sha256_text(candidates: &[String]) -> Result<String, String> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Result<String, String>>();
    for url in candidates {
        let tx = tx.clone();
        let url = url.clone();
        tauri::async_runtime::spawn(async move {
            let result = async {
                let resp = update_client()
                    .get(&url)
                    .timeout(Duration::from_secs(12))
                    .send()
                    .await
                    .map_err(|e| format!("网络错误（{e}）"))?;
                if !resp.status().is_success() {
                    return Err(format!("HTTP {}", resp.status().as_u16()));
                }
                let text = resp
                    .text()
                    .await
                    .map_err(|e| format!("网络错误（{e}）"))?;
                parse_sha256_text(&text).ok_or_else(|| "校验文件内容无效".to_string())
            }
            .await;
            let _ = tx.send(result);
        });
    }
    drop(tx);
    let mut last_err = String::from("无法获取更新包校验值");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Some(Ok(hash))) => return Ok(hash),
            Ok(Some(Err(err))) => last_err = format!("无法获取更新包校验值：{err}"),
            Ok(None) => break,
            Err(_) => break,
        }
    }
    Err(last_err)
}

#[allow(dead_code)]
fn verify_file_sha256(path: &Path, expected: &str) -> Result<(), String> {
    let mut file = File::open(path).map_err(|e| format!("读取更新包失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("读取更新包失败：{e}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let actual = hex::encode(hasher.finalize());
    if actual.eq_ignore_ascii_case(expected) {
        Ok(())
    } else {
        Err("更新包校验失败：SHA256 不匹配".into())
    }
}

async fn download_netdisk_to_temp(
    app: &AppHandle,
    rel: &str,
    target: &Path,
    expected_size: Option<u64>,
) -> Result<u64, String> {
    let cfg = crate::baidu::ensure_config(app, false)?;
    let received = Arc::new(AtomicU64::new(0));
    let total_hint = Arc::new(AtomicU64::new(expected_size.unwrap_or(0)));
    let done = Arc::new(AtomicBool::new(false));
    spawn_progress_reporter(app, received.clone(), total_hint.clone(), done.clone());
    let result = crate::baidu::download_remote_to_file_advanced(
        app,
        &cfg,
        rel,
        target,
        false,
        |got, total| {
            received.store(got, AtomicOrdering::SeqCst);
            if let Some(size) = total.filter(|size| *size > 0) {
                total_hint.store(size, AtomicOrdering::SeqCst);
            }
            !download_cancelled()
        },
    )
    .await;
    done.store(true, AtomicOrdering::SeqCst);
    if download_cancelled() {
        return Err(ANDROID_CANCEL_MESSAGE.into());
    }
    match result {
        Ok(Some(size)) => {
            if let Some(expected) = expected_size.filter(|size| *size > 0) {
                if size != expected {
                    return Err(format!(
                        "更新包校验失败：大小不一致（{size}/{expected}）"
                    ));
                }
            }
            Ok(size)
        }
        Ok(None) => Err(format!("网盘中未找到更新包：{rel}")),
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn download_android_update(
    app: AppHandle,
    url: String,
    expected_size: Option<u64>,
    version: Option<String>,
    sha256_url: Option<String>,
    sha256: Option<String>,
) -> Result<Value, String> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = (&app, &url, expected_size, version, sha256_url, sha256);
        Err("仅 Android 支持应用内更新下载".into())
    }
    #[cfg(target_os = "android")]
    {
        let Some(_download_guard) = AndroidUpdateDownloadGuard::acquire() else {
            return Err("更新包正在下载中，请勿重复触发下载".into());
        };
        let netdisk_rel = url.strip_prefix("netdisk:").map(str::to_string);
        let server_host = configured_server_host(&app);
        let candidates = if netdisk_rel.is_some() {
            Vec::new()
        } else {
            update_download_candidates_with(&url, server_host.as_deref())?
        };
        let sha256_candidates = if netdisk_rel.is_some() {
            None
        } else {
            match sha256_url.as_deref() {
                Some(raw) if !raw.trim().is_empty() => Some(update_download_candidates_with(
                    raw,
                    server_host.as_deref(),
                )?),
                _ => None,
            }
        };
        let direct_sha256 = sha256
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.to_ascii_lowercase());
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
                        emit_update_download_done(&app, size);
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
        UPDATE_DOWNLOAD_CANCEL.store(false, AtomicOrdering::SeqCst);
        let _ = crate::update_service::start(&version).await;
        let download_result = if let Some(rel) = netdisk_rel.as_deref() {
            download_netdisk_to_temp(&app, rel, &temp, expected).await
        } else {
            download_update_file(&app, &candidates, &temp, expected).await
        };
        let size = match download_result {
            Ok(size) => size,
            Err(err) => {
                let _ = fs::remove_file(&temp);
                if err == ANDROID_CANCEL_MESSAGE || download_cancelled() {
                    crate::update_service::stop().await;
                    return Err(ANDROID_CANCEL_MESSAGE.into());
                }
                crate::update_service::fail(&version, &err).await;
                return Err(err);
            }
        };
        let verify_result = if let Some(expected_hash) = direct_sha256.as_deref() {
            verify_file_sha256(&temp, expected_hash)
        } else if let Some(sha_candidates) = sha256_candidates {
            match fetch_sha256_text(&sha_candidates).await {
                Ok(expected_hash) => verify_file_sha256(&temp, &expected_hash),
                Err(err) => Err(format!("更新包校验失败：{err}")),
            }
        } else {
            Ok(())
        };
        if let Err(err) = verify_result {
            let _ = fs::remove_file(&temp);
            crate::update_service::fail(&version, &err).await;
            return Err(err);
        }
        let apk = match validate_apk_for_update(&temp, &version, current) {
            Ok(apk) => apk,
            Err(err) => {
                let _ = fs::remove_file(&temp);
                crate::update_service::fail(&version, &err).await;
                return Err(err);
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
        emit_update_download_done(&app, size);
        let path = target.to_string_lossy().to_string();
        let background = crate::update_service::finish(&actual_version, &path).await;
        Ok(json!({
            "path": path,
            "size": size,
            "version": actual_version,
            "cached": false,
            "background": background,
        }))
    }
}

#[cfg(desktop)]
fn base64_to_text(value: &str) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(value.trim())
        .map_err(|e| format!("签名编码无效：{e}"))?;
    String::from_utf8(bytes).map_err(|_| "签名内容不是有效 UTF-8".to_string())
}

#[cfg(desktop)]
fn verify_update_signature(path: &Path, signature: &str, version: &str) -> Result<(), String> {
    let pubkey_text = base64_to_text(UPDATER_PUBKEY)?;
    let public_key = minisign_verify::PublicKey::decode(&pubkey_text)
        .map_err(|e| format!("更新公钥无效：{e}"))?;
    let signature_text = base64_to_text(signature)?;
    let parsed = minisign_verify::Signature::decode(&signature_text)
        .map_err(|e| format!("更新签名无效：{e}"))?;
    let comment = parsed.trusted_comment();
    if let Some(signed_version) = comment
        .split_whitespace()
        .find_map(|part| part.strip_prefix("version:"))
    {
        let signed = signed_version.trim_start_matches(['v', 'V']);
        let announced = version.trim().trim_start_matches(['v', 'V']);
        if !signed.is_empty() && signed != announced {
            return Err(format!(
                "更新包签名版本不匹配（期望 v{announced}，签名 v{signed}）"
            ));
        }
    }
    let bytes = fs::read(path).map_err(|e| format!("读取更新包失败：{e}"))?;
    public_key
        .verify(&bytes, &parsed, true)
        .map_err(|e| format!("更新包签名校验失败：{e}"))?;
    Ok(())
}

#[cfg(windows)]
fn install_windows_setup(setup_path: &Path) -> Result<(), String> {
    let escaped = setup_path.display().to_string().replace('"', "\"");
    let command = format!("start \"\" \"{escaped}\" /P /UPDATE /R");
    let status = std::process::Command::new("cmd")
        .args(["/C", &command])
        .status()
        .map_err(|e| format!("启动安装程序失败：{e}"))?;
    if !status.success() {
        return Err(format!("启动安装程序失败（退出码 {:?}）", status.code()));
    }
    std::process::exit(0);
}

#[cfg(not(windows))]
fn install_windows_setup(_setup_path: &Path) -> Result<(), String> {
    Err("当前平台不支持安装 Windows 更新包".into())
}

#[cfg(desktop)]
async fn install_desktop_release(
    app: &AppHandle,
    release: &ServerAndroidRelease,
    temp: &Path,
    size: u64,
) -> Result<Value, String> {
    let current = env!("CARGO_PKG_VERSION");
    let latest = release
        .version
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    if latest.is_empty() {
        return Err("更新信息缺少版本号".into());
    }
    if compare_versions(&latest, current) != Ordering::Greater {
        let _ = fs::remove_file(temp);
        return Err(format!(
            "当前已是最新版本（v{current}），无需重复下载安装"
        ));
    }
    if release.size > 0 && size != release.size {
        let _ = fs::remove_file(temp);
        return Err(format!(
            "更新包校验失败：大小不一致（{size}/{}）",
            release.size
        ));
    }
    let sha256 = release.sha256.trim();
    if !sha256.is_empty() {
        if let Err(err) = verify_file_sha256(temp, sha256) {
            let _ = fs::remove_file(temp);
            return Err(err);
        }
    }
    let signature = release.signature.trim();
    if signature.is_empty() {
        let _ = fs::remove_file(temp);
        return Err("更新包缺少签名，无法验证安装包来源".into());
    }
    if let Err(err) = verify_update_signature(temp, signature, &latest) {
        let _ = fs::remove_file(temp);
        return Err(err);
    }
    emit_update_download_done(app, size);
    if let Err(err) = install_windows_setup(temp) {
        let _ = fs::remove_file(temp);
        return Err(err);
    }
    Ok(json!({
        "version": latest,
        "size": size,
        "installed": true,
    }))
}

/// 桌面端通过多镜像 + 分片并发下载更新包，校验签名后启动安装。
/// 支持 GitHub Releases（tauri-plugin-updater）、自建服务端与百度网盘三种来源。
#[tauri::command]
pub async fn download_desktop_update(app: AppHandle) -> Result<Value, String> {
    #[cfg(desktop)]
    {
        UPDATE_DOWNLOAD_CANCEL.store(false, AtomicOrdering::SeqCst);
        let cfg = crate::store::load_config(&app)?;
        if crate::store::is_netdisk_update_source(&cfg) {
            let release = fetch_netdisk_release(&app).await?;
            let file_name = release.file_name.trim();
            if file_name.is_empty() {
                return Err("网盘发布信息缺少安装包文件名".into());
            }
            let cache_dir = app
                .path()
                .app_cache_dir()
                .map_err(|e| format!("获取应用缓存目录失败：{e}"))?;
            fs::create_dir_all(&cache_dir).map_err(|e| format!("创建更新缓存目录失败：{e}"))?;
            let temp = cache_dir.join(DESKTOP_UPDATE_TEMP_FILE);
            let _ = fs::remove_file(&temp);
            let rel = format!("{}/{file_name}", netdisk_release_dir());
            let expected = (release.size > 0).then_some(release.size);
            let size = match download_netdisk_to_temp(&app, &rel, &temp, expected).await {
                Ok(size) => size,
                Err(err) => {
                    let _ = fs::remove_file(&temp);
                    return Err(err);
                }
            };
            return install_desktop_release(&app, &release, &temp, size).await;
        }
        if crate::store::is_server_update_source(&cfg) {
            let base = crate::store::effective_server_url(&cfg);
            let release = fetch_server_android_release(&base).await?;
            let raw_path = release.download_path.trim();
            let download_url = if raw_path.starts_with("https://") || raw_path.starts_with("http://")
            {
                raw_path.to_string()
            } else if raw_path.starts_with('/') {
                format!("{base}{raw_path}")
            } else {
                format!("{base}/{raw_path}")
            };
            let host = url::Url::parse(&base)
                .ok()
                .and_then(|parsed| parsed.host_str().map(|value| value.to_ascii_lowercase()));
            let candidates = update_download_candidates_with(&download_url, host.as_deref())?;
            let cache_dir = app
                .path()
                .app_cache_dir()
                .map_err(|e| format!("获取应用缓存目录失败：{e}"))?;
            fs::create_dir_all(&cache_dir).map_err(|e| format!("创建更新缓存目录失败：{e}"))?;
            let temp = cache_dir.join(DESKTOP_UPDATE_TEMP_FILE);
            let _ = fs::remove_file(&temp);
            let expected = (release.size > 0).then_some(release.size);
            let size = match download_update_file(&app, &candidates, &temp, expected).await {
                Ok(size) => size,
                Err(err) => {
                    let _ = fs::remove_file(&temp);
                    return Err(err);
                }
            };
            return install_desktop_release(&app, &release, &temp, size).await;
        }
        let updater = app
            .updater_builder()
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|e| format!("初始化更新器失败：{e}"))?;
        let update = updater
            .check()
            .await
            .map_err(|e| format!("检查更新失败：{e}"))?
            .ok_or_else(|| {
                format!(
                    "当前已是最新版本（v{}），无需重复下载安装",
                    env!("CARGO_PKG_VERSION")
                )
            })?;
        let candidates = update_download_candidates(update.download_url.as_str())?;
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("获取应用缓存目录失败：{e}"))?;
        fs::create_dir_all(&cache_dir).map_err(|e| format!("创建更新缓存目录失败：{e}"))?;
        let temp = cache_dir.join(DESKTOP_UPDATE_TEMP_FILE);
        let _ = fs::remove_file(&temp);
        let size = match download_update_file(&app, &candidates, &temp, None).await {
            Ok(size) => size,
            Err(err) => {
                let _ = fs::remove_file(&temp);
                return Err(err);
            }
        };
        let bytes = match fs::read(&temp) {
            Ok(bytes) => bytes,
            Err(err) => {
                let _ = fs::remove_file(&temp);
                return Err(format!("读取更新包失败：{err}"));
            }
        };
        let _ = fs::remove_file(&temp);
        if bytes.len() as u64 != size {
            return Err("更新包校验失败：大小不一致".into());
        }
        if let Err(err) = update.verify(&bytes) {
            return Err(format!("更新包签名校验失败：{err}"));
        }
        emit_update_download_done(&app, size);
        update
            .install(&bytes)
            .map_err(|err| format!("启动更新安装失败：{err}"))?;
        Ok(json!({
            "version": update.version,
            "size": size,
            "installed": true,
        }))
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Err("当前平台不支持桌面端更新下载".into())
    }
}

#[tauri::command]
pub async fn android_update_is_foreground() -> bool {
    crate::update_service::is_foreground().await
}

#[tauri::command]
pub fn set_update_source(app: AppHandle, source: String) -> Result<Value, String> {
    let mut cfg = crate::store::load_config(&app)?;
    let normalized = source.trim().to_ascii_lowercase();
    if normalized != "server" && normalized != "netdisk" && normalized != "github" {
        return Err("不支持的更新来源".into());
    }
    cfg.update_source = normalized;
    crate::store::save_config(&app, &cfg)?;
    crate::baidu::baidu_status(app)
}

#[tauri::command]
pub fn cancel_android_update() {
    UPDATE_DOWNLOAD_CANCEL.store(true, AtomicOrdering::SeqCst);
}

#[tauri::command]
pub fn cancel_update_download() {
    UPDATE_DOWNLOAD_CANCEL.store(true, AtomicOrdering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_update_download_guard_blocks_concurrent_downloads() {
        let first = AndroidUpdateDownloadGuard::acquire();
        assert!(first.is_some());
        assert!(AndroidUpdateDownloadGuard::acquire().is_none());
        drop(first);
        assert!(AndroidUpdateDownloadGuard::acquire().is_some());
    }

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
    fn update_download_candidates_use_direct_github_url() {
        let urls = update_download_candidates(
            "https://github.com/jiangood/jt_workbench/releases/download/v2.7.0/app.apk",
        )
        .expect("candidates");
        assert_eq!(
            urls,
            vec!["https://github.com/jiangood/jt_workbench/releases/download/v2.7.0/app.apk"]
        );
        assert!(update_download_candidates("https://gh-proxy.com/https://github.com/a/b.apk").is_err());
    }

    #[test]
    fn update_download_candidates_reject_untrusted_urls() {
        assert!(update_download_candidates("https://example.com/app.apk").is_err());
        assert!(update_download_candidates("file:///etc/passwd").is_err());
        assert!(update_download_candidates("").is_err());
    }

    #[test]
    fn update_download_candidates_allow_configured_server_host() {
        let urls = update_download_candidates_with(
            "https://jt.soulsoup.cn/downloads/android/latest.apk",
            Some("jt.soulsoup.cn"),
        )
        .expect("server candidates");
        assert_eq!(urls, vec!["https://jt.soulsoup.cn/downloads/android/latest.apk"]);
        let other = update_download_candidates_with(
            "https://cdn.example.com/app.apk",
            Some("jt.soulsoup.cn"),
        );
        assert!(other.is_err());
    }

    #[test]
    fn plan_segments_splits_large_files() {
        let ranges = plan_segments(10 * 1024 * 1024, 6);
        assert_eq!(ranges.len(), 6);
        assert_eq!(ranges[0].0, 0);
        assert_eq!(ranges.last().expect("last range").1, 10 * 1024 * 1024 - 1);
        for pair in ranges.windows(2) {
            assert_eq!(pair[0].1 + 1, pair[1].0);
        }
        assert_eq!(plan_segments(1024, 6).len(), 1);
        assert!(plan_segments(0, 6).is_empty());
    }

    #[test]
    fn parse_content_range_and_sha256() {
        assert_eq!(parse_content_range_total("bytes 0-0/12345"), Some(12345));
        assert_eq!(parse_content_range_total("bytes 0-0/*"), None);
        let digest = "A".repeat(64);
        let expected = "a".repeat(64);
        assert_eq!(
            parse_sha256_text(&format!("{digest}  app.apk\n")).as_deref(),
            Some(expected.as_str())
        );
        assert!(parse_sha256_text("not-a-digest").is_none());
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
