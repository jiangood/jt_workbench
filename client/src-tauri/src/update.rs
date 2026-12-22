use serde::Deserialize;
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::fs;
use std::io::Write;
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

/// 供 Android 检查 GitHub Release APK（桌面端使用 tauri-plugin-updater）。
#[tauri::command]
pub async fn check_update() -> Result<Value, String> {
    let release = fetch_release().await?;
    let current = env!("CARGO_PKG_VERSION");
    let latest = release.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
    let has_update = compare_versions(&latest, current) == Ordering::Greater;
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
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("获取应用缓存目录失败：{e}"))?;
        fs::create_dir_all(&cache_dir).map_err(|e| format!("创建更新缓存目录失败：{e}"))?;
        let target = cache_dir.join(ANDROID_UPDATE_FILE);
        let temp = cache_dir.join(format!("{ANDROID_UPDATE_FILE}.part"));
        let meta_path = cache_dir.join(ANDROID_UPDATE_META_FILE);
        let expected = expected_size.filter(|size| *size > 0);
        let cached_version = fs::read_to_string(&meta_path)
            .map(|value| value.trim().to_string())
            .unwrap_or_default();
        if !version.is_empty() && cached_version == version {
            if let Ok(meta) = fs::metadata(&target) {
                if meta.is_file() && meta.len() > 0 && expected.map_or(true, |size| meta.len() == size) {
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
                        "cached": true,
                        "background": false,
                    }));
                }
            }
        }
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
                    if target.exists() {
                        let _ = fs::remove_file(&target);
                    }
                    if let Err(err) = fs::rename(&temp, &target) {
                        let _ = fs::remove_file(&temp);
                        crate::update_service::stop().await;
                        return Err(format!("保存更新包失败：{err}"));
                    }
                    let _ = fs::write(&meta_path, &version);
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
                    let background = crate::update_service::finish(&version, &path).await;
                    return Ok(json!({
                        "path": path,
                        "size": size,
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
}
