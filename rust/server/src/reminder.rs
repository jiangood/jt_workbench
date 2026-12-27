use crate::baidu::BaiduRemote;
use crate::config::{
    read_json_file, shanghai_now, write_json_private, Settings, LEGACY_REMINDERS_SIDECAR,
    PREVIOUS_REMINDERS_SIDECAR, REMINDERS_SIDECAR,
};
use crate::mail::{is_mail_configured, send_mail};
use crate::{log_info, log_warn};
use chrono::Timelike;
use jt_reminder::{
    build_html, due_occurrence, offsets_of_value, parse_offsets_json, parse_reminder, parse_time,
    Reminder,
};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, Ordering};

static SCANNING: AtomicBool = AtomicBool::new(false);

fn reminder_candidates(settings: &Settings) -> Vec<String> {
    let key = settings
        .reminder_sidecar
        .trim()
        .trim_start_matches('/')
        .to_string();
    let mut candidates = vec![key.clone()];
    if key == REMINDERS_SIDECAR {
        candidates.push(PREVIOUS_REMINDERS_SIDECAR.to_string());
        candidates.push(LEGACY_REMINDERS_SIDECAR.to_string());
    }
    candidates
}

async fn read_remote_items(baidu: &BaiduRemote, settings: &Settings) -> Result<Vec<Value>, String> {
    let mut selected: Option<(String, Vec<u8>)> = None;
    for candidate in reminder_candidates(settings) {
        match baidu.read_bytes(&candidate).await? {
            Some(bytes) => {
                selected = Some((candidate, bytes));
                break;
            }
            None => continue,
        }
    }
    let (key, bytes) =
        selected.ok_or_else(|| format!("文件不存在：{}", settings.reminder_sidecar))?;
    let payload: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("{key} JSON 解析失败：{e}"))?;
    let items: Vec<Value> = match payload {
        Value::Array(arr) => arr,
        Value::Object(map) => {
            let raw = map
                .get("items")
                .or_else(|| map.get("reminders"))
                .or_else(|| map.get("content"));
            match raw {
                Some(Value::Array(arr)) => arr.clone(),
                _ => Vec::new(),
            }
        }
        _ => Vec::new(),
    };
    Ok(items)
}

fn state_path(settings: &Settings) -> std::path::PathBuf {
    settings.data_dir.join("reminder-state.json")
}

fn load_state(settings: &Settings) -> Map<String, Value> {
    match read_json_file(&state_path(settings)) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn save_state(settings: &Settings, state: &Map<String, Value>) -> Result<(), String> {
    write_json_private(&state_path(settings), &Value::Object(state.clone()))
}

fn enabled_offsets(row: &Reminder) -> Vec<i64> {
    let mut offsets = parse_offsets_json(Some(&row.remind_offsets_json));
    if offsets.is_empty() {
        offsets = vec![row.remind_offsets.max(0)];
    }
    if offsets.is_empty() {
        offsets = vec![0];
    }
    offsets
}

pub async fn scan(settings: &Settings, baidu: &BaiduRemote) -> String {
    if SCANNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return "扫描正在进行，跳过本轮".into();
    }
    let result = scan_inner(settings, baidu).await;
    SCANNING.store(false, Ordering::SeqCst);
    result
}

async fn scan_inner(settings: &Settings, baidu: &BaiduRemote) -> String {
    let raw_items = match read_remote_items(baidu, settings).await {
        Ok(items) => items,
        Err(exc) => return format!("读取网盘提醒失败：{exc}"),
    };
    let rows: Vec<Reminder> = raw_items
        .iter()
        .map(|item| {
            let offsets = offsets_of_value(item);
            let mut row = parse_reminder(item);
            if row.remind_offsets_json.is_empty() {
                row.remind_offsets_json = offsets
                    .iter()
                    .map(|v| v.to_string())
                    .collect::<Vec<_>>()
                    .join(",");
            }
            row
        })
        .collect();
    let enabled: Vec<&Reminder> = rows.iter().filter(|row| row.enabled).collect();
    if enabled.is_empty() {
        return "没有启用的提醒".into();
    }
    if !is_mail_configured(settings) {
        return "邮件通道未配置，跳过提醒扫描".into();
    }
    let now_local = shanghai_now();
    let today = now_local.date_naive();
    let mut state = load_state(settings);
    if !state.get("sent").map(|v| v.is_object()).unwrap_or(false) {
        state.insert("sent".into(), Value::Object(Map::new()));
    }
    let mut sent = 0usize;
    let mut failed = 0usize;
    let mut skipped = 0usize;
    for row in &enabled {
        let offsets = enabled_offsets(row);
        let Some(occurrence) = due_occurrence(row, today, &offsets) else {
            skipped += 1;
            continue;
        };
        let (hour, minute) = parse_time(&row.remind_at);
        if (now_local.hour(), now_local.minute()) < (hour, minute) {
            skipped += 1;
            continue;
        }
        let today_key = today.format("%Y-%m-%d").to_string();
        let already_sent = state
            .get("sent")
            .and_then(|v| v.as_object())
            .and_then(|map| map.get(&row.id))
            .and_then(|v| v.as_str())
            .map(|v| v == today_key)
            .unwrap_or(false);
        if already_sent {
            skipped += 1;
            continue;
        }
        let subject = format!("【提醒】{}", row.title.as_deref().unwrap_or(""));
        let html = build_html(row, occurrence, today, &offsets);
        match send_mail(settings, &subject, &html, None).await {
            Ok(()) => {
                if let Some(Value::Object(map)) = state.get_mut("sent") {
                    map.insert(row.id.clone(), Value::String(today_key));
                }
                if let Err(exc) = save_state(settings, &state) {
                    log_warn!("保存提醒状态失败：{exc}");
                }
                sent += 1;
            }
            Err(exc) => {
                failed += 1;
                log_warn!(
                    "提醒发送失败 id={} title={} error={}",
                    row.id,
                    row.title.as_deref().unwrap_or(""),
                    exc
                );
            }
        }
    }
    let message = format!(
        "扫描 {} 条，发送 {sent} 封，失败 {failed} 封，跳过 {skipped} 条",
        enabled.len()
    );
    log_info!("{message}");
    message
}

pub async fn send_test_mail(settings: &Settings) -> Result<(), String> {
    send_mail(
        settings,
        "【提醒】邮件通道测试",
        "<p>这是一封来自个人工作台的测试邮件。</p><p style='color:#999;font-size:12px'>收到这封邮件说明提醒通道可用。</p>",
        None,
    )
    .await
}

pub fn reminder_status(settings: &Settings) -> Value {
    json!({
        "job": "reminderScan",
        "label": "提醒邮件扫描",
        "intervalMinutes": 10,
        "mailConfigured": is_mail_configured(settings),
        "sidecar": settings.reminder_sidecar,
    })
}
