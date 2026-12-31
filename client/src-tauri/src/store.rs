use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

pub const DEFAULT_APP_NAME: &str = "个人工作台";
pub const DEFAULT_REDIRECT_URI: &str = "http://127.0.0.1:17890/callback";
pub const DEFAULT_SERVER_URL: &str = "https://jt.soulsoup.cn";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerBaiduConfig {
    #[serde(default)]
    pub app_key: String,
    #[serde(default)]
    pub secret_key: String,
    #[serde(default)]
    pub app_name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub app_key: String,
    #[serde(default)]
    pub secret_key: String,
    #[serde(default)]
    pub app_name: String,
    #[serde(default)]
    pub redirect_uri: String,
    /// 配置来源："local"（默认本机）或 "server"（服务端配置中心，缓存到本机）。
    #[serde(default)]
    pub config_source: String,
    #[serde(default)]
    pub server_url: String,
    /// 服务端访问密码（仅存本机应用数据目录，不回传前端）。
    #[serde(default)]
    pub device_token: String,
    #[serde(default)]
    pub server_config: Option<ServerBaiduConfig>,
    /// 上次同步服务端配置的时间戳（毫秒）。
    #[serde(default)]
    pub server_synced_at: f64,
    /// 客户端更新来源："github"（默认 GitHub Releases）、"server"（自建服务端）或 "netdisk"（百度网盘）。
    #[serde(default)]
    pub update_source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenData {
    #[serde(default)]
    pub app_key: String,
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: f64,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub revoked: bool,
    #[serde(default)]
    pub updated_at: f64,
    #[serde(default)]
    pub authorized_paths: Option<serde_json::Value>,
}

pub fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取应用数据目录失败：{e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    Ok(dir)
}

fn sanitize_dir_name(value: &str) -> String {
    let cleaned: String = value
        .trim()
        .trim_matches('/')
        .chars()
        .map(|ch| match ch {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            ch if ch.is_control() => '_',
            ch => ch,
        })
        .collect();
    let cleaned = cleaned.trim_matches(|ch: char| ch == '.' || ch == ' ');
    if cleaned.is_empty() {
        DEFAULT_APP_NAME.to_string()
    } else {
        cleaned.to_string()
    }
}

fn sync_base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(dir) = app.path().document_dir() {
        return Ok(dir);
    }
    if let Ok(home) = app.path().home_dir() {
        return Ok(home.join("Documents"));
    }
    app.path()
        .app_data_dir()
        .map_err(|e| format!("获取本地同步盘目录失败：{e}"))
}

fn sync_project_name(app: &AppHandle) -> Result<String, String> {
    let raw = load_config(app)?;
    let cfg = effective_config(&raw);
    let name = sanitize_dir_name(&cfg.app_name);
    Ok(name)
}

fn sync_root_from(base: &Path, app_name: &str) -> PathBuf {
    base.join(sanitize_dir_name(app_name))
}

/// 默认同步文件夹根目录：`文档/<appName>/`，对应网盘 `/apps/<appName>/`。
pub fn default_sync_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = sync_base_dir(app)?;
    let app_name = sync_project_name(app)?;
    let root = sync_root_from(&base, &app_name);
    fs::create_dir_all(&root).map_err(|e| format!("创建同步文件夹目录失败：{e}"))?;
    Ok(root)
}

/// 用户可见的只读同步文件夹根目录（Windows 上为 cfapi 同步根，可配置路径）。
pub fn sync_root(app: &AppHandle) -> Result<PathBuf, String> {
    crate::vfs::sync_folder(app)
}

pub(crate) fn sync_path(app: &AppHandle, rel: &str) -> Result<PathBuf, String> {
    let rel = crate::baidu::normalize_rel(rel, false)?;
    Ok(sync_root(app)?.join(rel))
}

pub(crate) fn sync_write_bytes(app: &AppHandle, rel: &str, bytes: &[u8]) -> Result<(), String> {
    if crate::vfs::unified_storage_on_windows() {
        let _ = crate::vfs::ensure_placeholder(app, rel);
        crate::vfs::notify_remote_change(app, &[rel.to_string()]);
        return Ok(());
    }
    let path = sync_path(app, rel)?;
    let parent = path.parent().ok_or_else(|| "本地同步盘路径无效".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建本地同步盘目录失败：{e}"))?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("sync");
    let tmp = parent.join(format!(
        ".{name}.tmp-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("写入本地同步盘失败：{e}"))?;
    if path.exists() {
        let _ = fs::remove_file(&path);
    }
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存本地同步盘文件失败：{e}")
    })
}

pub(crate) fn sync_copy_local_file(app: &AppHandle, rel: &str, source: &Path) -> Result<(), String> {
    if crate::vfs::unified_storage_on_windows() {
        crate::vfs::notify_remote_change(app, &[rel.to_string()]);
        return Ok(());
    }
    let bytes = fs::read(source).map_err(|e| format!("读取本地文件失败：{e}"))?;
    sync_write_bytes(app, rel, &bytes)
}

pub(crate) fn sync_read_text(app: &AppHandle, rel: &str) -> Result<Option<String>, String> {
    let path = sync_path(app, rel)?;
    if !path.is_file() {
        return Ok(None);
    }
    fs::read_to_string(&path)
        .map(Some)
        .map_err(|e| format!("读取本地同步盘文件失败：{e}"))
}

pub(crate) fn sync_remove_path(app: &AppHandle, rel: &str) -> Result<(), String> {
    if crate::vfs::unified_storage_on_windows() {
        crate::vfs::notify_remote_change(app, &[rel.to_string()]);
        return Ok(());
    }
    let path = sync_path(app, rel)?;
    if path.is_dir() {
        fs::remove_dir_all(&path).map_err(|e| format!("删除本地同步盘目录失败：{e}"))?;
    } else if path.is_file() {
        fs::remove_file(&path).map_err(|e| format!("删除本地同步盘文件失败：{e}"))?;
    }
    Ok(())
}

pub(crate) fn sync_move_path(app: &AppHandle, old_rel: &str, new_rel: &str) -> Result<(), String> {
    let old_rel = crate::baidu::normalize_rel(old_rel, false)?;
    let new_rel = crate::baidu::normalize_rel(new_rel, false)?;
    if old_rel == new_rel {
        return Ok(());
    }
    if crate::vfs::unified_storage_on_windows() {
        crate::vfs::notify_remote_change(app, &[old_rel.clone()]);
        let _ = crate::vfs::ensure_placeholder(app, &new_rel);
        crate::vfs::notify_remote_change(app, &[new_rel]);
        return Ok(());
    }
    let old_path = sync_path(app, &old_rel)?;
    if !old_path.exists() {
        return Ok(());
    }
    let new_path = sync_path(app, &new_rel)?;
    if let Some(parent) = new_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建本地同步盘目录失败：{e}"))?;
    }
    if new_path.exists() {
        if new_path.is_dir() {
            let _ = fs::remove_dir_all(&new_path);
        } else {
            let _ = fs::remove_file(&new_path);
        }
    }
    if fs::rename(&old_path, &new_path).is_ok() {
        return Ok(());
    }
    // 跨文件系统时退化为复制后删除。
    if old_path.is_dir() {
        copy_dir_recursive(&old_path, &new_path)?;
        fs::remove_dir_all(&old_path).map_err(|e| format!("移动本地同步盘目录失败：{e}"))?;
    } else {
        fs::copy(&old_path, &new_path).map_err(|e| format!("移动本地同步盘文件失败：{e}"))?;
        fs::remove_file(&old_path).map_err(|e| format!("移动本地同步盘文件失败：{e}"))?;
    }
    Ok(())
}

fn copy_dir_recursive(src: &PathBuf, dst: &PathBuf) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("复制本地同步盘目录失败：{e}"))?;
    let entries = fs::read_dir(src).map_err(|e| format!("读取本地同步盘目录失败：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let target = dst.join(entry.file_name());
        if path.is_dir() {
            copy_dir_recursive(&path, &target)?;
        } else {
            fs::copy(&path, &target).map_err(|e| format!("复制本地同步盘文件失败：{e}"))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn sync_disk_info(app: AppHandle) -> Result<serde_json::Value, String> {
    let root = sync_root(&app)?;
    let app_name = sync_project_name(&app)?;
    Ok(serde_json::json!({
        "rootPath": root.to_string_lossy().to_string(),
        "appName": app_name,
    }))
}

#[tauri::command]
pub fn sync_disk_read_text(app: AppHandle, path: String) -> Result<Option<String>, String> {
    sync_read_text(&app, &path)
}

#[tauri::command]
pub fn sync_disk_write_text(app: AppHandle, path: String, content: String) -> Result<(), String> {
    sync_write_bytes(&app, &path, content.as_bytes())
}

/// 旧版 AI 助手配置（可能含 API Key）在功能移除后不再使用，启动时尽力清理。
pub fn cleanup_legacy_ai_config(app: &AppHandle) {
    if let Ok(dir) = app_data_dir(app) {
        let _ = fs::remove_file(dir.join("ai-config.json"));
    }
}

/// 听书改用系统 TTS 后，旧版离线语音模型（Kokoro 等约 370MB）不再使用，启动时清理释放空间。
pub fn cleanup_legacy_tts_models(app: &AppHandle) {
    if let Ok(dir) = app_data_dir(app) {
        let _ = fs::remove_dir_all(dir.join("tts"));
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("baidu-config.json"))
}

fn token_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("baidu-token.json"))
}

fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app_data_dir(app)?.join("cache");
    fs::create_dir_all(&dir).map_err(|e| format!("创建缓存目录失败：{e}"))?;
    Ok(dir)
}

pub(crate) fn write_private(path: &PathBuf, text: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, text.as_bytes()).map_err(|e| format!("写入文件失败：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| format!("保存文件失败：{e}"))
}

fn with_defaults(mut cfg: AppConfig) -> AppConfig {
    if cfg.app_name.trim().is_empty() {
        cfg.app_name = DEFAULT_APP_NAME.to_string();
    }
    if cfg.redirect_uri.trim().is_empty() {
        cfg.redirect_uri = DEFAULT_REDIRECT_URI.to_string();
    }
    cfg
}

pub fn is_server_mode(cfg: &AppConfig) -> bool {
    cfg.config_source.trim().eq_ignore_ascii_case("server")
}

pub fn is_server_update_source(cfg: &AppConfig) -> bool {
    cfg.update_source.trim().eq_ignore_ascii_case("server")
}

pub fn is_netdisk_update_source(cfg: &AppConfig) -> bool {
    cfg.update_source.trim().eq_ignore_ascii_case("netdisk")
}

pub fn normalized_update_source(cfg: &AppConfig) -> &'static str {
    if is_netdisk_update_source(cfg) {
        "netdisk"
    } else if is_server_update_source(cfg) {
        "server"
    } else {
        "github"
    }
}

/// 更新/配置共用的服务端地址（默认线上地址，去掉末尾斜杠）。
pub fn effective_server_url(cfg: &AppConfig) -> String {
    let raw = cfg.server_url.trim().trim_end_matches('/');
    if raw.is_empty() {
        DEFAULT_SERVER_URL.to_string()
    } else {
        raw.to_string()
    }
}

/// 当前生效的百度配置：本机模式用本地字段，服务端模式用缓存的配置中心配置。
pub fn effective_config(cfg: &AppConfig) -> AppConfig {
    if !is_server_mode(cfg) {
        return cfg.clone();
    }
    let cached = cfg.server_config.as_ref();
    AppConfig {
        app_key: cached
            .map(|c| c.app_key.trim().to_string())
            .unwrap_or_default(),
        secret_key: cached
            .map(|c| c.secret_key.trim().to_string())
            .unwrap_or_default(),
        app_name: cached
            .map(|c| c.app_name.trim().trim_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_APP_NAME.to_string()),
        redirect_uri: cfg.redirect_uri.clone(),
        config_source: cfg.config_source.clone(),
        server_url: cfg.server_url.clone(),
        device_token: String::new(),
        server_config: cfg.server_config.clone(),
        server_synced_at: cfg.server_synced_at,
        update_source: cfg.update_source.clone(),
    }
}

pub fn load_config(app: &AppHandle) -> Result<AppConfig, String> {
    let path = config_path(app)?;
    if !path.is_file() {
        return Ok(with_defaults(AppConfig::default()));
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取配置失败：{e}"))?;
    let cfg: AppConfig = serde_json::from_str(&raw).map_err(|e| format!("配置文件格式错误：{e}"))?;
    Ok(with_defaults(cfg))
}

pub fn save_config(app: &AppHandle, cfg: &AppConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let raw = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    write_private(&path, &raw)
}

pub fn load_token(app: &AppHandle) -> Result<Option<TokenData>, String> {
    let path = token_path(app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取授权信息失败：{e}"))?;
    let token = serde_json::from_str(&raw).map_err(|e| format!("授权信息格式错误：{e}"))?;
    Ok(Some(token))
}

pub fn save_token(app: &AppHandle, token: &TokenData) -> Result<(), String> {
    let path = token_path(app)?;
    let raw = serde_json::to_string_pretty(token).map_err(|e| e.to_string())?;
    write_private(&path, &raw)
}

pub fn clear_token(app: &AppHandle) -> Result<(), String> {
    let path = token_path(app)?;
    if path.is_file() {
        fs::remove_file(&path).map_err(|e| format!("清除授权失败：{e}"))?;
    }
    Ok(())
}

/// 将缓存 key 映射为唯一且安全的文件名：纯 ASCII 安全 key 沿用原名以兼容现有缓存；
/// 含中文/符号或过长的 key 追加原始 key 的哈希，避免不同路径（如「书籍」「音乐」）映射到同一文件。
pub(crate) fn cache_file_name(key: &str) -> String {
    let is_plain = !key.is_empty()
        && key.len() <= 120
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if is_plain {
        return key.to_string();
    }
    let prefix: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(60)
        .collect();
    let prefix = if prefix.is_empty() {
        "default".to_string()
    } else {
        prefix
    };
    let digest = Md5::digest(key.as_bytes());
    let hash = hex::encode(digest);
    format!("{prefix}_{hash}")
}

fn cache_file(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    Ok(cache_dir(app)?.join(format!("{}.json", cache_file_name(key))))
}

#[tauri::command]
pub fn cache_get(app: AppHandle, key: String) -> Result<Option<String>, String> {
    let path = cache_file(&app, &key)?;
    if !path.is_file() {
        return Ok(None);
    }
    fs::read_to_string(&path)
        .map(Some)
        .map_err(|e| format!("读取缓存失败：{e}"))
}

#[tauri::command]
pub fn cache_set(app: AppHandle, key: String, value: String) -> Result<(), String> {
    let path = cache_file(&app, &key)?;
    write_private(&path, &value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_config_defaults_to_local_mode() {
        let cfg: AppConfig = serde_json::from_str(
            r#"{"appKey":"k","secretKey":"s","appName":"个人工作台","redirectUri":"http://127.0.0.1:17890/callback"}"#,
        )
        .unwrap();
        assert!(!is_server_mode(&cfg));
        let effective = effective_config(&cfg);
        assert_eq!(effective.app_key, "k");
        assert_eq!(effective.secret_key, "s");
    }

    #[test]
    fn server_mode_uses_cached_config_and_ignores_local_fields() {
        let cfg = AppConfig {
            app_key: "local-k".into(),
            secret_key: "local-s".into(),
            app_name: "本机".into(),
            config_source: "server".into(),
            server_url: DEFAULT_SERVER_URL.into(),
            device_token: "pw".into(),
            server_config: Some(ServerBaiduConfig {
                app_key: "server-k".into(),
                secret_key: "server-s".into(),
                app_name: "个人工作台".into(),
            }),
            server_synced_at: 123.0,
            ..Default::default()
        };
        let effective = effective_config(&cfg);
        assert_eq!(effective.app_key, "server-k");
        assert_eq!(effective.secret_key, "server-s");
        assert_eq!(effective.app_name, "个人工作台");
        assert!(effective.device_token.is_empty());
    }

    #[test]
    fn sync_root_maps_to_app_name_folder() {
        let base = Path::new("/tmp/Documents");
        assert_eq!(
            sync_root_from(base, "个人工作台"),
            base.join("个人工作台")
        );
        assert_eq!(sync_root_from(base, " a/b:c "), base.join("a_b_c"));
        assert_eq!(sync_root_from(base, " .. "), base.join(DEFAULT_APP_NAME));
    }

    #[test]
    fn update_source_defaults_to_github_and_normalizes_server() {
        let cfg = AppConfig::default();
        assert_eq!(normalized_update_source(&cfg), "github");
        assert!(!is_server_update_source(&cfg));
        let cfg = AppConfig {
            update_source: " SERVER ".into(),
            server_url: " https://example.com/ ".into(),
            ..Default::default()
        };
        assert_eq!(normalized_update_source(&cfg), "server");
        assert_eq!(effective_server_url(&cfg), "https://example.com");
        let cfg = AppConfig {
            update_source: " NetDisk ".into(),
            ..Default::default()
        };
        assert_eq!(normalized_update_source(&cfg), "netdisk");
        assert!(is_netdisk_update_source(&cfg));
        assert!(!is_server_update_source(&cfg));
        let empty = AppConfig::default();
        assert_eq!(effective_server_url(&empty), DEFAULT_SERVER_URL);
    }

    #[test]
    fn cache_file_names_do_not_collide_for_chinese_paths() {
        assert_eq!(cache_file_name("music_player_prefs"), "music_player_prefs");
        let a = cache_file_name("netdisk_list_书籍");
        let b = cache_file_name("netdisk_list_音乐");
        let c = cache_file_name("netdisk_list_笔记");
        assert_ne!(a, b);
        assert_ne!(b, c);
        assert_ne!(a, cache_file_name("netdisk_list_网盘"));
        assert!(a.starts_with("netdisk_list___"));
        assert!(cache_file_name("netdisk_text_书籍/a.md") != cache_file_name("netdisk_text_音乐/a.md"));
        assert!(cache_file_name(&"x".repeat(200)).len() <= 120);
    }

    #[test]
    fn server_mode_without_cache_has_empty_effective_keys() {
        let cfg = AppConfig {
            config_source: "server".into(),
            app_name: "x".into(),
            ..Default::default()
        };
        let effective = effective_config(&cfg);
        assert!(effective.app_key.is_empty());
        assert!(effective.secret_key.is_empty());
    }
}
