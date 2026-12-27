use crate::config::Settings;
use lettre::message::header::ContentType;
use lettre::message::Mailbox;
use lettre::transport::smtp::authentication::Credentials;
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use serde_json::Value;

#[derive(Clone, Debug)]
struct Provider {
    host: &'static str,
    port: u16,
    ssl: bool,
    starttls: bool,
}

fn provider_by_code(code: &str) -> Option<Provider> {
    let (host, port, ssl, starttls) = match code {
        "qq" => ("smtp.qq.com", 465, true, false),
        "exmail" => ("smtp.exmail.qq.com", 465, true, false),
        "163" => ("smtp.163.com", 465, true, false),
        "126" => ("smtp.126.com", 465, true, false),
        "outlook" => ("smtp.office365.com", 587, false, true),
        "gmail" => ("smtp.gmail.com", 587, false, true),
        "aliyun" => ("smtp.qiye.aliyun.com", 465, true, false),
        _ => return None,
    };
    Some(Provider {
        host,
        port,
        ssl,
        starttls,
    })
}

#[derive(Clone, Debug)]
pub struct MailConfig {
    pub host: String,
    pub port: u16,
    pub ssl: bool,
    pub starttls: bool,
    pub username: String,
    pub password: String,
    pub from_name: Option<String>,
    pub default_to: Vec<String>,
    pub proxy: Option<String>,
}

fn recipients(settings: &Settings) -> Vec<String> {
    match settings.get("email.default-to") {
        Some(Value::String(raw)) => raw
            .replace(';', ",")
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s.trim().to_string()),
                Value::Null => None,
                other => Some(other.to_string()),
            })
            .filter(|s| !s.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

pub fn build_mail_config(settings: &Settings) -> Result<MailConfig, String> {
    let username = settings
        .get_string("email.username")
        .unwrap_or_default()
        .trim()
        .to_string();
    let password = settings
        .get_string("email.password")
        .unwrap_or_default()
        .trim()
        .to_string();
    if username.is_empty() {
        return Err("未配置发件邮箱（SMTP_USERNAME / email.username）".into());
    }
    if password.is_empty() {
        return Err("未配置邮箱授权码（SMTP_PASSWORD / email.password）".into());
    }
    let host = settings
        .get_string("email.host")
        .unwrap_or_default()
        .trim()
        .to_string();
    let (host, port, ssl, starttls) = if !host.is_empty() {
        let port = settings
            .get_i64("email.port")
            .filter(|p| *p > 0)
            .and_then(|p| u16::try_from(p).ok())
            .unwrap_or(465);
        let ssl = settings.get_bool("email.ssl").unwrap_or(port == 465);
        let starttls = settings.get_bool("email.starttls").unwrap_or(false);
        (host, port, ssl, starttls)
    } else {
        let code = settings
            .get_string("email.provider")
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        let provider = provider_by_code(&code)
            .ok_or_else(|| "未配置邮箱类型（SMTP_HOST 或 email.provider）".to_string())?;
        (
            provider.host.to_string(),
            provider.port,
            provider.ssl,
            provider.starttls,
        )
    };
    let from_name = settings
        .get_string("email.from-name")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let proxy = settings
        .get_string("email.proxy")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(MailConfig {
        host,
        port,
        ssl,
        starttls,
        username,
        password,
        from_name,
        default_to: recipients(settings),
        proxy,
    })
}

pub fn is_mail_configured(settings: &Settings) -> bool {
    match build_mail_config(settings) {
        Ok(cfg) => !(cfg.default_to.is_empty() && cfg.username.is_empty()),
        Err(_) => false,
    }
}

pub async fn send_mail(
    settings: &Settings,
    subject: &str,
    html: &str,
    to: Option<Vec<String>>,
) -> Result<(), String> {
    let cfg = build_mail_config(settings)?;
    let explicit = to.unwrap_or_default();
    let explicit: Vec<String> = explicit
        .into_iter()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .collect();
    let recipients = if !explicit.is_empty() {
        explicit
    } else if !cfg.default_to.is_empty() {
        cfg.default_to.clone()
    } else {
        vec![cfg.username.clone()]
    };
    if subject.trim().is_empty() {
        return Err("邮件主题不能为空".into());
    }
    if html.trim().is_empty() {
        return Err("邮件内容不能为空".into());
    }
    let from_address: lettre::Address = cfg
        .username
        .parse()
        .map_err(|e| format!("发件邮箱格式错误：{e}"))?;
    let from = Mailbox::new(cfg.from_name.clone(), from_address);
    let mut builder = Message::builder().from(from).subject(subject);
    for recipient in &recipients {
        let mailbox: Mailbox = recipient
            .parse()
            .map_err(|e| format!("收件人格式错误（{recipient}）：{e}"))?;
        builder = builder.to(mailbox);
    }
    let email = builder
        .header(ContentType::TEXT_HTML)
        .body(html.to_string())
        .map_err(|e| format!("构造邮件失败：{e}"))?;
    if let Some(proxy) = cfg.proxy.as_deref() {
        return Err(format!(
            "邮件代理配置（email.proxy={proxy}）暂不支持，请使用直连 SMTP"
        ));
    }
    let credentials = Credentials::new(cfg.username.clone(), cfg.password.clone());
    let mailer = if cfg.ssl {
        AsyncSmtpTransport::<Tokio1Executor>::relay(&cfg.host)
            .map_err(|e| format!("邮件发送失败：{e}"))?
            .port(cfg.port)
            .credentials(credentials)
            .build()
    } else if cfg.starttls {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&cfg.host)
            .map_err(|e| format!("邮件发送失败：{e}"))?
            .port(cfg.port)
            .credentials(credentials)
            .build()
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&cfg.host)
            .port(cfg.port)
            .credentials(credentials)
            .build()
    };
    mailer
        .send(email)
        .await
        .map_err(|e| format!("邮件发送失败：{e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Map};
    use std::path::PathBuf;

    fn settings_with(entries: &[(&str, Value)]) -> Settings {
        let mut config = Map::new();
        for (k, v) in entries {
            config.insert((*k).to_string(), v.clone());
        }
        Settings {
            data_dir: PathBuf::from("/tmp"),
            config,
            token_path: PathBuf::from("/tmp/baidu-token.json"),
            reminder_sidecar: ".db/提醒/reminders.json".into(),
        }
    }

    #[test]
    fn provider_defaults_match_legacy_list() {
        let cfg = settings_with(&[
            ("email.provider", json!("qq")),
            ("email.username", json!("u@qq.com")),
            ("email.password", json!("pw")),
            ("email.default-to", json!(["to@example.com"])),
        ]);
        let mail = build_mail_config(&cfg).unwrap();
        assert_eq!(mail.host, "smtp.qq.com");
        assert_eq!(mail.port, 465);
        assert!(mail.ssl);
        assert!(!mail.starttls);
        assert_eq!(mail.default_to, vec!["to@example.com"]);
        assert!(is_mail_configured(&cfg));
    }

    #[test]
    fn custom_host_overrides_provider_and_parses_flags() {
        let cfg = settings_with(&[
            ("email.host", json!("smtp.example.com")),
            ("email.port", json!("587")),
            ("email.ssl", json!(false)),
            ("email.starttls", json!(true)),
            ("email.username", json!("u@example.com")),
            ("email.password", json!("pw")),
            ("email.from-name", json!("JT")),
            ("email.default-to", json!("a@example.com; b@example.com")),
        ]);
        let mail = build_mail_config(&cfg).unwrap();
        assert_eq!(mail.host, "smtp.example.com");
        assert_eq!(mail.port, 587);
        assert!(!mail.ssl);
        assert!(mail.starttls);
        assert_eq!(mail.from_name.as_deref(), Some("JT"));
        assert_eq!(mail.default_to.len(), 2);
    }

    #[test]
    fn missing_mail_credentials_reported() {
        let cfg = settings_with(&[("email.provider", json!("qq"))]);
        assert!(build_mail_config(&cfg).unwrap_err().contains("发件邮箱"));
        assert!(!is_mail_configured(&cfg));
    }
}
