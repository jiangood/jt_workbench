//! 客户端与服务端共用的百度网盘认证/错误处理逻辑。
//!
//! 这里只放与 Tauri、文件存储无关的纯逻辑；调用方负责持久化 token。

use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

pub const AUTH_BASE: &str = "https://openapi.baidu.com";
pub const API_BASE: &str = "https://pan.baidu.com";
pub const PCS_BASE: &str = "https://d.pcs.baidu.com";
pub const OAUTH_SCOPE: &str = "basic,netdisk";
pub const USER_AGENT: &str = "pan.baidu.com";
pub const TOKEN_REFRESH_MARGIN_SECONDS: f64 = 300.0;
pub const TOKEN_ERROR_CODES: [i64; 3] = [20016, 31045, -6];
pub const UNAUTHORIZED_ERROR_CODES: [i64; 3] = [20017, 110, 111];
pub const NOT_FOUND_ERROR_CODES: [i64; 3] = [-9, 12, 31066];

pub fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// 应用级百度配置（不含令牌）。
#[derive(Clone, Debug, Default)]
pub struct BaiduCredentials {
    pub app_key: String,
    pub secret_key: String,
    pub app_name: String,
}

impl BaiduCredentials {
    pub fn root_path(&self) -> String {
        format!("/apps/{}", self.app_name.trim_matches('/'))
    }

    pub fn missing_fields(&self) -> Vec<&'static str> {
        let mut missing = Vec::new();
        if self.app_key.trim().is_empty() {
            missing.push("百度 AppKey");
        }
        if self.secret_key.trim().is_empty() {
            missing.push("百度 SecretKey");
        }
        if self.app_name.trim().is_empty() {
            missing.push("百度产品名称");
        }
        missing
    }
}

/// 调用方存储格式无关的令牌快照（客户端/服务端各自转换为自己的持久化结构）。
#[derive(Clone, Debug, Default)]
pub struct TokenSnapshot {
    pub app_key: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: f64,
    pub scope: Option<String>,
    pub revoked: bool,
    pub updated_at: f64,
    pub authorized_paths: Option<Value>,
}

pub fn json_u64(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return Some(n);
    }
    if let Some(n) = value.as_i64() {
        return u64::try_from(n).ok();
    }
    value.as_str().and_then(|s| s.trim().parse::<u64>().ok())
}

pub fn oauth_error_of(payload: &Value) -> Option<String> {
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

pub fn errno_of(payload: &Value) -> Option<i64> {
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

pub fn is_token_failure(status: u16, payload: &Value) -> bool {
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

pub fn is_unauthorized(payload: &Value) -> bool {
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

pub fn api_error_message(what: &str, payload: &Value) -> String {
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

pub fn check_ok(what: &str, payload: &Value, allow: &[i64]) -> Result<(), String> {
    match errno_of(payload) {
        None => Ok(()),
        Some(0) => Ok(()),
        Some(code) if allow.contains(&code) => Ok(()),
        Some(_) => Err(api_error_message(what, payload)),
    }
}

pub fn fmt_status(status: u16) -> String {
    format!("HTTP {status}")
}

pub async fn response_json(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let payload = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, payload)
}

/// 由百度 OAuth 返回体构造令牌快照（保留旧 refresh_token / scope 等字段）。
pub fn build_token(
    creds: &BaiduCredentials,
    payload: &Value,
    previous: Option<&TokenSnapshot>,
) -> Result<TokenSnapshot, String> {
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
    Ok(TokenSnapshot {
        app_key: creds.app_key.clone(),
        access_token: access,
        refresh_token: refresh,
        expires_at: now + expires_in,
        scope,
        revoked: false,
        updated_at: now,
        authorized_paths,
    })
}

/// 刷新百度令牌。优先 openapi，失败后尝试 xpan/oauth/refreshtoken。
pub async fn refresh_token(
    client: &reqwest::Client,
    creds: &BaiduCredentials,
    previous: &TokenSnapshot,
) -> Result<TokenSnapshot, String> {
    let refresh_token = previous
        .refresh_token
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();
    if refresh_token.is_empty() {
        return Err("百度网盘授权已过期，请重新授权".into());
    }
    let resp = client
        .get(format!("{AUTH_BASE}/oauth/2.0/token"))
        .query(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token.as_str()),
            ("client_id", creds.app_key.as_str()),
            ("client_secret", creds.secret_key.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("百度网盘授权刷新失败：网络错误（{e}）"))?;
    let (mut status, mut payload) = response_json(resp).await;
    if status >= 400
        || payload
            .get("access_token")
            .and_then(|v| v.as_str())
            .is_none()
    {
        let body = json!({
            "client_id": creds.app_key,
            "client_secret": creds.secret_key,
            "refresh_token": refresh_token,
        });
        if let Ok(resp) = client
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
    if status >= 400
        || payload
            .get("access_token")
            .and_then(|v| v.as_str())
            .is_none()
    {
        let detail = oauth_error_of(&payload).unwrap_or_else(|| fmt_status(status));
        return Err(format!("百度网盘授权刷新失败：{detail}，请重新授权"));
    }
    build_token(creds, &payload, Some(previous))
}

#[derive(Clone, Debug)]
pub struct DeviceAuthStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_url: String,
    pub qrcode_url: Option<String>,
    pub auth_url: String,
    pub expires_in: u64,
    pub interval: u64,
}

pub fn device_auth_url(verification_url: &str, user_code: &str) -> String {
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

pub async fn start_device_auth(
    client: &reqwest::Client,
    app_key: &str,
) -> Result<DeviceAuthStart, String> {
    let resp = client
        .get(format!("{AUTH_BASE}/oauth/2.0/device/code"))
        .query(&[
            ("response_type", "device_code"),
            ("client_id", app_key),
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
    Ok(DeviceAuthStart {
        device_code,
        user_code,
        verification_url,
        qrcode_url,
        auth_url,
        expires_in,
        interval,
    })
}

#[derive(Clone, Debug)]
pub enum DeviceAuthPoll {
    Authorized(TokenSnapshot),
    Pending,
}

pub async fn poll_device_auth(
    client: &reqwest::Client,
    creds: &BaiduCredentials,
    device_code: &str,
) -> Result<DeviceAuthPoll, String> {
    let resp = client
        .get(format!("{AUTH_BASE}/oauth/2.0/token"))
        .query(&[
            ("grant_type", "device_token"),
            ("code", device_code),
            ("client_id", creds.app_key.as_str()),
            ("client_secret", creds.secret_key.as_str()),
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
        let token = build_token(creds, &payload, None)?;
        return Ok(DeviceAuthPoll::Authorized(token));
    }
    let err = oauth_error_of(&payload).unwrap_or_default();
    let lower = err.to_lowercase();
    let pending = err.is_empty()
        || lower.contains("pending")
        || lower.contains("slow")
        || lower.contains("wait")
        || lower.contains("未授权");
    if pending {
        return Ok(DeviceAuthPoll::Pending);
    }
    Err(format!("百度网盘授权失败：{err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_token_keeps_previous_fields() {
        let creds = BaiduCredentials {
            app_key: "k".into(),
            secret_key: "s".into(),
            app_name: "app".into(),
        };
        let prev = TokenSnapshot {
            refresh_token: Some("r1".into()),
            scope: Some("basic".into()),
            authorized_paths: Some(json!([])),
            ..Default::default()
        };
        let token = build_token(
            &creds,
            &json!({"access_token": "a2", "expires_in": 100}),
            Some(&prev),
        )
        .unwrap();
        assert_eq!(token.access_token, "a2");
        assert_eq!(token.refresh_token.as_deref(), Some("r1"));
        assert_eq!(token.scope.as_deref(), Some("basic"));
        assert!(token.authorized_paths.is_some());
    }

    #[test]
    fn error_classification_matches_legacy_rules() {
        assert!(is_token_failure(401, &json!({})));
        assert!(is_token_failure(200, &json!({"errno": -6})));
        assert!(is_unauthorized(&json!({"errno": 111})));
        assert_eq!(
            api_error_message("查询文件", &json!({"errno": -9, "errmsg": "not found"})),
            "百度网盘查询文件失败（错误码 -9）：not found"
        );
    }

    #[test]
    fn auth_url_appends_code_and_display() {
        let url = device_auth_url("https://openapi.baidu.com/device", "abcd");
        assert!(url.contains("display=mobile"));
        assert!(url.contains("code=abcd"));
    }
}
