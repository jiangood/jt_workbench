use crate::store::{self, AppConfig, TokenData};
use chrono::{Local, TimeZone};
use md5::{Digest, Md5};
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;
use url::Url;

const AUTH_BASE: &str = "https://openapi.baidu.com";
const API_BASE: &str = "https://pan.baidu.com";
const PCS_BASE: &str = "https://d.pcs.baidu.com";
const OAUTH_SCOPE: &str = "basic,netdisk";
const USER_AGENT: &str = "pan.baidu.com";
const UPLOAD_BLOCK_SIZE: usize = 4 * 1024 * 1024;
const MAX_UPLOAD_BLOCKS: usize = 1024;
const TOKEN_REFRESH_MARGIN_SECONDS: f64 = 300.0;
const TOKEN_ERROR_CODES: [i64; 3] = [20016, 31045, -6];
const UNAUTHORIZED_ERROR_CODES: [i64; 3] = [20017, 110, 111];
const NOT_FOUND_ERROR_CODES: [i64; 3] = [-9, 12, 31066];

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::http::client_builder(USER_AGENT)
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(180))
            .build()
            .expect("build http client")
    })
}

fn token_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn ensured_dirs() -> &'static Mutex<HashSet<String>> {
    static DIRS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    DIRS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn md5_hex(bytes: &[u8]) -> String {
    let mut hasher = Md5::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn root_path(cfg: &AppConfig) -> String {
    format!("/apps/{}", cfg.app_name.trim_matches('/'))
}

fn missing_fields(cfg: &AppConfig, _need_redirect: bool) -> Vec<&'static str> {
    let mut missing = Vec::new();
    if cfg.app_key.trim().is_empty() {
        missing.push("百度 AppKey");
    }
    if cfg.secret_key.trim().is_empty() {
        missing.push("百度 SecretKey");
    }
    if cfg.app_name.trim().is_empty() {
        missing.push("百度产品名称");
    }
    missing
}

pub(crate) fn ensure_config(app: &AppHandle, need_redirect: bool) -> Result<AppConfig, String> {
    let cfg = store::load_config(app)?;
    let missing = missing_fields(&cfg, need_redirect);
    if !missing.is_empty() {
        return Err(format!(
            "百度网盘尚未配置，请在设置中填写：{}",
            missing.join("、")
        ));
    }
    Ok(cfg)
}

fn status_value(app: &AppHandle) -> Result<Value, String> {
    let cfg = store::load_config(app)?;
    let token = store::load_token(app)?;
    let now = now_secs();
    let authorized = token
        .as_ref()
        .map(|t| {
            !t.revoked
                && t.app_key == cfg.app_key
                && (!t.access_token.is_empty()
                    || t.refresh_token
                        .as_deref()
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false))
        })
        .unwrap_or(false);
    let expires_at = token
        .as_ref()
        .filter(|t| t.expires_at > 0.0)
        .map(|t| (t.expires_at * 1000.0) as i64);
    let expired = token
        .as_ref()
        .map(|t| t.expires_at > 0.0 && t.expires_at <= now)
        .unwrap_or(false);
    let missing = missing_fields(&cfg, false);
    let app_name = cfg.app_name.trim_matches('/').trim().to_string();
    Ok(json!({
        "configured": missing.is_empty(),
        "missing": missing,
        "appKey": cfg.app_key,
        "hasSecretKey": !cfg.secret_key.trim().is_empty(),
        "appName": app_name,
        "rootPath": if app_name.is_empty() { Value::Null } else { json!(format!("/apps/{app_name}")) },
        "authorized": authorized,
        "expiresAt": expires_at,
        "expired": expired,
        "scope": token.as_ref().filter(|_| authorized).and_then(|t| t.scope.clone()),
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigInput {
    #[serde(default)]
    pub app_key: String,
    #[serde(default)]
    pub secret_key: Option<String>,
    #[serde(default)]
    pub app_name: String,
    #[serde(default)]
    pub redirect_uri: String,
}

#[tauri::command]
pub fn baidu_status(app: AppHandle) -> Result<Value, String> {
    status_value(&app)
}

#[tauri::command]
pub fn save_config(app: AppHandle, payload: ConfigInput) -> Result<Value, String> {
    let old = store::load_config(&app)?;
    let app_key = payload.app_key.trim().to_string();
    let app_name = if payload.app_name.trim().is_empty() {
        store::DEFAULT_APP_NAME.to_string()
    } else {
        payload.app_name.trim().trim_matches('/').to_string()
    };
    let redirect_uri = if payload.redirect_uri.trim().is_empty() {
        store::DEFAULT_REDIRECT_URI.to_string()
    } else {
        payload.redirect_uri.trim().to_string()
    };
    let mut secret_key = old.secret_key.trim().to_string();
    if let Some(value) = payload.secret_key {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            secret_key = trimmed.to_string();
        }
    }
    let cfg = AppConfig {
        app_key,
        secret_key,
        app_name,
        redirect_uri,
    };
    if old.app_key.trim() != cfg.app_key {
        let _ = store::clear_token(&app);
    }
    store::save_config(&app, &cfg)?;
    status_value(&app)
}

#[tauri::command]
pub fn baidu_logout(app: AppHandle) -> Result<Value, String> {
    store::clear_token(&app)?;
    status_value(&app)
}

#[tauri::command]
pub async fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim().to_string();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅支持打开 http/https 链接".into());
    }
    // On Android/iOS the opener call blocks while the native plugin handles it on the
    // UI thread, so this command must stay async to avoid deadlocking the main thread.
    tauri::async_runtime::spawn_blocking(move || {
        app.opener()
            .open_url(trimmed, None::<&str>)
            .map_err(|e| format!("打开浏览器失败：{e}"))
    })
    .await
    .map_err(|e| format!("打开浏览器失败：{e}"))?
}

fn oauth_error_of(payload: &Value) -> Option<String> {
    let obj = payload.as_object()?;
    let err = obj
        .get("error")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let desc = obj
        .get("error_description")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    Some(desc.unwrap_or(err).to_string())
}

fn errno_of(payload: &Value) -> Option<i64> {
    let obj = payload.as_object()?;
    for key in ["errno", "error_code"] {
        let Some(value) = obj.get(key) else { continue };
        if let Some(n) = value.as_i64() {
            return Some(n);
        }
        if let Some(s) = value.as_str() {
            if let Ok(n) = s.trim().parse::<i64>() {
                return Some(n);
            }
        }
    }
    None
}

fn is_token_failure(status: u16, payload: &Value) -> bool {
    if status == 401 {
        return true;
    }
    if errno_of(payload)
        .map(|code| TOKEN_ERROR_CODES.contains(&code))
        .unwrap_or(false)
    {
        return true;
    }
    matches!(
        oauth_error_of(payload).as_deref(),
        Some("invalid_token" | "expired_token" | "invalid_grant")
    )
}

fn is_unauthorized(payload: &Value) -> bool {
    if errno_of(payload)
        .map(|code| UNAUTHORIZED_ERROR_CODES.contains(&code))
        .unwrap_or(false)
    {
        return true;
    }
    matches!(
        oauth_error_of(payload).as_deref(),
        Some("invalid_token" | "expired_token" | "invalid_grant")
    )
}

fn api_error_message(what: &str, payload: &Value) -> String {
    let errno = errno_of(payload);
    let mut message = String::new();
    if let Some(obj) = payload.as_object() {
        for key in ["errmsg", "show_msg", "error_msg"] {
            if let Some(value) = obj.get(key).and_then(|v| v.as_str()) {
                if !value.trim().is_empty() {
                    message = value.trim().to_string();
                    break;
                }
            }
        }
        if message.is_empty() {
            if let Some(value) = oauth_error_of(payload) {
                message = value;
            }
        }
    }
    if let Some(code) = errno {
        if message.is_empty() {
            format!("百度网盘{what}失败（错误码 {code}）")
        } else {
            format!("百度网盘{what}失败（错误码 {code}）：{message}")
        }
    } else if message.is_empty() {
        format!("百度网盘{what}失败")
    } else {
        format!("百度网盘{what}失败：{message}")
    }
}

fn check_ok(what: &str, payload: &Value, allow: &[i64]) -> Result<(), String> {
    match errno_of(payload) {
        None => Ok(()),
        Some(0) => Ok(()),
        Some(code) if allow.contains(&code) => Ok(()),
        Some(_) => Err(api_error_message(what, payload)),
    }
}

pub(crate) fn normalize_rel(input: &str, allow_empty: bool) -> Result<String, String> {
    let raw = input.trim().replace('\\', "/");
    if raw.contains('\0') {
        return Err("非法文件路径".into());
    }
    let trimmed = raw.trim_matches('/');
    if trimmed.is_empty() {
        return if allow_empty {
            Ok(String::new())
        } else {
            Err("文件路径不能为空".into())
        };
    }
    let mut parts = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("非法文件路径".into());
        }
        parts.push(segment);
    }
    Ok(parts.join("/"))
}

pub(crate) fn validate_name(name: &str) -> Result<String, String> {
    let value = name.trim();
    if value.is_empty() || value == "." || value == ".." {
        return Err("名称不能为空".into());
    }
    if value.chars().any(|c| {
        c.is_control() || matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
    }) {
        return Err("名称不能包含 \\ / : * ? \" < > | 等字符".into());
    }
    if value.ends_with('.') || value.ends_with(' ') {
        return Err("名称不能以空格或点结尾".into());
    }
    if value.chars().count() > 160 {
        return Err("名称过长（最多 160 个字符）".into());
    }
    Ok(value.to_string())
}

pub(crate) fn remote_path(cfg: &AppConfig, rel: &str) -> Result<String, String> {
    let rel = normalize_rel(rel, false)?;
    Ok(format!("{}/{}", root_path(cfg), rel))
}

fn json_u64(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return Some(n);
    }
    if let Some(n) = value.as_i64() {
        return u64::try_from(n).ok();
    }
    value
        .as_str()
        .and_then(|s| s.trim().parse::<u64>().ok())
}

fn format_time(timestamp: i64) -> Option<String> {
    if timestamp <= 0 {
        return None;
    }
    Local
        .timestamp_opt(timestamp, 0)
        .single()
        .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
}

async fn response_json(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let payload = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, payload)
}

#[derive(Clone)]
struct PendingDevice {
    device_code: String,
    app_key: String,
    expires_at: f64,
    interval: u64,
}

fn pending_device() -> &'static Mutex<Option<PendingDevice>> {
    static PENDING: OnceLock<Mutex<Option<PendingDevice>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(None))
}

fn clear_pending_device() {
    if let Ok(mut guard) = pending_device().lock() {
        *guard = None;
    }
}

fn build_token(
    cfg: &AppConfig,
    payload: &Value,
    previous: Option<&TokenData>,
) -> Result<TokenData, String> {
    let access = payload
        .get("access_token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if access.is_empty() {
        return Err(format!(
            "百度网盘授权失败：{}",
            oauth_error_of(payload).unwrap_or_else(|| "未返回 access_token".into())
        ));
    }
    let expires_in = payload
        .get("expires_in")
        .and_then(json_u64)
        .unwrap_or(2_592_000) as f64;
    let refresh = payload
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| previous.and_then(|p| p.refresh_token.clone()));
    let scope = payload
        .get("scope")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| previous.and_then(|p| p.scope.clone()));
    let authorized_paths = payload
        .get("authorized_paths")
        .cloned()
        .or_else(|| previous.and_then(|p| p.authorized_paths.clone()));
    let now = now_secs();
    Ok(TokenData {
        app_key: cfg.app_key.clone(),
        access_token: access,
        refresh_token: refresh,
        expires_at: now + expires_in,
        scope,
        revoked: false,
        updated_at: now,
        authorized_paths,
    })
}

async fn refresh_token_locked(
    app: &AppHandle,
    cfg: &AppConfig,
    previous: &TokenData,
) -> Result<TokenData, String> {
    let refresh_token = previous
        .refresh_token
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();
    if refresh_token.is_empty() {
        return Err("百度网盘授权已过期，请重新授权".into());
    }
    let resp = http_client()
        .get(format!("{AUTH_BASE}/oauth/2.0/token"))
        .query(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token.as_str()),
            ("client_id", cfg.app_key.as_str()),
            ("client_secret", cfg.secret_key.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("百度网盘授权刷新失败：网络错误（{e}）"))?;
    let (mut status, mut payload) = response_json(resp).await;
    if status >= 400 || payload.get("access_token").and_then(|v| v.as_str()).is_none() {
        let body = json!({
            "client_id": cfg.app_key,
            "client_secret": cfg.secret_key,
            "refresh_token": refresh_token,
        });
        if let Ok(resp) = http_client()
            .post(format!("{API_BASE}/xpan/oauth/refreshtoken"))
            .json(&body)
            .send()
            .await
        {
            let (s, p) = response_json(resp).await;
            if s < 400 && p.get("access_token").and_then(|v| v.as_str()).is_some() {
                status = s;
                payload = p;
            }
        }
    }
    if status >= 400 || payload.get("access_token").and_then(|v| v.as_str()).is_none() {
        let detail = oauth_error_of(&payload).unwrap_or_else(|| fmt_status(status));
        return Err(format!("百度网盘授权刷新失败：{detail}，请重新授权"));
    }
    let token = build_token(cfg, &payload, Some(previous))?;
    store::save_token(app, &token)?;
    Ok(token)
}

fn fmt_status(status: u16) -> String {
    format!("HTTP {status}")
}

async fn ensure_access_token(app: &AppHandle, force: bool) -> Result<String, String> {
    let cfg = ensure_config(app, false)?;
    let _guard = token_lock().lock().await;
    let mut token = match store::load_token(app)? {
        Some(token) if !token.revoked => token,
        _ => return Err("百度网盘尚未授权，请先完成百度授权".into()),
    };
    if token.app_key != cfg.app_key {
        return Err("百度网盘授权与应用配置不匹配，请重新授权".into());
    }
    if token.access_token.is_empty()
        || force
        || token.expires_at <= now_secs() + TOKEN_REFRESH_MARGIN_SECONDS
    {
        token = refresh_token_locked(app, &cfg, &token).await?;
    }
    Ok(token.access_token)
}

fn device_auth_url(verification_url: &str, user_code: &str) -> String {
    let base = verification_url.trim();
    let base = if base.is_empty() {
        "https://openapi.baidu.com/device"
    } else {
        base
    };
    match Url::parse(base) {
        Ok(mut url) => {
            url.query_pairs_mut()
                .append_pair("display", "mobile")
                .append_pair("code", user_code);
            url.to_string()
        }
        Err(_) => format!("{base}?display=mobile&code={user_code}"),
    }
}

#[tauri::command]
pub async fn baidu_oauth_start(app: AppHandle) -> Result<Value, String> {
    let cfg = ensure_config(&app, false)?;
    let resp = http_client()
        .get(format!("{AUTH_BASE}/oauth/2.0/device/code"))
        .query(&[
            ("response_type", "device_code"),
            ("client_id", cfg.app_key.as_str()),
            ("scope", OAUTH_SCOPE),
        ])
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("获取百度设备码失败：网络错误（{e}）"))?;
    let (status, payload) = response_json(resp).await;
    let device_code = payload
        .get("device_code")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if status >= 400 || device_code.is_empty() {
        let detail = oauth_error_of(&payload).unwrap_or_else(|| fmt_status(status));
        return Err(format!("获取百度设备码失败：{detail}"));
    }
    let user_code = payload
        .get("user_code")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if user_code.is_empty() {
        return Err("百度未返回用户码".into());
    }
    let verification_url = payload
        .get("verification_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://openapi.baidu.com/device")
        .to_string();
    let qrcode_url = payload
        .get("qrcode_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let expires_in = payload
        .get("expires_in")
        .and_then(json_u64)
        .unwrap_or(300)
        .max(30);
    let interval = payload
        .get("interval")
        .and_then(json_u64)
        .unwrap_or(5)
        .max(5);
    let auth_url = device_auth_url(&verification_url, &user_code);
    {
        let mut guard = pending_device()
            .lock()
            .map_err(|_| "设备码状态锁定失败".to_string())?;
        *guard = Some(PendingDevice {
            device_code,
            app_key: cfg.app_key.clone(),
            expires_at: now_secs() + expires_in as f64,
            interval,
        });
    }
    Ok(json!({
        "userCode": user_code,
        "verificationUrl": verification_url,
        "qrcodeUrl": qrcode_url,
        "authUrl": auth_url,
        "expiresIn": expires_in,
        "interval": interval,
    }))
}

#[tauri::command]
pub async fn baidu_oauth_poll(app: AppHandle) -> Result<Value, String> {
    let cfg = ensure_config(&app, false)?;
    let pending = {
        let guard = pending_device()
            .lock()
            .map_err(|_| "设备码状态锁定失败".to_string())?;
        match guard.clone() {
            Some(item) => item,
            None => return Err("请先点击“开始百度授权”获取设备码".into()),
        }
    };
    if pending.app_key != cfg.app_key {
        clear_pending_device();
        return Err("应用配置已变更，请重新开始授权".into());
    }
    if now_secs() > pending.expires_at {
        clear_pending_device();
        return Err("授权已过期，请重新开始授权".into());
    }
    let resp = http_client()
        .get(format!("{AUTH_BASE}/oauth/2.0/token"))
        .query(&[
            ("grant_type", "device_token"),
            ("code", pending.device_code.as_str()),
            ("client_id", cfg.app_key.as_str()),
            ("client_secret", cfg.secret_key.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("百度网盘授权轮询失败：网络错误（{e}）"))?;
    let (_status, payload) = response_json(resp).await;
    if payload
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        let token = build_token(&cfg, &payload, None)?;
        store::save_token(&app, &token)?;
        clear_pending_device();
        let mut result = status_value(&app)?;
        result["status"] = json!("ok");
        return Ok(result);
    }
    let err = oauth_error_of(&payload).unwrap_or_default();
    let lower = err.to_lowercase();
    let pending_error = err.is_empty()
        || lower.contains("pending")
        || lower.contains("slow")
        || lower.contains("wait")
        || lower.contains("未授权");
    if pending_error {
        let mut result = json!({
            "status": "pending",
            "interval": pending.interval,
        });
        result["expiresIn"] = json!((pending.expires_at - now_secs()).max(0.0).ceil() as i64);
        return Ok(result);
    }
    clear_pending_device();
    Err(format!("百度网盘授权失败：{err}"))
}

async fn api_call_get(
    app: &AppHandle,
    what: &str,
    url: &str,
    params: Vec<(String, String)>,
) -> Result<Value, String> {
    for attempt in 0..2 {
        let token = ensure_access_token(app, attempt > 0).await?;
        let mut query = params.clone();
        query.push(("access_token".into(), token));
        let resp = http_client()
            .get(url)
            .query(&query)
            .send()
            .await
            .map_err(|e| format!("百度网盘{what}失败：网络错误（{e}）"))?;
        let (status, payload) = response_json(resp).await;
        let payload = if payload.is_null() { json!({}) } else { payload };
        if attempt == 0 && is_token_failure(status, &payload) {
            continue;
        }
        if is_unauthorized(&payload) || is_token_failure(status, &payload) {
            return Err("百度网盘授权已失效，请重新授权".into());
        }
        if status >= 400 && errno_of(&payload).is_none() && oauth_error_of(&payload).is_none() {
            return Err(format!("百度网盘{what}失败：HTTP {status}"));
        }
        return Ok(payload);
    }
    Err(format!("百度网盘{what}失败：授权刷新后仍无法请求"))
}

async fn api_call_form(
    app: &AppHandle,
    what: &str,
    url: &str,
    params: Vec<(String, String)>,
    form: Vec<(String, String)>,
) -> Result<Value, String> {
    for attempt in 0..2 {
        let token = ensure_access_token(app, attempt > 0).await?;
        let mut query = params.clone();
        query.push(("access_token".into(), token));
        let resp = http_client()
            .post(url)
            .query(&query)
            .form(&form)
            .send()
            .await
            .map_err(|e| format!("百度网盘{what}失败：网络错误（{e}）"))?;
        let (status, payload) = response_json(resp).await;
        let payload = if payload.is_null() { json!({}) } else { payload };
        if attempt == 0 && is_token_failure(status, &payload) {
            continue;
        }
        if is_unauthorized(&payload) || is_token_failure(status, &payload) {
            return Err("百度网盘授权已失效，请重新授权".into());
        }
        if status >= 400 && errno_of(&payload).is_none() && oauth_error_of(&payload).is_none() {
            return Err(format!("百度网盘{what}失败：HTTP {status}"));
        }
        return Ok(payload);
    }
    Err(format!("百度网盘{what}失败：授权刷新后仍无法请求"))
}

pub(crate) async fn stat_remote(
    app: &AppHandle,
    cfg: &AppConfig,
    remote: &str,
    dlink: bool,
) -> Result<Option<Value>, String> {
    let mut form = vec![(
        "target".to_string(),
        json!([remote]).to_string(),
    )];
    if dlink {
        form.push(("dlink".into(), "1".into()));
    }
    let payload = api_call_form(
        app,
        "查询文件",
        &format!("{API_BASE}/rest/2.0/xpan/file"),
        vec![("method".into(), "filemetas".into())],
        form,
    )
    .await?;
    if let Some(code) = errno_of(&payload) {
        if NOT_FOUND_ERROR_CODES.contains(&code) {
            return Ok(None);
        }
        check_ok("查询文件", &payload, &[])?;
    }
    let info = payload.get("info").or_else(|| payload.get("list"));
    if let Some(arr) = info.and_then(|v| v.as_array()) {
        if let Some(item) = arr.first() {
            if let Some(code) = errno_of(item) {
                if NOT_FOUND_ERROR_CODES.contains(&code) {
                    return Ok(None);
                }
                check_ok("查询文件", item, &[])?;
            }
            if item.is_object() {
                return Ok(Some(item.clone()));
            }
        }
    }
    let _ = cfg;
    Ok(None)
}

fn entry_from_remote(rel_dir: &str, item: &Value, cfg: &AppConfig) -> Option<Value> {
    let obj = item.as_object()?;
    let is_dir = obj
        .get("isdir")
        .and_then(json_u64)
        .map(|n| n == 1)
        .unwrap_or(false);
    let raw_path = obj
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .replace('\\', "/");
    let raw_path = raw_path.trim_end_matches('/');
    let root = root_path(cfg);
    let raw_rel = raw_path
        .strip_prefix(&format!("{root}/"))
        .unwrap_or(raw_path)
        .to_string();
    let name = obj
        .get("server_filename")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| raw_rel.rsplit('/').next().map(|s| s.to_string()))
        .unwrap_or_default();
    if name.is_empty() || name == "." || name == ".." || name.contains('/') {
        return None;
    }
    let rel = if rel_dir.is_empty() {
        name.clone()
    } else {
        format!("{rel_dir}/{name}")
    };
    let size = if is_dir {
        0
    } else {
        obj.get("size").and_then(json_u64).unwrap_or(0)
    };
    let mtime_secs = ["server_mtime", "server_ctime", "local_mtime"]
        .iter()
        .find_map(|key| obj.get(*key).and_then(json_u64))
        .unwrap_or(0) as i64;
    Some(json!({
        "path": rel,
        "name": name,
        "isDir": is_dir,
        "size": size,
        "mtime": if mtime_secs > 0 { json!(mtime_secs * 1000) } else { Value::Null },
        "updateTime": format_time(mtime_secs),
    }))
}

#[tauri::command]
pub async fn baidu_list_dir(app: AppHandle, dir: String) -> Result<Value, String> {
    let cfg = ensure_config(&app, false)?;
    let rel = normalize_rel(&dir, true)?;
    let remote = if rel.is_empty() {
        root_path(&cfg)
    } else {
        format!("{}/{}", root_path(&cfg), rel)
    };
    let mut items: Vec<Value> = Vec::new();
    let mut start = 0usize;
    let limit = 1000usize;
    loop {
        let params: Vec<(String, String)> = vec![
            ("method".into(), "list".into()),
            ("dir".into(), remote.clone()),
            ("start".into(), start.to_string()),
            ("limit".into(), limit.to_string()),
        ];
        let payload = api_call_get(
            &app,
            "列目录",
            &format!("{API_BASE}/rest/2.0/xpan/file"),
            params,
        )
        .await?;
        if let Some(code) = errno_of(&payload) {
            if NOT_FOUND_ERROR_CODES.contains(&code) {
                if start == 0 {
                    if rel.is_empty() {
                        return Ok(json!([]));
                    }
                    return Err(format!("目录不存在：{rel}"));
                }
                break;
            }
        }
        check_ok("列目录", &payload, &[])?;
        let Some(page) = payload.get("list").and_then(|v| v.as_array()) else {
            break;
        };
        if page.is_empty() {
            break;
        }
        for item in page {
            if let Some(entry) = entry_from_remote(&rel, item, &cfg) {
                items.push(entry);
            }
        }
        if page.len() < limit {
            break;
        }
        start += page.len();
    }
    items.sort_by(|a, b| {
        let da = !a
            .get("isDir")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let db = !b
            .get("isDir")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let na = a
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        let nb = b
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        da.cmp(&db).then(na.cmp(&nb))
    });
    Ok(Value::Array(items))
}

async fn create_remote_dir(app: &AppHandle, remote: &str) -> Result<(), String> {
    let form: Vec<(String, String)> = vec![
        ("path".to_string(), remote.to_string()),
        ("size".into(), "0".into()),
        ("isdir".into(), "1".into()),
        ("rtype".into(), "3".into()),
    ];
    let payload = api_call_form(
        app,
        "创建目录",
        &format!("{API_BASE}/rest/2.0/xpan/file"),
        vec![("method".into(), "create".into())],
        form,
    )
    .await?;
    check_ok("创建目录", &payload, &[-8])
}

async fn ensure_parent_dirs(app: &AppHandle, cfg: &AppConfig, remote: &str) -> Result<(), String> {
    let root = root_path(cfg);
    let Some(parent) = remote.rsplit_once('/').map(|(p, _)| p) else {
        return Ok(());
    };
    if parent == root || !parent.starts_with(&format!("{root}/")) {
        return Ok(());
    }
    let relative = &parent[root.len() + 1..];
    if relative.is_empty() {
        return Ok(());
    }
    let mut current = root;
    for segment in relative.split('/') {
        current = format!("{current}/{segment}");
        if ensured_dirs()
            .lock()
            .map(|set| set.contains(&current))
            .unwrap_or(false)
        {
            continue;
        }
        create_remote_dir(app, &current).await?;
        if let Ok(mut set) = ensured_dirs().lock() {
            set.insert(current.clone());
        }
    }
    Ok(())
}

async fn locate_upload(
    app: &AppHandle,
    remote_path: &str,
    upload_id: &str,
) -> Result<String, String> {
    let params: Vec<(String, String)> = vec![
        ("method".into(), "locateupload".into()),
        ("appid".into(), "250528".into()),
        ("path".into(), remote_path.to_string()),
        ("uploadid".into(), upload_id.to_string()),
        ("upload_version".into(), "2.0".into()),
    ];
    let payload = api_call_get(
        app,
        "获取上传域名",
        &format!("{PCS_BASE}/rest/2.0/pcs/file"),
        params,
    )
    .await?;
    check_ok("获取上传域名", &payload, &[])?;
    if let Some(servers) = payload.get("servers").and_then(|v| v.as_array()) {
        for item in servers {
            if let Some(server) = item.get("server").and_then(|v| v.as_str()) {
                let trimmed = server.trim().trim_end_matches('/');
                if trimmed.starts_with("https://") {
                    return Ok(trimmed.to_string());
                }
            }
        }
    }
    if let Some(host) = payload.get("host").and_then(|v| v.as_str()) {
        let trimmed = host.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return Ok(if trimmed.starts_with("https://") {
                trimmed.to_string()
            } else {
                format!("https://{trimmed}")
            });
        }
    }
    Err("百度网盘未返回可用的上传域名".into())
}

async fn upload_block(
    app: &AppHandle,
    upload_base: &str,
    remote: &str,
    upload_id: &str,
    index: usize,
    block: &[u8],
    expected_md5: &str,
) -> Result<(), String> {
    let url = format!("{upload_base}/rest/2.0/pcs/superfile2");
    for attempt in 0..2 {
        let token = ensure_access_token(app, attempt > 0).await?;
        let params: Vec<(String, String)> = vec![
            ("method".into(), "upload".into()),
            ("type".into(), "tmpfile".into()),
            ("path".into(), remote.to_string()),
            ("uploadid".into(), upload_id.to_string()),
            ("partseq".into(), index.to_string()),
            ("access_token".into(), token),
        ];
        let part = Part::bytes(block.to_vec())
            .file_name(format!("part_{index}"))
            .mime_str("application/octet-stream")
            .map_err(|e| format!("构造上传分片失败：{e}"))?;
        let form = Form::new().part("file", part);
        let resp = http_client()
            .post(&url)
            .query(&params)
            .multipart(form)
            .send()
            .await
            .map_err(|e| format!("百度网盘上传分片失败：网络错误（{e}）"))?;
        let (status, payload) = response_json(resp).await;
        let payload = if payload.is_null() { json!({}) } else { payload };
        if attempt == 0 && is_token_failure(status, &payload) {
            continue;
        }
        if is_unauthorized(&payload) || is_token_failure(status, &payload) {
            return Err("百度网盘授权已失效，请重新授权".into());
        }
        check_ok("上传分片", &payload, &[])?;
        if let Some(md5) = payload.get("md5").and_then(|v| v.as_str()) {
            if !md5.trim().is_empty() && !md5.trim().eq_ignore_ascii_case(expected_md5) {
                return Err("百度网盘分片校验失败".into());
            }
        }
        return Ok(());
    }
    Err("百度网盘上传分片失败：授权刷新后仍无法上传".into())
}

async fn precreate_upload(
    app: &AppHandle,
    remote: &str,
    size: u64,
    block_list: &str,
) -> Result<(String, String, Vec<usize>), String> {
    let pre_form: Vec<(String, String)> = vec![
        ("path".to_string(), remote.to_string()),
        ("size".into(), size.to_string()),
        ("isdir".into(), "0".into()),
        ("block_list".into(), block_list.to_string()),
        ("autoinit".into(), "1".into()),
        ("rtype".into(), "3".into()),
    ];
    let pre_payload = api_call_form(
        app,
        "预上传",
        &format!("{API_BASE}/rest/2.0/xpan/file"),
        vec![("method".into(), "precreate".into())],
        pre_form,
    )
    .await?;
    check_ok("预上传", &pre_payload, &[])?;
    let upload_id = pre_payload
        .get("uploadid")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if upload_id.is_empty() {
        return Err("百度网盘预上传未返回 uploadid".into());
    }
    let needed: Vec<usize> = match pre_payload.get("block_list") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| json_u64(v).map(|n| n as usize))
            .collect(),
        _ => Vec::new(),
    };
    let upload_base = if needed.is_empty() {
        String::new()
    } else {
        locate_upload(app, remote, &upload_id).await?
    };
    Ok((upload_id, upload_base, needed))
}

async fn create_uploaded_file(
    app: &AppHandle,
    remote: &str,
    size: u64,
    block_list: &str,
    upload_id: &str,
) -> Result<(), String> {
    let create_form: Vec<(String, String)> = vec![
        ("path".to_string(), remote.to_string()),
        ("size".into(), size.to_string()),
        ("isdir".into(), "0".into()),
        ("block_list".into(), block_list.to_string()),
        ("uploadid".into(), upload_id.to_string()),
        ("rtype".into(), "3".into()),
    ];
    let create_payload = api_call_form(
        app,
        "创建文件",
        &format!("{API_BASE}/rest/2.0/xpan/file"),
        vec![("method".into(), "create".into())],
        create_form,
    )
    .await?;
    check_ok("创建文件", &create_payload, &[])?;
    Ok(())
}

/// 字节形式上传（保留原接口，不带进度/取消）。
pub(crate) async fn save_bytes_remote(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
    bytes: &[u8],
) -> Result<(), String> {
    save_bytes_remote_with_progress(app, cfg, rel, bytes, |_, _| true).await
}

/// 字节形式上传，回调返回 `false` 时取消上传。
pub(crate) async fn save_bytes_remote_with_progress<F>(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
    bytes: &[u8],
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64) -> bool,
{
    if bytes.is_empty() {
        return Err("不能上传空文件".into());
    }
    if bytes.len() > UPLOAD_BLOCK_SIZE * MAX_UPLOAD_BLOCKS {
        return Err("文件超过百度网盘单文件 4GB 限制".into());
    }
    let remote = remote_path(cfg, rel)?;
    ensure_parent_dirs(app, cfg, &remote).await?;
    let mut md5s = Vec::new();
    let mut blocks: Vec<&[u8]> = Vec::new();
    for chunk in bytes.chunks(UPLOAD_BLOCK_SIZE) {
        md5s.push(md5_hex(chunk));
        blocks.push(chunk);
    }
    let block_list = serde_json::to_string(&md5s).map_err(|e| e.to_string())?;
    let size = bytes.len() as u64;
    let (upload_id, upload_base, mut needed) =
        precreate_upload(app, &remote, size, &block_list).await?;
    if needed.is_empty() && !blocks.is_empty() {
        needed = (0..blocks.len()).collect();
    }
    if !needed.is_empty() {
        let already = blocks
            .len()
            .saturating_sub(needed.len());
        let mut received = blocks
            .iter()
            .take(already)
            .map(|block| block.len() as u64)
            .sum::<u64>();
        for index in needed {
            if index >= blocks.len() {
                return Err("百度网盘预上传返回的分片序号异常".into());
            }
            let length = blocks[index].len() as u64;
            upload_block(
                app,
                &upload_base,
                &remote,
                &upload_id,
                index,
                blocks[index],
                &md5s[index],
            )
            .await?;
            received = (received + length).min(size);
            if !on_progress(received, size) {
                return Err("已取消上传".into());
            }
        }
    }
    create_uploaded_file(app, &remote, size, &block_list, &upload_id).await?;
    Ok(())
}

/// 从本地文件流式上传，避免整文件读入内存；支持进度回调/取消。
pub(crate) async fn save_file_remote_with_progress<F>(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
    local_path: &Path,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64) -> bool,
{
    use std::fs::File;
    use std::io::{Read, Seek, SeekFrom};
    let meta = fs::metadata(local_path).map_err(|e| format!("读取待上传文件失败：{e}"))?;
    if !meta.is_file() {
        return Err("待上传文件不存在".into());
    }
    let size = meta.len();
    if size == 0 {
        return Err("不能上传空文件".into());
    }
    if size > (UPLOAD_BLOCK_SIZE as u64) * (MAX_UPLOAD_BLOCKS as u64) {
        return Err("文件超过百度网盘单文件 4GB 限制".into());
    }
    let remote = remote_path(cfg, rel)?;
    ensure_parent_dirs(app, cfg, &remote).await?;
    let mut file = File::open(local_path).map_err(|e| format!("打开待上传文件失败：{e}"))?;
    let block_count = ((size + UPLOAD_BLOCK_SIZE as u64 - 1) / UPLOAD_BLOCK_SIZE as u64) as usize;
    let mut md5s = Vec::with_capacity(block_count);
    let mut buffer = vec![0u8; UPLOAD_BLOCK_SIZE];
    for index in 0..block_count {
        let start = (index * UPLOAD_BLOCK_SIZE) as u64;
        let want = ((size - start) as usize).min(UPLOAD_BLOCK_SIZE);
        file.seek(SeekFrom::Start(start))
            .map_err(|e| format!("定位待上传文件失败：{e}"))?;
        file.read_exact(&mut buffer[..want])
            .map_err(|e| format!("读取待上传文件失败：{e}"))?;
        md5s.push(md5_hex(&buffer[..want]));
    }
    let block_list = serde_json::to_string(&md5s).map_err(|e| e.to_string())?;
    let (upload_id, upload_base, mut needed) =
        precreate_upload(app, &remote, size, &block_list).await?;
    if needed.is_empty() {
        needed = (0..block_count).collect();
    }
    let mut received: u64 = 0;
    for index in 0..block_count {
        if !needed.contains(&index) {
            received = (received
                + ((size - (index * UPLOAD_BLOCK_SIZE) as u64) as usize).min(UPLOAD_BLOCK_SIZE) as u64)
                .min(size);
        }
    }
    for index in needed {
        if index >= block_count {
            return Err("百度网盘预上传返回的分片序号异常".into());
        }
        let start = (index * UPLOAD_BLOCK_SIZE) as u64;
        let want = ((size - start) as usize).min(UPLOAD_BLOCK_SIZE);
        file.seek(SeekFrom::Start(start))
            .map_err(|e| format!("定位待上传文件失败：{e}"))?;
        file.read_exact(&mut buffer[..want])
            .map_err(|e| format!("读取待上传文件失败：{e}"))?;
        upload_block(
            app,
            &upload_base,
            &remote,
            &upload_id,
            index,
            &buffer[..want],
            &md5s[index],
        )
        .await?;
        received = (received + want as u64).min(size);
        if !on_progress(received, size) {
            return Err("已取消上传".into());
        }
    }
    create_uploaded_file(app, &remote, size, &block_list, &upload_id).await?;
    Ok(())
}


pub(crate) async fn read_bytes_remote(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
) -> Result<Option<Vec<u8>>, String> {
    let remote = remote_path(cfg, rel)?;
    let Some(meta) = stat_remote(app, cfg, &remote, true).await? else {
        return Ok(None);
    };
    let dlink = meta
        .get("dlink")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if dlink.is_empty() {
        return Err(format!("百度网盘未返回下载地址：{rel}"));
    }
    let expected = meta.get("size").and_then(json_u64);
    for attempt in 0..2 {
        let token = ensure_access_token(app, attempt > 0).await?;
        let mut url = Url::parse(&dlink).map_err(|e| format!("下载地址无效：{e}"))?;
        let has_token = url.query_pairs().any(|(key, _)| key == "access_token");
        if !has_token {
            url.query_pairs_mut().append_pair("access_token", &token);
        }
        let resp = http_client()
            .get(url)
            .header("User-Agent", USER_AGENT)
            .send()
            .await
            .map_err(|e| format!("百度网盘下载失败：网络错误（{e}）"))?;
        let status = resp.status().as_u16();
        if status == 401 || status == 403 {
            if attempt == 0 {
                continue;
            }
            return Err("百度网盘下载失败：授权已失效".into());
        }
        if status >= 400 {
            return Err(format!("百度网盘下载失败：HTTP {status}"));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("百度网盘下载失败：网络错误（{e}）"))?;
        if let Some(size) = expected {
            if bytes.len() as u64 != size {
                return Err("百度网盘下载校验失败：文件大小不一致".into());
            }
        }
        return Ok(Some(bytes.to_vec()));
    }
    Err("百度网盘下载失败：授权刷新后仍无法下载".into())
}

/// 将网盘文件流式下载到本地临时文件，逐块回调进度并校验大小。
pub(crate) async fn download_remote_to_file<F>(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
    target: &Path,
    mut on_progress: F,
) -> Result<Option<u64>, String>
where
    F: FnMut(u64, Option<u64>),
{
    download_remote_to_file_advanced(app, cfg, rel, target, false, |received, total| {
        on_progress(received, total);
        true
    })
    .await
}

/// 流式下载到本地文件：支持断点续传（已有 `.part` 文件时发送 Range）与取消回调。
/// `on_progress` 返回 `false` 时立即停止并保留文件，返回错误 `"已取消下载"`。
pub(crate) async fn download_remote_to_file_advanced<F>(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
    target: &Path,
    resume: bool,
    mut on_progress: F,
) -> Result<Option<u64>, String>
where
    F: FnMut(u64, Option<u64>) -> bool,
{
    let remote = remote_path(cfg, rel)?;
    let Some(meta) = stat_remote(app, cfg, &remote, true).await? else {
        return Ok(None);
    };
    let dlink = meta
        .get("dlink")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if dlink.is_empty() {
        return Err(format!("百度网盘未返回下载地址：{rel}"));
    }
    let expected = meta.get("size").and_then(json_u64);
    let mut existing = if resume {
        fs::metadata(target)
            .ok()
            .filter(|meta| meta.is_file())
            .map(|meta| meta.len())
            .unwrap_or(0)
    } else {
        0
    };
    if let Some(size) = expected {
        if existing > size {
            let _ = fs::remove_file(target);
            existing = 0;
        } else if existing > 0 && existing == size {
            return Ok(Some(existing));
        }
    }
    for attempt in 0..2 {
        let token = ensure_access_token(app, attempt > 0).await?;
        let mut url = Url::parse(&dlink).map_err(|e| format!("下载地址无效：{e}"))?;
        let has_token = url.query_pairs().any(|(key, _)| key == "access_token");
        if !has_token {
            url.query_pairs_mut().append_pair("access_token", &token);
        }
        let mut request = http_client()
            .get(url)
            .header("User-Agent", USER_AGENT)
            .header("Accept-Encoding", "identity");
        if existing > 0 {
            request = request.header("Range", format!("bytes={existing}-"));
        }
        let resp = request
            .send()
            .await
            .map_err(|e| format!("百度网盘下载失败：网络错误（{e}）"))?;
        let status = resp.status().as_u16();
        if status == 401 || status == 403 {
            if attempt == 0 {
                continue;
            }
            return Err("百度网盘下载失败：授权已失效".into());
        }
        if status == 416 && existing > 0 {
            if expected == Some(existing) {
                return Ok(Some(existing));
            }
            let _ = fs::remove_file(target);
            return Err("断点续传位置无效，请重试".into());
        }
        if status >= 400 {
            return Err(format!("百度网盘下载失败：HTTP {status}"));
        }
        let append = status == 206 && existing > 0;
        if !append {
            existing = 0;
        }
        let total = expected.or_else(|| {
            resp.content_length()
                .map(|length| length + existing)
        }).filter(|s| *s > 0);
        let mut resp = resp;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(append)
            .truncate(!append)
            .open(target)
            .map_err(|e| format!("创建缓存临时文件失败：{e}"))?;
        let mut received: u64 = existing;
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("百度网盘下载失败：网络错误（{e}）"))?
        {
            if chunk.is_empty() {
                continue;
            }
            file.write_all(&chunk)
                .map_err(|e| format!("写入缓存临时文件失败：{e}"))?;
            received += chunk.len() as u64;
            if !on_progress(received, total) {
                let _ = file.flush();
                drop(file);
                return Err("已取消下载".into());
            }
        }
        file.flush()
            .map_err(|e| format!("写入缓存临时文件失败：{e}"))?;
        drop(file);
        if let Some(size) = expected {
            if received != size {
                return Err("百度网盘下载校验失败：文件大小不一致".into());
            }
        }
        if received == 0 {
            return Err("下载的文件为空".into());
        }
        return Ok(Some(received));
    }
    Err("百度网盘下载失败：授权刷新后仍无法下载".into())
}

/// 解析网盘文件下载直链与大小（用于音乐在线流式播放）。
pub(crate) async fn resolve_dlink(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
) -> Result<Option<(String, u64)>, String> {
    let remote = remote_path(cfg, rel)?;
    let Some(meta) = stat_remote(app, cfg, &remote, true).await? else {
        return Ok(None);
    };
    let dlink = meta
        .get("dlink")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if dlink.is_empty() {
        return Err(format!("百度网盘未返回下载地址：{rel}"));
    }
    let size = meta.get("size").and_then(json_u64).unwrap_or(0);
    Ok(Some((dlink, size)))
}

/// 解析网盘里量化语音模型文件的带 token 直链（与 tts_model_meta::FILES 顺序一致）。
#[cfg(target_os = "android")]
pub(crate) async fn resolve_tts_model_urls(app: &AppHandle) -> Result<Vec<String>, String> {
    let cfg = ensure_config(app, false)?;
    let files = crate::tts_model_meta::FILES;
    let mut urls = Vec::with_capacity(files.len());
    for entry in files {
        let rel = format!("{}/{}", crate::tts_model_meta::NETDISK_DIR, entry.asset);
        let remote = remote_path(&cfg, &rel)?;
        let Some(meta) = stat_remote(app, &cfg, &remote, true).await? else {
            return Err(format!("百度网盘缺少离线语音模型文件：{rel}"));
        };
        let size = meta.get("size").and_then(json_u64).unwrap_or(0);
        if size != entry.size {
            return Err(format!(
                "百度网盘离线语音模型文件大小不符：{rel}（{size} != {}）",
                entry.size
            ));
        }
        let dlink = meta
            .get("dlink")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if dlink.is_empty() {
            return Err(format!("百度网盘未返回模型文件下载地址：{rel}"));
        }
        let token = ensure_access_token(app, false).await?;
        let mut url = Url::parse(&dlink).map_err(|e| format!("模型下载地址无效：{e}"))?;
        if !url.query_pairs().any(|(key, _)| key == "access_token") {
            url.query_pairs_mut().append_pair("access_token", &token);
        }
        urls.push(url.to_string());
    }
    Ok(urls)
}

pub(crate) struct RemoteRange {
    pub status: u16,
    pub bytes: Vec<u8>,
}

/// 按字节区间向百度网盘请求音频片段，供 `jtaudio` 在线流式协议透传。
pub(crate) async fn fetch_remote_range(
    app: &AppHandle,
    dlink: &str,
    start: u64,
    end: u64,
    force_token_refresh: bool,
) -> Result<RemoteRange, String> {
    let token = ensure_access_token(app, force_token_refresh).await?;
    let mut url = Url::parse(dlink).map_err(|e| format!("下载地址无效：{e}"))?;
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| key != "access_token")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.set_query(None);
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in pairs {
            query.append_pair(&key, &value);
        }
        query.append_pair("access_token", &token);
    }
    let expected = end.saturating_sub(start).saturating_add(1);
    let mut resp = http_client()
        .get(url)
        .header("User-Agent", USER_AGENT)
        .header("Accept-Encoding", "identity")
        .header("Range", format!("bytes={start}-{end}"))
        .send()
        .await
        .map_err(|e| format!("百度网盘音频流请求失败：网络错误（{e}）"))?;
    let status = resp.status().as_u16();
    if status >= 400 {
        return Ok(RemoteRange {
            status,
            bytes: Vec::new(),
        });
    }
    let mut bytes = Vec::with_capacity(expected.min(4 * 1024 * 1024) as usize);
    while (bytes.len() as u64) < expected {
        let chunk = resp
            .chunk()
            .await
            .map_err(|e| format!("百度网盘音频流读取失败：网络错误（{e}）"))?;
        let Some(chunk) = chunk else { break };
        if chunk.is_empty() {
            continue;
        }
        let need = expected as usize - bytes.len();
        if chunk.len() > need {
            bytes.extend_from_slice(&chunk[..need]);
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(RemoteRange { status, bytes })
}

#[tauri::command]
pub async fn baidu_read_text(app: AppHandle, path: String) -> Result<Option<String>, String> {
    let cfg = ensure_config(&app, false)?;
    let Some(bytes) = read_bytes_remote(&app, &cfg, &path).await? else {
        return Ok(None);
    };
    let text = String::from_utf8(bytes)
        .map_err(|_| format!("文件不是有效的 UTF-8 文本：{path}"))?;
    Ok(Some(text))
}

#[tauri::command]
pub async fn baidu_write_text(app: AppHandle, path: String, content: String) -> Result<(), String> {
    let cfg = ensure_config(&app, false)?;
    save_bytes_remote(&app, &cfg, &path, content.as_bytes()).await
}

#[tauri::command]
pub async fn baidu_mkdir(app: AppHandle, dir: String, name: String) -> Result<Value, String> {
    let cfg = ensure_config(&app, false)?;
    let parent = normalize_rel(&dir, true)?;
    let folder_name = validate_name(&name)?;
    let target = if parent.is_empty() {
        folder_name.clone()
    } else {
        format!("{parent}/{folder_name}")
    };
    let remote = remote_path(&cfg, &target)?;
    if stat_remote(&app, &cfg, &remote, false).await?.is_some() {
        return Err("已存在同名文件或文件夹".into());
    }
    create_remote_dir(&app, &remote).await?;
    Ok(json!({
        "path": target,
        "name": folder_name,
        "isDir": true,
        "size": 0,
        "mtime": Value::Null,
        "updateTime": Value::Null,
    }))
}

fn meta_to_entry(rel: &str, meta: &Value) -> Option<Value> {
    let obj = meta.as_object()?;
    let name = rel.rsplit('/').next().unwrap_or(rel).to_string();
    let is_dir = obj
        .get("isdir")
        .and_then(json_u64)
        .map(|n| n == 1)
        .unwrap_or(false);
    let size = if is_dir {
        0
    } else {
        obj.get("size").and_then(json_u64).unwrap_or(0)
    };
    let mtime_secs = ["server_mtime", "server_ctime", "local_mtime"]
        .iter()
        .find_map(|key| obj.get(*key).and_then(json_u64))
        .unwrap_or(0) as i64;
    Some(json!({
        "path": rel,
        "name": name,
        "isDir": is_dir,
        "size": size,
        "mtime": if mtime_secs > 0 { json!(mtime_secs * 1000) } else { Value::Null },
        "updateTime": format_time(mtime_secs),
    }))
}

pub(crate) async fn move_rel(app: &AppHandle, old_rel: &str, new_rel: &str) -> Result<(), String> {
    let cfg = ensure_config(app, false)?;
    let old_rel = normalize_rel(old_rel, false)?;
    let new_rel = normalize_rel(new_rel, false)?;
    if old_rel == new_rel {
        return Ok(());
    }
    let old_remote = remote_path(&cfg, &old_rel)?;
    let new_remote = remote_path(&cfg, &new_rel)?;
    if stat_remote(app, &cfg, &new_remote, false).await?.is_some() {
        return Err("目标位置已存在同名文件或文件夹".into());
    }
    ensure_parent_dirs(app, &cfg, &new_remote).await?;
    let (dest, new_name_remote) = new_remote
        .rsplit_once('/')
        .ok_or_else(|| "目标路径无效".to_string())?;
    let move_list = json!([{
        "path": old_remote,
        "dest": dest,
        "newname": new_name_remote,
    }]);
    let form: Vec<(String, String)> = vec![
        ("async".into(), "0".into()),
        ("filelist".into(), move_list.to_string()),
    ];
    let payload = api_call_form(
        app,
        "移动文件",
        &format!("{API_BASE}/rest/2.0/xpan/file"),
        vec![
            ("method".into(), "filemanager".into()),
            ("opera".into(), "move".into()),
        ],
        form,
    )
    .await?;
    check_ok("移动文件", &payload, &[])?;
    if let Some(info) = payload.get("info").and_then(|v| v.as_array()) {
        if let Some(first) = info.first() {
            if let Some(code) = errno_of(first) {
                if code != 0 {
                    return Err(api_error_message("移动文件", first));
                }
            }
        }
    }
    Ok(())
}

pub(crate) async fn stat_rel_entry(app: &AppHandle, rel: &str) -> Result<Option<Value>, String> {
    let cfg = ensure_config(app, false)?;
    let rel = normalize_rel(rel, false)?;
    let remote = remote_path(&cfg, &rel)?;
    let Some(meta) = stat_remote(app, &cfg, &remote, false).await? else {
        return Ok(None);
    };
    Ok(meta_to_entry(&rel, &meta))
}

#[tauri::command]
pub async fn baidu_rename(app: AppHandle, path: String, name: String) -> Result<Value, String> {
    let cfg = ensure_config(&app, false)?;
    let rel = normalize_rel(&path, false)?;
    let new_name = validate_name(&name)?;
    let (parent, old_name) = match rel.rsplit_once('/') {
        Some((p, n)) => (p.to_string(), n.to_string()),
        None => (String::new(), rel.clone()),
    };
    if old_name == new_name {
        let remote = remote_path(&cfg, &rel)?;
        if let Some(meta) = stat_remote(&app, &cfg, &remote, false).await? {
            if let Some(entry) = meta_to_entry(&rel, &meta) {
                return Ok(entry);
            }
        }
    }
    let target = if parent.is_empty() {
        new_name.clone()
    } else {
        format!("{parent}/{new_name}")
    };
    let old_remote = remote_path(&cfg, &rel)?;
    let new_remote = remote_path(&cfg, &target)?;
    if stat_remote(&app, &cfg, &new_remote, false).await?.is_some() {
        return Err("已存在同名文件或文件夹".into());
    }
    let (dest, new_name_remote) = new_remote
        .rsplit_once('/')
        .ok_or_else(|| "目标路径无效".to_string())?;
    let move_list = json!([{
        "path": old_remote,
        "dest": dest,
        "newname": new_name_remote,
    }]);
    let form: Vec<(String, String)> = vec![
        ("async".into(), "0".into()),
        ("filelist".into(), move_list.to_string()),
    ];
    let payload = api_call_form(
        &app,
        "移动文件",
        &format!("{API_BASE}/rest/2.0/xpan/file"),
        vec![
            ("method".into(), "filemanager".into()),
            ("opera".into(), "move".into()),
        ],
        form,
    )
    .await?;
    check_ok("移动文件", &payload, &[])?;
    if let Some(info) = payload.get("info").and_then(|v| v.as_array()) {
        if let Some(first) = info.first() {
            if let Some(code) = errno_of(first) {
                if code != 0 {
                    return Err(api_error_message("移动文件", first));
                }
            }
        }
    }
    let entry = if let Some(meta) = stat_remote(&app, &cfg, &new_remote, false).await? {
        meta_to_entry(&target, &meta)
    } else {
        None
    };
    crate::music::music_sync_remote_rename(&app, &rel, &target, entry.as_ref());
    if let Some(entry) = entry {
        return Ok(entry);
    }
    Ok(json!({
        "path": target,
        "name": new_name,
        "isDir": false,
        "size": 0,
        "mtime": Value::Null,
        "updateTime": Value::Null,
    }))
}

#[tauri::command]
pub async fn baidu_delete(app: AppHandle, paths: Vec<String>) -> Result<Value, String> {
    let cfg = ensure_config(&app, false)?;
    if paths.is_empty() {
        return Err("请选择要删除的文件或文件夹".into());
    }
    let mut rels = Vec::new();
    let mut remotes = Vec::new();
    for path in &paths {
        let rel = normalize_rel(path, false)?;
        remotes.push(remote_path(&cfg, &rel)?);
        rels.push(rel);
    }
    let form: Vec<(String, String)> = vec![
        ("async".into(), "0".into()),
        ("filelist".into(), json!(remotes).to_string()),
    ];
    let payload = api_call_form(
        &app,
        "删除文件",
        &format!("{API_BASE}/rest/2.0/xpan/file"),
        vec![
            ("method".into(), "filemanager".into()),
            ("opera".into(), "delete".into()),
        ],
        form,
    )
    .await?;
    check_ok("删除文件", &payload, &NOT_FOUND_ERROR_CODES)?;
    if let Some(info) = payload.get("info").and_then(|v| v.as_array()) {
        for item in info {
            let code = errno_of(item).unwrap_or(0);
            if code != 0 && !NOT_FOUND_ERROR_CODES.contains(&code) {
                return Err(api_error_message("删除文件", item));
            }
        }
    }
    crate::music::music_forget_remote_paths(&app, &rels);
    Ok(json!({ "deleted": remotes.len() }))
}

#[tauri::command]
pub async fn baidu_upload_local_file(
    app: AppHandle,
    dir: String,
    local_path: String,
    overwrite: Option<bool>,
) -> Result<Value, String> {
    use crate::task_service::BackgroundTask;

    let cfg = ensure_config(&app, false)?;
    let parent = normalize_rel(&dir, true)?;
    let path = Path::new(&local_path);
    if !path.is_file() {
        return Err("待上传文件不存在".into());
    }
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| "无法获取文件名".to_string())?;
    let name = validate_name(&file_name)?;
    let target = if parent.is_empty() {
        name.clone()
    } else {
        format!("{parent}/{name}")
    };
    let remote = remote_path(&cfg, &target)?;
    let overwrite = overwrite.unwrap_or(false);
    if !overwrite && stat_remote(&app, &cfg, &remote, false).await?.is_some() {
        return Err(format!("已存在同名文件「{name}」，不允许重复上传，请修改文件名"));
    }
    let size = fs::metadata(path)
        .map_err(|e| format!("读取待上传文件失败：{e}"))?
        .len();
    let task = BackgroundTask::start("upload", &format!("上传 {name}"), "准备上传…", None).await;
    let result = save_file_remote_with_progress(&app, &cfg, &target, path, |received, total| {
        let percent = if total > 0 {
            Some(((received as f64 / total as f64) * 100.0).round().min(100.0) as u32)
        } else {
            None
        };
        let message = format!("已上传 {} / {}", received, total);
        !task.report(percent, message)
    })
    .await;
    if let Err(err) = result {
        task.finish(false, &err).await;
        return Err(err);
    }
    task.finish(true, "上传完成").await;
    crate::music::music_forget_remote_paths(&app, &[target.clone()]);
    let now = Local::now();
    Ok(json!({
        "path": target,
        "name": name,
        "isDir": false,
        "size": size,
        "mtime": now.timestamp_millis(),
        "updateTime": now.format("%Y-%m-%d %H:%M:%S").to_string(),
    }))
}

#[tauri::command]
pub async fn baidu_upload_bytes(
    app: AppHandle,
    dir: String,
    name: String,
    data_base64: String,
    overwrite: Option<bool>,
) -> Result<Value, String> {
    use crate::task_service::BackgroundTask;
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let cfg = ensure_config(&app, false)?;
    let parent = normalize_rel(&dir, true)?;
    let file_name = validate_name(&name)?;
    let target = if parent.is_empty() {
        file_name.clone()
    } else {
        format!("{parent}/{file_name}")
    };
    let remote = remote_path(&cfg, &target)?;
    let overwrite = overwrite.unwrap_or(false);
    if !overwrite && stat_remote(&app, &cfg, &remote, false).await?.is_some() {
        return Err(format!(
            "已存在同名文件「{file_name}」，不允许重复上传，请修改文件名"
        ));
    }
    let bytes = STANDARD
        .decode(data_base64.trim())
        .map_err(|_| "上传数据格式错误".to_string())?;
    let size = bytes.len();
    let task =
        BackgroundTask::start("upload", &format!("上传 {file_name}"), "准备上传…", None).await;
    let result = save_bytes_remote_with_progress(&app, &cfg, &target, &bytes, |received, total| {
        let percent = if total > 0 {
            Some(((received as f64 / total as f64) * 100.0).round().min(100.0) as u32)
        } else {
            None
        };
        let message = format!("已上传 {} / {}", received, total);
        !task.report(percent, message)
    })
    .await;
    if let Err(err) = result {
        task.finish(false, &err).await;
        return Err(err);
    }
    task.finish(true, "上传完成").await;
    crate::music::music_forget_remote_paths(&app, &[target.clone()]);
    let now = Local::now();
    Ok(json!({
        "path": target,
        "name": file_name,
        "isDir": false,
        "size": size,
        "mtime": now.timestamp_millis(),
        "updateTime": now.format("%Y-%m-%d %H:%M:%S").to_string(),
    }))
}

#[tauri::command]
pub async fn baidu_download_to_file(
    app: AppHandle,
    path: String,
    target_path: String,
) -> Result<Value, String> {
    use crate::task_service::BackgroundTask;

    let cfg = ensure_config(&app, false)?;
    let is_content_uri = target_path.starts_with("content://");
    let target = Path::new(&target_path);
    let part = if is_content_uri {
        // Android 保存对话框返回 content:// URI，先下载到应用临时目录再写入目标 URI。
        let dir = store::app_data_dir(&app)?.join("download-tmp");
        fs::create_dir_all(&dir).map_err(|e| format!("创建下载临时目录失败：{e}"))?;
        dir.join(format!("download-{}.part", uuid::Uuid::new_v4()))
    } else {
        if let Some(parent) = target.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| format!("创建下载目录失败：{e}"))?;
            }
        }
        let mut part_os = target.as_os_str().to_os_string();
        part_os.push(".part");
        PathBuf::from(part_os)
    };
    let file_label = path
        .rsplit('/')
        .next()
        .unwrap_or(path.as_str())
        .to_string();
    let task = BackgroundTask::start(
        "download",
        &format!("下载 {file_label}"),
        "准备下载…",
        None,
    )
    .await;
    let mut last_percent: Option<u32> = None;
    let result = download_remote_to_file_advanced(
        &app,
        &cfg,
        &path,
        &part,
        !is_content_uri,
        |received, total| {
            let percent = total
                .filter(|value| *value > 0)
                .map(|value| ((received as f64 / value as f64) * 100.0).round().min(100.0) as u32);
            last_percent = percent.or(last_percent);
            let message = match total {
                Some(value) if value > 0 => format!("已下载 {} / {}", received, value),
                _ => format!("已下载 {}", received),
            };
            !task.report(percent, message)
        },
    )
    .await;
    let size = match result {
        Ok(Some(size)) => size,
        Ok(None) => {
            let err = format!("百度网盘文件不存在：{path}");
            if is_content_uri {
                let _ = fs::remove_file(&part);
            }
            task.finish(false, &err).await;
            return Err(err);
        }
        Err(err) => {
            if is_content_uri {
                let _ = fs::remove_file(&part);
            }
            task.finish(false, &err).await;
            return Err(err);
        }
    };
    if is_content_uri {
        let copy_result = crate::task_service::copy_file_to_android_uri(&part, &target_path).await;
        let _ = fs::remove_file(&part);
        if let Err(err) = copy_result {
            task.finish(false, &err).await;
            return Err(err);
        }
    } else {
        if target.exists() {
            fs::remove_file(target).map_err(|e| format!("替换目标文件失败：{e}"))?;
        }
        fs::rename(&part, target).map_err(|e| format!("保存下载文件失败：{e}"))?;
        let actual = fs::metadata(target)
            .map_err(|e| format!("校验下载文件失败：{e}"))?
            .len();
        if actual != size {
            task.finish(false, "保存的下载文件大小不一致").await;
            return Err(format!("保存的下载文件大小不一致：{actual} != {size}"));
        }
    }
    task.finish(true, "下载完成").await;
    Ok(json!({
        "path": path,
        "target": target_path,
        "size": size,
    }))
}

// Keep Serialize import used by ConfigInput/Tauri command argument generation.
#[allow(dead_code)]
fn _assert_serialize<T: Serialize>() {}
