use chrono::{FixedOffset, Utc};
use serde_json::{Map, Value};
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const DEFAULT_APP_NAME: &str = "个人工作台";
pub const REMINDERS_SIDECAR: &str = ".db/提醒/reminders.json";
pub const PREVIOUS_REMINDERS_SIDECAR: &str = "工作台数据/提醒/reminders.json";
pub const LEGACY_REMINDERS_SIDECAR: &str = "提醒/.jt/reminders.json";
pub const AUTH_FILE_NAME: &str = "server-auth.json";

pub fn shanghai_now() -> chrono::DateTime<FixedOffset> {
    let offset = FixedOffset::east_opt(8 * 3600).expect("valid timezone offset");
    Utc::now().with_timezone(&offset)
}

pub fn log_line(level: &str, message: &str) {
    let now = shanghai_now().format("%Y-%m-%d %H:%M:%S");
    println!("{now} {level} [jt-server] {message}");
    let _ = std::io::stdout().flush();
}

#[macro_export]
macro_rules! log_info {
    ($($arg:tt)*) => { $crate::config::log_line("INFO", &format!($($arg)*)) };
}

#[macro_export]
macro_rules! log_warn {
    ($($arg:tt)*) => { $crate::config::log_line("WARNING", &format!($($arg)*)) };
}

pub fn read_json_file(path: &Path) -> Option<Value> {
    let raw = fs::read_to_string(path).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    serde_json::from_str(&raw).ok()
}

pub fn write_json_private(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let tmp = path.with_file_name(format!(
        "{}.{}.tmp",
        path.file_name().and_then(|v| v.to_str()).unwrap_or("data"),
        std::process::id()
    ));
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())? + "\n";
    {
        let mut file = fs::File::create(&tmp).map_err(|e| format!("写入临时文件失败：{e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        file.write_all(text.as_bytes())
            .map_err(|e| format!("写入文件失败：{e}"))?;
        file.sync_all().ok();
    }
    fs::rename(&tmp, path).map_err(|e| format!("保存文件失败：{e}"))
}

fn env_non_empty(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(raw) = env::var(name) {
            let value = raw.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn env_bool(names: &[&str]) -> Option<bool> {
    env_non_empty(names)
        .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

fn split_recipients(raw: &str) -> Vec<String> {
    raw.replace(';', ",")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub data_dir: PathBuf,
    pub config: Map<String, Value>,
    pub token_path: PathBuf,
    pub reminder_sidecar: String,
}

impl Settings {
    pub fn load(data_dir: Option<&Path>) -> Result<Self, String> {
        let base = data_dir
            .map(PathBuf::from)
            .or_else(|| env_non_empty(&["SYS_DATA_DIR", "WORKER_DATA_DIR"]).map(PathBuf::from))
            .unwrap_or_else(|| PathBuf::from("/data"));
        fs::create_dir_all(&base).map_err(|e| format!("创建数据目录失败：{e}"))?;
        let config_path = base.join("worker-config.json");
        let mut config = match read_json_file(&config_path) {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        apply_env(&mut config);
        if self::get_string_from(&config, "storage.baidu.app-name")
            .map(|s| s.trim().is_empty())
            .unwrap_or(true)
        {
            config.insert(
                "storage.baidu.app-name".into(),
                Value::String(DEFAULT_APP_NAME.into()),
            );
        }
        let reminder_sidecar =
            env_non_empty(&["REMINDER_SIDECAR"]).unwrap_or_else(|| REMINDERS_SIDECAR.to_string());
        Ok(Self {
            data_dir: base.clone(),
            config,
            token_path: base.join("baidu-token.json"),
            reminder_sidecar,
        })
    }

    pub fn config_path(&self) -> PathBuf {
        self.data_dir.join("worker-config.json")
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.config.get(key)
    }

    pub fn get_string(&self, key: &str) -> Option<String> {
        get_string_from(&self.config, key)
    }

    pub fn get_bool(&self, key: &str) -> Option<bool> {
        self.config.get(key).map(value_to_bool)
    }

    pub fn get_i64(&self, key: &str) -> Option<i64> {
        self.config.get(key).and_then(value_to_i64)
    }

    /// 合并更新 worker-config.json 中的指定键，保留其余无关配置。
    pub fn save_config_updates(&self, updates: &[(&str, Value)]) -> Result<(), String> {
        let path = self.config_path();
        let mut current = match read_json_file(&path) {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        for (key, value) in updates {
            current.insert((*key).to_string(), value.clone());
        }
        write_json_private(&path, &Value::Object(current))
    }
}

fn get_string_from(config: &Map<String, Value>, key: &str) -> Option<String> {
    match config.get(key)? {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => Some(other.to_string()),
    }
}

fn value_to_bool(value: &Value) -> bool {
    match value {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|v| v != 0.0).unwrap_or(false),
        Value::String(s) => matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        ),
        _ => false,
    }
}

fn value_to_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn apply_env(config: &mut Map<String, Value>) {
    let mappings: [(&str, &[&str]); 9] = [
        (
            "storage.baidu.app-key",
            &["BAIDU_APP_KEY", "SYS_FILE_BAIDU_APP_KEY"],
        ),
        (
            "storage.baidu.secret-key",
            &["BAIDU_SECRET_KEY", "SYS_FILE_BAIDU_SECRET_KEY"],
        ),
        (
            "storage.baidu.app-name",
            &["BAIDU_APP_NAME", "SYS_FILE_BAIDU_APP_NAME"],
        ),
        (
            "storage.baidu.cache-max-mb",
            &["BAIDU_CACHE_MAX_MB", "SYS_FILE_BAIDU_CACHE_MAX_MB"],
        ),
        ("email.provider", &["EMAIL_PROVIDER"]),
        ("email.username", &["SMTP_USERNAME", "EMAIL_USERNAME"]),
        ("email.password", &["SMTP_PASSWORD", "EMAIL_PASSWORD"]),
        ("email.from-name", &["SMTP_FROM_NAME", "EMAIL_FROM_NAME"]),
        ("email.default-to", &["SMTP_TO", "EMAIL_DEFAULT_TO"]),
    ];
    for (key, names) in mappings {
        if let Some(value) = env_non_empty(names) {
            if key == "email.default-to" {
                let items: Vec<Value> = split_recipients(&value)
                    .into_iter()
                    .map(Value::String)
                    .collect();
                config.insert(key.into(), Value::Array(items));
            } else if key == "storage.baidu.cache-max-mb" {
                if let Ok(port) = value.parse::<i64>() {
                    config.insert(key.into(), Value::from(port));
                }
            } else {
                config.insert(key.into(), Value::String(value));
            }
        }
    }
    // 自定义 SMTP 主机优先于旧 provider 配置。
    if let Some(host) = env_non_empty(&["SMTP_HOST"]) {
        let port = env_non_empty(&["SMTP_PORT"])
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(465);
        let ssl = env_bool(&["SMTP_SSL"]).unwrap_or(port == 465);
        let starttls = env_bool(&["SMTP_STARTTLS"]).unwrap_or(false);
        config.insert("email.host".into(), Value::String(host));
        config.insert("email.port".into(), Value::from(port));
        config.insert("email.ssl".into(), Value::Bool(ssl));
        config.insert("email.starttls".into(), Value::Bool(starttls));
    }
    // 配置文件里的 default-to 字符串也转为数组（与 Python 归一化一致）。
    if let Some(Value::String(raw)) = config.get("email.default-to") {
        let items: Vec<Value> = split_recipients(raw)
            .into_iter()
            .map(Value::String)
            .collect();
        config.insert("email.default-to".into(), Value::Array(items));
    }
    if config
        .get("email.username")
        .map(|v| !v.is_null())
        .unwrap_or(false)
        && config
            .get("email.password")
            .and_then(|v| v.as_str())
            .map(|s| s.is_empty())
            .unwrap_or(true)
    {
        if let Some(password) = env_non_empty(&["SMTP_PASSWORD"]) {
            config.insert("email.password".into(), Value::String(password));
        }
    }
}

pub fn generate_password() -> String {
    let mut bytes = [0u8; 24];
    getrandom::getrandom(&mut bytes).expect("generate random password");
    hex::encode(bytes)
}

pub fn read_stored_password(data_dir: &Path) -> Option<String> {
    let path = data_dir.join(AUTH_FILE_NAME);
    let value = read_json_file(&path)?;
    value
        .get("password")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn effective_password(data_dir: &Path) -> Result<String, String> {
    if let Some(value) = env_non_empty(&["JT_SERVER_PASSWORD"]) {
        return Ok(value);
    }
    if let Some(value) = read_stored_password(data_dir) {
        return Ok(value);
    }
    let password = generate_password();
    let now = shanghai_now().timestamp();
    let value = serde_json::json!({
        "password": password,
        "updatedAt": now,
    });
    write_json_private(&data_dir.join(AUTH_FILE_NAME), &value)?;
    Ok(password)
}

pub fn set_stored_password(data_dir: &Path, password: &str) -> Result<(), String> {
    let password = password.trim();
    if password.is_empty() {
        return Err("密码不能为空".into());
    }
    let value = serde_json::json!({
        "password": password,
        "updatedAt": shanghai_now().timestamp(),
    });
    write_json_private(&data_dir.join(AUTH_FILE_NAME), &value)
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 独立于进程内存，每次按当前文件/环境变量读取，便于 docker exec 修改后立即生效。
pub fn default_data_dir() -> PathBuf {
    env_non_empty(&["SYS_DATA_DIR", "WORKER_DATA_DIR"])
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/data"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_checks_same_bytes() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreT"));
        assert!(!constant_time_eq(b"secret", b"sec"));
    }

    #[test]
    fn stored_password_roundtrip_and_permissions() {
        let dir = std::env::temp_dir().join(format!("jt-server-auth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(read_stored_password(&dir).is_none());
        set_stored_password(&dir, "simple-pass").unwrap();
        assert_eq!(read_stored_password(&dir).as_deref(), Some("simple-pass"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join(AUTH_FILE_NAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn split_recipients_handles_commas_and_semicolons() {
        assert_eq!(
            split_recipients("a@example.com; b@example.com, c@example.com"),
            vec!["a@example.com", "b@example.com", "c@example.com"]
        );
    }
}
