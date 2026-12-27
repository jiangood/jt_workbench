mod baidu;
mod config;
mod http;
mod mail;
mod reminder;

use crate::baidu::{build_http_client, BaiduRemote};
use crate::config::{
    default_data_dir, effective_password, generate_password, read_stored_password,
    set_stored_password, shanghai_now, Settings,
};
use chrono::Timelike;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

#[tokio::main]
async fn main() {
    let code = run().await;
    std::process::exit(code);
}

async fn run() -> i32 {
    let mut data_dir: Option<PathBuf> = None;
    let mut positional: Vec<String> = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--data-dir" {
            if let Some(value) = args.next() {
                data_dir = Some(PathBuf::from(value));
            }
        } else if let Some(value) = arg.strip_prefix("--data-dir=") {
            data_dir = Some(PathBuf::from(value));
        } else if arg == "--log-level" {
            let _ = args.next();
        } else {
            positional.push(arg);
        }
    }
    let base = data_dir.unwrap_or_else(default_data_dir);
    let command = positional.first().map(String::as_str).unwrap_or("run");
    let rest: Vec<String> = positional.iter().skip(1).cloned().collect();
    match command {
        "run" => match run_server(base).await {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("启动失败：{err}");
                1
            }
        },
        "status" => match cmd_status(&base) {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("{err}");
                1
            }
        },
        "run-once" => match cmd_run_once(&base, rest.first().map(String::as_str)).await {
            Ok(()) => 0,
            Err((code, err)) => {
                eprintln!("{err}");
                code
            }
        },
        "auth" => match baidu::device_auth_cli(base).await {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("{err}");
                1
            }
        },
        "send-test-mail" => match cmd_send_test_mail(&base).await {
            Ok(()) => {
                println!("测试邮件已发送");
                0
            }
            Err(err) => {
                eprintln!("测试邮件发送失败：{err}");
                1
            }
        },
        "password" => cmd_password(&base, &rest),
        "config" => cmd_config(&base, &rest),
        "migrate" => {
            println!(
                "无需迁移：直接复用 {} 下的 worker-config.json、baidu-token.json、reminder-state.json；旧 open-admin.db 保持只读不动。",
                base.display()
            );
            0
        }
        "help" | "--help" | "-h" => {
            print_help();
            0
        }
        other => {
            eprintln!("未知命令：{other}");
            print_help();
            2
        }
    }
}

fn print_help() {
    println!(
        "jt-server {}\n\n用法：jt-server [--data-dir /data] <命令>\n\n命令：\n  run                               常驻运行（HTTP 配置中心 + 提醒邮件定时任务）\n  status                            输出配置/授权/任务状态\n  run-once <reminderScan|reminder>  立即执行一次提醒扫描\n  auth                              百度网盘设备码授权\n  send-test-mail                    发送测试提醒邮件\n  password [show|reset|set <密码>]  查看/重置服务端访问密码\n  config show                       查看非敏感配置摘要\n  config set-baidu --app-key K --secret-key S --app-name N\n                                    更新 worker-config.json 中的百度配置\n  migrate                           输出迁移说明（直接复用旧 /data 文件）\n",
        env!("CARGO_PKG_VERSION")
    );
}

fn cmd_status(base: &PathBuf) -> Result<(), String> {
    let settings = Settings::load(Some(base))?;
    let data = json!({
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": settings.data_dir,
        "configPath": settings.config_path(),
        "tokenPath": settings.token_path,
        "baidu": crate::baidu::token_status(&settings),
        "reminder": crate::reminder::reminder_status(&settings),
        "auth": {
            "passwordConfigured": read_stored_password(base).is_some()
                || std::env::var("JT_SERVER_PASSWORD").map(|v| !v.trim().is_empty()).unwrap_or(false),
            "passwordFromEnv": std::env::var("JT_SERVER_PASSWORD").map(|v| !v.trim().is_empty()).unwrap_or(false),
        },
    });
    println!(
        "{}",
        serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?
    );
    Ok(())
}

async fn cmd_run_once(base: &PathBuf, job: Option<&str>) -> Result<(), (i32, String)> {
    let job = job.unwrap_or("reminderScan");
    let normalized = job.trim().to_lowercase();
    if !matches!(
        normalized.as_str(),
        "reminderscan" | "reminder" | "reminder-scan"
    ) {
        return Err((2, format!("未知任务：{job}，可用任务：reminderScan")));
    }
    let settings = Settings::load(Some(base)).map_err(|e| (1, e))?;
    let client = build_http_client();
    let baidu = BaiduRemote::new(base.clone(), client);
    let message = reminder::scan(&settings, &baidu).await;
    println!("{message}");
    Ok(())
}

async fn cmd_send_test_mail(base: &PathBuf) -> Result<(), String> {
    let settings = Settings::load(Some(base))?;
    reminder::send_test_mail(&settings).await
}

fn cmd_password(base: &PathBuf, rest: &[String]) -> i32 {
    let action = rest.first().map(String::as_str).unwrap_or("show");
    match action {
        "show" => match effective_password(base) {
            Ok(password) => {
                println!("{password}");
                0
            }
            Err(err) => {
                eprintln!("{err}");
                1
            }
        },
        "reset" => {
            let password = generate_password();
            match set_stored_password(base, &password) {
                Ok(()) => {
                    println!("{password}");
                    if std::env::var("JT_SERVER_PASSWORD")
                        .map(|v| !v.trim().is_empty())
                        .unwrap_or(false)
                    {
                        eprintln!("注意：环境变量 JT_SERVER_PASSWORD 当前优先生效，重启后仍会使用环境变量中的密码。");
                    }
                    0
                }
                Err(err) => {
                    eprintln!("{err}");
                    1
                }
            }
        }
        "set" => {
            let Some(password) = rest.get(1) else {
                eprintln!("用法：jt-server password set <密码>");
                return 2;
            };
            match set_stored_password(base, password) {
                Ok(()) => {
                    println!("服务端访问密码已更新");
                    if std::env::var("JT_SERVER_PASSWORD")
                        .map(|v| !v.trim().is_empty())
                        .unwrap_or(false)
                    {
                        eprintln!("注意：环境变量 JT_SERVER_PASSWORD 当前优先生效。");
                    }
                    0
                }
                Err(err) => {
                    eprintln!("{err}");
                    1
                }
            }
        }
        other => {
            eprintln!("未知 password 子命令：{other}");
            2
        }
    }
}

fn cmd_config(base: &PathBuf, rest: &[String]) -> i32 {
    let action = rest.first().map(String::as_str).unwrap_or("show");
    match action {
        "show" => match Settings::load(Some(base)) {
            Ok(settings) => {
                let creds = crate::baidu::credentials(&settings);
                let mail = crate::mail::build_mail_config(&settings);
                let data = json!({
                    "appKey": creds.app_key,
                    "hasSecretKey": !creds.secret_key.is_empty(),
                    "appName": creds.app_name,
                    "missing": creds.missing_fields(),
                    "email": match mail {
                        Ok(cfg) => json!({
                            "host": cfg.host,
                            "port": cfg.port,
                            "ssl": cfg.ssl,
                            "starttls": cfg.starttls,
                            "username": cfg.username,
                            "fromName": cfg.from_name,
                            "defaultTo": cfg.default_to,
                        }),
                        Err(err) => json!({"configured": false, "error": err}),
                    },
                });
                println!("{}", serde_json::to_string_pretty(&data).unwrap());
                0
            }
            Err(err) => {
                eprintln!("{err}");
                1
            }
        },
        "set-baidu" => {
            let mut app_key: Option<String> = None;
            let mut secret_key: Option<String> = None;
            let mut app_name: Option<String> = None;
            let mut index = 1usize;
            while index < rest.len() {
                let flag = rest[index].as_str();
                let Some(value) = rest.get(index + 1) else {
                    eprintln!("参数 {flag} 缺少取值");
                    return 2;
                };
                match flag {
                    "--app-key" => app_key = Some(value.clone()),
                    "--secret-key" => secret_key = Some(value.clone()),
                    "--app-name" => app_name = Some(value.clone()),
                    _ => {
                        eprintln!("未知参数：{flag}");
                        return 2;
                    }
                }
                index += 2;
            }
            let mut updates: Vec<(&str, Value)> = Vec::new();
            if let Some(value) = app_key {
                updates.push((
                    "storage.baidu.app-key",
                    Value::String(value.trim().to_string()),
                ));
            }
            if let Some(value) = secret_key {
                updates.push((
                    "storage.baidu.secret-key",
                    Value::String(value.trim().to_string()),
                ));
            }
            if let Some(value) = app_name {
                updates.push((
                    "storage.baidu.app-name",
                    Value::String(value.trim().trim_matches('/').to_string()),
                ));
            }
            if updates.is_empty() {
                eprintln!("至少提供 --app-key / --secret-key / --app-name 之一");
                return 2;
            }
            let settings = match Settings::load(Some(base)) {
                Ok(value) => value,
                Err(err) => {
                    eprintln!("{err}");
                    return 1;
                }
            };
            if let Err(err) = settings.save_config_updates(&updates) {
                eprintln!("{err}");
                return 1;
            }
            println!("百度配置已更新到 {}", settings.config_path().display());
            0
        }
        other => {
            eprintln!("未知 config 子命令：{other}");
            2
        }
    }
}

async fn run_server(data_dir: PathBuf) -> Result<(), String> {
    let _settings = Settings::load(Some(&data_dir))?;
    let had_password = read_stored_password(&data_dir).is_some()
        || std::env::var("JT_SERVER_PASSWORD")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false);
    let _password = effective_password(&data_dir)?;
    if !had_password {
        log_info!("已生成服务端访问密码，请执行 docker exec workbench jt-server password 查看");
    }
    let client = build_http_client();
    let baidu = Arc::new(BaiduRemote::new(data_dir.clone(), client.clone()));
    let last_run = Arc::new(Mutex::new(None));
    let state = http::AppState {
        data_dir: data_dir.clone(),
        started_at: Instant::now(),
        baidu,
        last_run,
    };
    let host = std::env::var("JT_SERVER_HOST")
        .or_else(|_| std::env::var("DEBUG_HTTP_HOST"))
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "0.0.0.0".into());
    let port = std::env::var("JT_SERVER_PORT")
        .or_else(|_| std::env::var("PORT"))
        .or_else(|_| std::env::var("DEBUG_HTTP_PORT"))
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(8080);
    let listener = TcpListener::bind((host.as_str(), port))
        .await
        .map_err(|e| format!("监听 {host}:{port} 失败：{e}"))?;
    log_info!(
        "jt-server {} 已启动：http://{}:{}（配置中心 + 提醒邮件扫描），数据目录 {}",
        env!("CARGO_PKG_VERSION"),
        host,
        port,
        data_dir.display()
    );

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let mut terminate = signal(SignalKind::terminate()).expect("register SIGTERM");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
        log_info!("收到停止信号，正在退出…");
        let _ = shutdown_tx.send(true);
    });

    // 定时任务：每 10 分钟整点执行一次提醒扫描（Asia/Shanghai）。
    let sched_state = state.clone();
    let scheduler_data_dir = data_dir.clone();
    let mut sched_shutdown = shutdown_rx.clone();
    let scheduler = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(10));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last_slot: Option<String> = None;
        loop {
            tokio::select! {
                _ = ticker.tick() => {
                    let now = shanghai_now();
                    if now.minute() % 10 != 0 {
                        continue;
                    }
                    let slot = now.format("%Y%m%d%H%M").to_string();
                    if last_slot.as_deref() == Some(slot.as_str()) {
                        continue;
                    }
                    last_slot = Some(slot);
                    let settings = match Settings::load(Some(&scheduler_data_dir)) {
                        Ok(value) => value,
                        Err(err) => {
                            log_warn!("加载配置失败，跳过本轮提醒扫描：{err}");
                            continue;
                        }
                    };
                    let message = reminder::scan(&settings, &sched_state.baidu).await;
                    let mut guard = sched_state.last_run.lock().await;
                    *guard = Some(json!({
                        "job": "reminderScan",
                        "at": shanghai_now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false),
                        "message": message,
                    }));
                }
                changed = sched_shutdown.changed() => {
                    if changed.is_err() || *sched_shutdown.borrow() {
                        break;
                    }
                }
            }
        }
    });

    let mut server_shutdown = shutdown_rx.clone();
    let app = http::router(state);
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            loop {
                if *server_shutdown.borrow() {
                    break;
                }
                if server_shutdown.changed().await.is_err() {
                    break;
                }
            }
        })
        .await;
    let _ = scheduler.await;
    result.map_err(|e| format!("HTTP 服务异常退出：{e}"))?;
    log_info!("服务已停止");
    Ok(())
}
