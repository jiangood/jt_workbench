use serde::Deserialize;
use serde_json::{json, Value};
use std::cmp::Ordering;
use std::sync::OnceLock;
use std::time::Duration;

const TARGET_OS: &str = if cfg!(target_os = "android") {
    "android"
} else if cfg!(target_os = "windows") {
    "windows"
} else if cfg!(target_os = "macos") {
    "macos"
} else {
    "linux"
};
const API_URL: &str = "https://api.github.com/repos/jiangood/jt_workbench/releases/latest";
const MIRROR_PREFIX: &str = "https://gh-proxy.com/";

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
        "manualInstall": TARGET_OS == "android",
    }))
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
                name: "jt-workbench-2.6.0-linux-x64.deb".into(),
                size: 1,
                browser_download_url: "https://example.com/a.deb".into(),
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
}
