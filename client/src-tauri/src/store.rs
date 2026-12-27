use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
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
    /// Android 更新来源："github"（默认 GitHub Releases）或 "server"（自建服务端）。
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

pub fn normalized_update_source(cfg: &AppConfig) -> &'static str {
    if is_server_update_source(cfg) {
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

fn cache_file(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    let safe: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe = if safe.is_empty() {
        "default".to_string()
    } else {
        safe
    };
    Ok(cache_dir(app)?.join(format!("{safe}.json")))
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
        let empty = AppConfig::default();
        assert_eq!(effective_server_url(&empty), DEFAULT_SERVER_URL);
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
