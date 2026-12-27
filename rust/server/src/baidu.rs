use crate::config::{read_json_file, write_json_private, Settings};
use jt_baidu::{
    api_error_message, check_ok, errno_of, is_token_failure, is_unauthorized, json_u64,
    oauth_error_of, poll_device_auth, refresh_token, response_json, start_device_auth,
    BaiduCredentials, DeviceAuthPoll, TokenSnapshot, API_BASE, NOT_FOUND_ERROR_CODES,
    TOKEN_REFRESH_MARGIN_SECONDS, USER_AGENT,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use url::Url;

pub fn build_http_client() -> reqwest::Client {
    let certs: Vec<reqwest::Certificate> = webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|cert| reqwest::Certificate::from_der(cert.as_ref()).ok())
        .collect();
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .tls_certs_only(certs)
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(180))
        .build()
        .expect("build http client")
}

pub fn credentials(settings: &Settings) -> BaiduCredentials {
    BaiduCredentials {
        app_key: settings
            .get_string("storage.baidu.app-key")
            .unwrap_or_default()
            .trim()
            .to_string(),
        secret_key: settings
            .get_string("storage.baidu.secret-key")
            .unwrap_or_default()
            .trim()
            .to_string(),
        app_name: settings
            .get_string("storage.baidu.app-name")
            .unwrap_or_default()
            .trim()
            .trim_matches('/')
            .to_string(),
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct StoredToken {
    #[serde(default, alias = "appKey")]
    pub app_key: String,
    #[serde(default, alias = "accessToken")]
    pub access_token: String,
    #[serde(default, alias = "refreshToken")]
    pub refresh_token: Option<String>,
    #[serde(default, alias = "expiresAt")]
    pub expires_at: f64,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default, alias = "authorizedPaths")]
    pub authorized_paths: Value,
    #[serde(default)]
    pub revoked: bool,
    #[serde(default, alias = "updatedAt")]
    pub updated_at: f64,
}

impl StoredToken {
    fn to_snapshot(&self) -> TokenSnapshot {
        TokenSnapshot {
            app_key: self.app_key.clone(),
            access_token: self.access_token.clone(),
            refresh_token: self.refresh_token.clone(),
            expires_at: self.expires_at,
            scope: self.scope.clone(),
            revoked: self.revoked,
            updated_at: self.updated_at,
            authorized_paths: if self.authorized_paths.is_null() {
                None
            } else {
                Some(self.authorized_paths.clone())
            },
        }
    }

    fn from_snapshot(snapshot: TokenSnapshot) -> Self {
        Self {
            app_key: snapshot.app_key,
            access_token: snapshot.access_token,
            refresh_token: snapshot.refresh_token,
            expires_at: snapshot.expires_at,
            scope: snapshot.scope,
            authorized_paths: snapshot.authorized_paths.unwrap_or_else(|| json!([])),
            revoked: snapshot.revoked,
            updated_at: snapshot.updated_at,
        }
    }
}

fn env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub fn load_token(settings: &Settings) -> Option<StoredToken> {
    if let Some(value) = read_json_file(&settings.token_path) {
        if let Ok(token) = serde_json::from_value::<StoredToken>(value) {
            return Some(token);
        }
    }
    let access = env_non_empty("BAIDU_ACCESS_TOKEN");
    let refresh = env_non_empty("BAIDU_REFRESH_TOKEN");
    if access.is_none() && refresh.is_none() {
        return None;
    }
    Some(StoredToken {
        app_key: settings
            .get_string("storage.baidu.app-key")
            .unwrap_or_default(),
        access_token: access.unwrap_or_default(),
        refresh_token: refresh,
        expires_at: env_non_empty("BAIDU_TOKEN_EXPIRES_AT")
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(0.0),
        scope: None,
        authorized_paths: json!([]),
        revoked: false,
        updated_at: 0.0,
    })
}

pub fn save_token(settings: &Settings, token: &StoredToken) -> Result<(), String> {
    let value = serde_json::to_value(token).map_err(|e| e.to_string())?;
    write_json_private(&settings.token_path, &value)
}

fn normalize_object_name(name: &str) -> Result<String, String> {
    let mut text = name.trim();
    if let Some(rest) = text.strip_prefix("baidu:") {
        text = rest;
    }
    if text.is_empty() {
        return Err("对象名称不能为空".into());
    }
    if text.contains('\\') || text.contains('\0') {
        return Err("非法文件路径".into());
    }
    let text = text.trim_start_matches('/');
    let parts: Vec<&str> = text.split('/').collect();
    if parts.is_empty()
        || parts
            .iter()
            .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err("非法文件路径".into());
    }
    Ok(parts.join("/"))
}

fn remote_path(creds: &BaiduCredentials, key: &str) -> Result<String, String> {
    let name = normalize_object_name(key)?;
    Ok(format!("{}/{}", creds.root_path(), name))
}

pub fn token_status(settings: &Settings) -> Value {
    let creds = credentials(settings);
    let missing = creds.missing_fields();
    let token = load_token(settings);
    let now = jt_baidu::now_secs();
    let app_key_matches = token
        .as_ref()
        .map(|t| t.app_key.is_empty() || t.app_key == creds.app_key)
        .unwrap_or(false);
    let authorized = token
        .as_ref()
        .map(|t| {
            !t.revoked
                && app_key_matches
                && (!t.access_token.trim().is_empty()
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
    json!({
        "configured": missing.is_empty(),
        "missing": missing,
        "appKey": creds.app_key,
        "hasSecretKey": !creds.secret_key.is_empty(),
        "appName": creds.app_name,
        "rootPath": if creds.app_name.is_empty() { Value::Null } else { json!(creds.root_path()) },
        "authorized": authorized,
        "expiresAt": expires_at,
        "expired": expired,
        "scope": token.as_ref().filter(|_| authorized).and_then(|t| t.scope.clone()),
        "lastError": Value::Null,
    })
}

pub struct BaiduRemote {
    data_dir: PathBuf,
    client: reqwest::Client,
    token_lock: tokio::sync::Mutex<()>,
}

impl BaiduRemote {
    pub fn new(data_dir: PathBuf, client: reqwest::Client) -> Self {
        Self {
            data_dir,
            client,
            token_lock: tokio::sync::Mutex::new(()),
        }
    }

    fn load_settings(&self) -> Result<Settings, String> {
        Settings::load(Some(&self.data_dir))
    }

    pub async fn access_token(&self, force: bool) -> Result<String, String> {
        let settings = self.load_settings()?;
        let creds = credentials(&settings);
        let missing = creds.missing_fields();
        if !missing.is_empty() {
            return Err(format!(
                "百度网盘配置不完整，请先设置：{}",
                missing.join("、")
            ));
        }
        let _guard = self.token_lock.lock().await;
        let mut token = load_token(&settings)
            .ok_or_else(|| "百度网盘尚未授权，请先完成设备码授权".to_string())?;
        if token.revoked {
            return Err("百度网盘授权已失效，请重新授权".into());
        }
        if !token.app_key.is_empty() && token.app_key != creds.app_key {
            return Err("百度网盘授权与应用配置不匹配，请重新授权".into());
        }
        if token.access_token.trim().is_empty()
            && token
                .refresh_token
                .as_deref()
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
        {
            return Err("百度网盘尚未授权，请重新授权".into());
        }
        let now = jt_baidu::now_secs();
        let need_refresh = force
            || token.access_token.trim().is_empty()
            || token.expires_at <= now + TOKEN_REFRESH_MARGIN_SECONDS;
        if need_refresh {
            let previous = token.to_snapshot();
            let next = refresh_token(&self.client, &creds, &previous).await?;
            token = StoredToken::from_snapshot(next);
            save_token(&settings, &token)?;
        }
        Ok(token.access_token)
    }

    async fn api_form(
        &self,
        what: &str,
        url: &str,
        params: Vec<(String, String)>,
        form: Vec<(String, String)>,
    ) -> Result<Value, String> {
        for attempt in 0..2 {
            let token = self.access_token(attempt > 0).await?;
            let mut query = params.clone();
            query.push(("access_token".into(), token));
            let resp = self
                .client
                .post(url)
                .query(&query)
                .form(&form)
                .send()
                .await
                .map_err(|e| format!("百度网盘{what}失败：网络错误（{e}）"))?;
            let (status, payload) = response_json(resp).await;
            let payload = if payload.is_null() {
                json!({})
            } else {
                payload
            };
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

    pub async fn stat(&self, object_key: &str, dlink: bool) -> Result<Option<Value>, String> {
        let settings = self.load_settings()?;
        let creds = credentials(&settings);
        let remote = remote_path(&creds, object_key)?;
        let mut form = vec![("target".to_string(), json!([remote]).to_string())];
        if dlink {
            form.push(("dlink".into(), "1".into()));
        }
        let payload = self
            .api_form(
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
            if code != 0 {
                return Err(api_error_message("查询文件", &payload));
            }
        }
        check_ok("查询文件", &payload, &[])?;
        let info = payload.get("info").or_else(|| payload.get("list"));
        let item = match info {
            Some(Value::Array(arr)) => arr.first().cloned(),
            Some(Value::Object(_)) => info.cloned(),
            _ => None,
        };
        let Some(item) = item else {
            return Ok(None);
        };
        if let Some(code) = errno_of(&item) {
            if NOT_FOUND_ERROR_CODES.contains(&code) {
                return Ok(None);
            }
            if code != 0 {
                return Err(api_error_message("查询文件", &item));
            }
        }
        if item.is_object() {
            Ok(Some(item))
        } else {
            Ok(None)
        }
    }

    pub async fn read_bytes(&self, object_key: &str) -> Result<Option<Vec<u8>>, String> {
        let Some(meta) = self.stat(object_key, true).await? else {
            return Ok(None);
        };
        let dlink = meta
            .get("dlink")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if dlink.is_empty() {
            return Err(format!("百度网盘未返回下载地址：{object_key}"));
        }
        let expected = meta.get("size").and_then(json_u64);
        for attempt in 0..2 {
            let token = self.access_token(attempt > 0).await?;
            let mut url = Url::parse(&dlink).map_err(|e| format!("下载地址无效：{e}"))?;
            let has_token = url.query_pairs().any(|(key, _)| key == "access_token");
            if !has_token {
                url.query_pairs_mut().append_pair("access_token", &token);
            }
            let resp = self
                .client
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
}

/// 服务端 CLI 设备码授权（首次部署或 refreshToken 失效后使用）。
pub async fn device_auth_cli(data_dir: PathBuf) -> Result<(), String> {
    let settings = Settings::load(Some(&data_dir))?;
    let creds = credentials(&settings);
    let missing = creds.missing_fields();
    if !missing.is_empty() {
        return Err(format!(
            "百度网盘配置不完整，请先设置环境变量或配置文件：{}",
            missing.join("、")
        ));
    }
    let client = build_http_client();
    let start = start_device_auth(&client, &creds.app_key).await?;
    println!("请在浏览器或百度 App 中打开以下地址完成授权：");
    println!("  {}", start.auth_url);
    if let Some(qr) = start.qrcode_url.as_deref() {
        println!("二维码：{qr}");
    }
    println!(
        "用户码：{}（{} 秒内有效）",
        start.user_code, start.expires_in
    );
    let deadline = tokio::time::Instant::now() + Duration::from_secs(start.expires_in);
    loop {
        tokio::time::sleep(Duration::from_secs(start.interval.max(3))).await;
        if tokio::time::Instant::now() >= deadline {
            return Err("授权已过期，请重新执行 auth".into());
        }
        match poll_device_auth(&client, &creds, &start.device_code).await? {
            DeviceAuthPoll::Authorized(snapshot) => {
                let token = StoredToken::from_snapshot(snapshot);
                save_token(&settings, &token)?;
                println!(
                    "百度网盘授权成功，令牌已保存到 {}",
                    settings.token_path.display()
                );
                return Ok(());
            }
            DeviceAuthPoll::Pending => continue,
        }
    }
}
