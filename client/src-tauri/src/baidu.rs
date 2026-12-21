use crate::store::{self, AppConfig, TokenData};
use chrono::{Local, TimeZone};
use md5::{Digest, Md5};
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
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
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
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

fn missing_fields(cfg: &AppConfig, need_redirect: bool) -> Vec<&'static str> {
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
    if need_redirect && cfg.redirect_uri.trim().is_empty() {
        missing.push("授权回调地址");
    }
    missing
}

fn ensure_config(app: &AppHandle, need_redirect: bool) -> Result<AppConfig, String> {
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
        "redirectUri": cfg.redirect_uri,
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
pub fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅支持打开 http/https 链接".into());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("打开浏览器失败：{e}"))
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

fn normalize_rel(input: &str, allow_empty: bool) -> Result<String, String> {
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

fn validate_name(name: &str) -> Result<String, String> {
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

fn remote_path(cfg: &AppConfig, rel: &str) -> Result<String, String> {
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

fn build_auth_url(cfg: &AppConfig, state: &str) -> Result<String, String> {
    let mut url = Url::parse(&format!("{AUTH_BASE}/oauth/2.0/authorize"))
        .map_err(|e| format!("生成授权地址失败：{e}"))?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &cfg.app_key)
        .append_pair("redirect_uri", &cfg.redirect_uri)
        .append_pair("scope", OAUTH_SCOPE)
        .append_pair("state", state);
    Ok(url.to_string())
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
    let body = json!({
        "client_id": cfg.app_key,
        "client_secret": cfg.secret_key,
        "refresh_token": refresh_token,
    });
    let resp = http_client()
        .post(format!("{API_BASE}/xpan/oauth/refreshtoken"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("百度网盘授权刷新失败：网络错误（{e}）"))?;
    let (mut status, mut payload) = response_json(resp).await;
    if status == 404 || status == 405 {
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
        let (s, p) = response_json(resp).await;
        status = s;
        payload = p;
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

async fn exchange_code(app: &AppHandle, cfg: &AppConfig, code: &str) -> Result<(), String> {
    let resp = http_client()
        .get(format!("{AUTH_BASE}/oauth/2.0/token"))
        .query(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("client_id", cfg.app_key.as_str()),
            ("client_secret", cfg.secret_key.as_str()),
            ("redirect_uri", cfg.redirect_uri.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("百度网盘授权失败：网络错误（{e}）"))?;
    let (status, payload) = response_json(resp).await;
    if status >= 400 || payload.get("access_token").and_then(|v| v.as_str()).is_none() {
        let detail = oauth_error_of(&payload).unwrap_or_else(|| fmt_status(status));
        return Err(format!("百度网盘授权失败：{detail}"));
    }
    let token = build_token(cfg, &payload, None)?;
    store::save_token(app, &token)
}

fn looks_loopback(redirect_uri: &str) -> bool {
    Url::parse(redirect_uri)
        .ok()
        .map(|url| {
            url.scheme() == "http"
                && matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
        })
        .unwrap_or(false)
}

fn write_http_response(stream: &mut TcpStream, status: u16, body: &str) {
    let reason = if status == 200 { "OK" } else { "ERROR" };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.as_bytes().len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn capture_oauth_code(
    app: &AppHandle,
    redirect_uri: &str,
    expected_state: &str,
    auth_url: &str,
) -> Result<String, String> {
    let url = Url::parse(redirect_uri).map_err(|e| format!("授权回调地址无效：{e}"))?;
    if url.scheme() != "http" {
        return Err("本机回调授权需要 http://127.0.0.1:<端口>/callback 形式的回调地址".into());
    }
    let host = url.host_str().unwrap_or("");
    if host != "127.0.0.1" && host != "localhost" {
        return Err("授权回调地址不是本机地址，请使用手动授权".into());
    }
    let port = url.port().unwrap_or(80);
    let listener = TcpListener::bind(("127.0.0.1", port))
        .map_err(|e| format!("监听本机回调端口 {port} 失败：{e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("设置回调监听失败：{e}"))?;
    app.opener()
        .open_url(auth_url, None::<&str>)
        .map_err(|e| format!("打开系统浏览器失败：{e}"))?;

    let deadline = Instant::now() + Duration::from_secs(180);
    loop {
        if Instant::now() > deadline {
            return Err("等待百度授权超时，请重新发起授权".into());
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]);
                let target = request
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                let parse_url = Url::parse(&format!("http://127.0.0.1:{port}{target}")).ok();
                let mut code: Option<String> = None;
                let mut state: Option<String> = None;
                let mut oauth_error: Option<String> = None;
                let mut oauth_desc: Option<String> = None;
                if let Some(parsed) = parse_url {
                    for (key, value) in parsed.query_pairs() {
                        match key.as_ref() {
                            "code" => code = Some(value.into_owned()),
                            "state" => state = Some(value.into_owned()),
                            "error" => oauth_error = Some(value.into_owned()),
                            "error_description" => oauth_desc = Some(value.into_owned()),
                            _ => {}
                        }
                    }
                }
                if let Some(err) = oauth_error {
                    let message = oauth_desc.unwrap_or(err);
                    write_http_response(
                        &mut stream,
                        400,
                        "<h3>百度授权失败</h3><p>请回到工作台查看错误信息。</p>",
                    );
                    return Err(format!("百度授权失败：{message}"));
                }
                if let Some(value) = code {
                    if let Some(callback_state) = state {
                        if callback_state != expected_state {
                            write_http_response(
                                &mut stream,
                                400,
                                "<h3>授权校验失败</h3><p>state 不匹配，请重新授权。</p>",
                            );
                            return Err("授权回调 state 不匹配，请重新发起授权".into());
                        }
                    }
                    write_http_response(
                        &mut stream,
                        200,
                        "<h3>百度网盘授权成功</h3><p>可以关闭此页面并返回工作台。</p>",
                    );
                    return Ok(value);
                }
                write_http_response(&mut stream, 404, "<h3>Not Found</h3>");
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(60));
            }
            Err(err) => return Err(format!("本机回调监听失败：{err}")),
        }
    }
}

#[tauri::command]
pub async fn baidu_oauth_login(app: AppHandle) -> Result<Value, String> {
    let cfg = ensure_config(&app, true)?;
    let state = uuid::Uuid::new_v4().simple().to_string();
    let auth_url = build_auth_url(&cfg, &state)?;
    let local_callback = cfg!(not(target_os = "android")) && looks_loopback(&cfg.redirect_uri);
    if !local_callback {
        return Ok(json!({
            "needsManual": true,
            "authUrl": auth_url,
            "state": state,
        }));
    }
    let redirect = cfg.redirect_uri.clone();
    let expected = state.clone();
    let auth_url_clone = auth_url.clone();
    let app_for_capture = app.clone();
    let code = tauri::async_runtime::spawn_blocking(move || {
        capture_oauth_code(&app_for_capture, &redirect, &expected, &auth_url_clone)
    })
    .await
    .map_err(|e| format!("授权线程失败：{e}"))??;
    exchange_code(&app, &cfg, &code).await?;
    let mut status = status_value(&app)?;
    status["needsManual"] = json!(false);
    Ok(status)
}

fn extract_code(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        if let Ok(url) = Url::parse(trimmed) {
            for (key, value) in url.query_pairs() {
                if key == "code" && !value.trim().is_empty() {
                    return value.into_owned();
                }
            }
        }
    }
    if trimmed.contains("code=") {
        let synthetic = if trimmed.starts_with('?') {
            format!("http://localhost/{trimmed}")
        } else {
            format!("http://localhost/?{trimmed}")
        };
        if let Ok(url) = Url::parse(&synthetic) {
            for (key, value) in url.query_pairs() {
                if key == "code" && !value.trim().is_empty() {
                    return value.into_owned();
                }
            }
        }
    }
    trimmed.to_string()
}

#[tauri::command]
pub async fn baidu_oauth_exchange_code(app: AppHandle, code_or_url: String) -> Result<Value, String> {
    let code = extract_code(&code_or_url);
    if code.is_empty() {
        return Err("请输入授权码或完整回调地址".into());
    }
    let cfg = ensure_config(&app, true)?;
    exchange_code(&app, &cfg, &code).await?;
    let mut status = status_value(&app)?;
    status["needsManual"] = json!(true);
    Ok(status)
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

async fn stat_remote(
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

async fn save_bytes_remote(
    app: &AppHandle,
    cfg: &AppConfig,
    rel: &str,
    bytes: &[u8],
) -> Result<(), String> {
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
    let pre_form: Vec<(String, String)> = vec![
        ("path".to_string(), remote.clone()),
        ("size".into(), bytes.len().to_string()),
        ("isdir".into(), "0".into()),
        ("block_list".into(), block_list.clone()),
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
        _ => (0..blocks.len()).collect(),
    };
    if !needed.is_empty() {
        let upload_base = locate_upload(app, &remote, &upload_id).await?;
        for index in needed {
            if index >= blocks.len() {
                return Err("百度网盘预上传返回的分片序号异常".into());
            }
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
        }
    }
    let create_form: Vec<(String, String)> = vec![
        ("path".to_string(), remote.clone()),
        ("size".into(), bytes.len().to_string()),
        ("isdir".into(), "0".into()),
        ("block_list".into(), block_list),
        ("uploadid".into(), upload_id),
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

async fn read_bytes_remote(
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
    if let Some(meta) = stat_remote(&app, &cfg, &new_remote, false).await? {
        if let Some(entry) = meta_to_entry(&target, &meta) {
            return Ok(entry);
        }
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
    let mut remotes = Vec::new();
    for path in &paths {
        remotes.push(remote_path(&cfg, path)?);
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
    Ok(json!({ "deleted": remotes.len() }))
}

#[tauri::command]
pub async fn baidu_upload_local_file(
    app: AppHandle,
    dir: String,
    local_path: String,
    overwrite: Option<bool>,
) -> Result<Value, String> {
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
    let bytes = fs::read(path).map_err(|e| format!("读取待上传文件失败：{e}"))?;
    save_bytes_remote(&app, &cfg, &target, &bytes).await?;
    let now = Local::now();
    Ok(json!({
        "path": target,
        "name": name,
        "isDir": false,
        "size": bytes.len(),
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
    let cfg = ensure_config(&app, false)?;
    let Some(bytes) = read_bytes_remote(&app, &cfg, &path).await? else {
        return Err(format!("百度网盘文件不存在：{path}"));
    };
    let target = Path::new(&target_path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建下载目录失败：{e}"))?;
    }
    fs::write(target, &bytes).map_err(|e| format!("保存下载文件失败：{e}"))?;
    Ok(json!({
        "path": path,
        "target": target_path,
        "size": bytes.len(),
    }))
}

// Keep Serialize import used by ConfigInput/Tauri command argument generation.
#[allow(dead_code)]
fn _assert_serialize<T: Serialize>() {}
