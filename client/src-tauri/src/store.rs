use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

pub const DEFAULT_APP_NAME: &str = "个人工作台";
pub const DEFAULT_REDIRECT_URI: &str = "http://127.0.0.1:17890/callback";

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
