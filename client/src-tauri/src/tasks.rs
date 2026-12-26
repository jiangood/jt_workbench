//! 本机持久化任务中心（桌面端）：
//! - 任务队列与日志保存在本机应用数据目录 `tasks/tasks.json`
//! - 支持知识星球历史回填；单任务串行执行
//! - 失败/取消/中断/退出后可继续（按知识星球游标恢复）
//! - 通过 `task-manager-event` 向桌面端页面推送任务变更

use crate::store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const KIND_ZSXQ_BACKFILL: &str = "zsxq_backfill";
const MAX_LOGS: usize = 600;
const EVENT_MIN_MS: u64 = 180;
const SAVE_MIN_MS: u64 = 900;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub status: String,
    pub phase: String,
    pub percent: Option<f64>,
    pub message: String,
    pub error: String,
    pub payload: Value,
    pub logs: Vec<String>,
    pub result: Value,
    pub created_at: u64,
    pub updated_at: u64,
    pub started_at: u64,
    pub finished_at: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct TaskFile {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    tasks: Vec<TaskRecord>,
}

fn default_version() -> u32 {
    1
}

struct TaskManager {
    path: PathBuf,
    loaded: bool,
    tasks: Vec<TaskRecord>,
    active_id: Option<String>,
    active_cancel: Option<Arc<AtomicBool>>,
    last_emit: Option<Instant>,
    last_save: Option<Instant>,
}

impl TaskManager {
    fn new() -> Self {
        Self {
            path: PathBuf::new(),
            loaded: false,
            tasks: Vec::new(),
            active_id: None,
            active_cancel: None,
            last_emit: None,
            last_save: None,
        }
    }
}

fn manager() -> &'static Mutex<TaskManager> {
    static MANAGER: OnceLock<Mutex<TaskManager>> = OnceLock::new();
    MANAGER.get_or_init(|| Mutex::new(TaskManager::new()))
}

fn lock_manager() -> std::sync::MutexGuard<'static, TaskManager> {
    manager().lock().unwrap_or_else(|err| err.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn trim_chars(input: &str, max: usize) -> String {
    if input.chars().count() <= max {
        return input.to_string();
    }
    let mut out: String = input.chars().take(max).collect();
    out.push('…');
    out
}

fn push_log(task: &mut TaskRecord, line: &str) {
    let clean = trim_chars(line.trim_end(), 1000);
    if clean.is_empty() {
        return;
    }
    task.logs.push(clean);
    if task.logs.len() > MAX_LOGS {
        let excess = task.logs.len() - MAX_LOGS;
        task.logs.drain(0..excess);
    }
}

fn persist_locked(mgr: &TaskManager) -> Result<(), String> {
    let file = TaskFile {
        version: 1,
        tasks: mgr.tasks.clone(),
    };
    let raw = serde_json::to_string_pretty(&file).map_err(|e| format!("序列化任务数据失败：{e}"))?;
    store::write_private(&mgr.path, &raw)
}

fn emit_event(app: &AppHandle, payload: Value) {
    let _ = app.emit("task-manager-event", payload);
}

fn emit_task(app: &AppHandle, task: &TaskRecord) {
    emit_event(app, json!({"type": "task", "task": task}));
}

fn emit_task_snapshot_value(app: &AppHandle, value: Value) {
    emit_event(app, value);
}

/// 初始化任务数据：加载本机文件，并把上次异常退出时未完成的任务标记为“已中断”。
pub fn init(app: &AppHandle) {
    if let Err(err) = ensure_loaded(app) {
        eprintln!("[tasks] 初始化任务数据失败：{err}");
    }
}

fn ensure_loaded(app: &AppHandle) -> Result<(), String> {
    let dir = store::app_data_dir(app)?.join("tasks");
    fs::create_dir_all(&dir).map_err(|e| format!("创建任务数据目录失败：{e}"))?;
    let path = dir.join("tasks.json");

    let mut mgr = lock_manager();
    if mgr.loaded {
        return Ok(());
    }
    mgr.path = path.clone();
    if path.is_file() {
        let raw = fs::read_to_string(&path).map_err(|e| format!("读取任务数据失败：{e}"))?;
        let file: TaskFile =
            serde_json::from_str(&raw).map_err(|e| format!("解析任务数据失败：{e}"))?;
        mgr.tasks = file.tasks;
    }
    let now = now_ms();
    let mut changed = false;
    for task in &mut mgr.tasks {
        if task.status == "running" || task.status == "queued" {
            task.status = "interrupted".into();
            task.phase = "interrupted".into();
            task.message = "上次退出时任务未完成，可点击「继续任务」恢复".into();
            task.updated_at = now;
            push_log(task, "应用上次退出时任务未完成，已标记为中断");
            changed = true;
        }
    }
    mgr.loaded = true;
    if changed {
        persist_locked(&mgr)?;
    }
    Ok(())
}

fn update_task_record<F>(app: &AppHandle, id: &str, force: bool, f: F) -> Option<TaskRecord>
where
    F: FnOnce(&mut TaskRecord),
{
    let (task, emit_now) = {
        let mut mgr = lock_manager();
        let idx = mgr.tasks.iter().position(|task| task.id == id)?;
        {
            let task = &mut mgr.tasks[idx];
            f(task);
            task.updated_at = now_ms();
        }
        let now = Instant::now();
        if force
            || mgr
                .last_save
                .map_or(true, |last| now.duration_since(last) >= Duration::from_millis(SAVE_MIN_MS))
        {
            mgr.last_save = Some(now);
            if let Err(err) = persist_locked(&mgr) {
                eprintln!("[tasks] 保存任务数据失败：{err}");
            }
        }
        let emit_now = force
            || mgr
                .last_emit
                .map_or(true, |last| now.duration_since(last) >= Duration::from_millis(EVENT_MIN_MS));
        if emit_now {
            mgr.last_emit = Some(now);
        }
        (mgr.tasks[idx].clone(), emit_now)
    };
    if emit_now {
        emit_task(app, &task);
    }
    Some(task)
}

fn finish_running(
    app: &AppHandle,
    id: &str,
    status: &str,
    phase: &str,
    percent: Option<f64>,
    message: &str,
    error: &str,
    result: Value,
) {
    let task = {
        let mut mgr = lock_manager();
        let Some(idx) = mgr.tasks.iter().position(|task| task.id == id) else {
            return;
        };
        let now = now_ms();
        {
            let task = &mut mgr.tasks[idx];
            task.status = status.to_string();
            task.phase = phase.to_string();
            if let Some(value) = percent {
                task.percent = Some(value);
            }
            task.message = message.to_string();
            task.error = error.to_string();
            task.result = result;
            task.finished_at = now;
            task.updated_at = now;
            if status == "failed" && !error.trim().is_empty() {
                push_log(task, &format!("任务失败：{error}"));
            } else {
                push_log(task, message);
            }
        }
        if mgr.active_id.as_deref() == Some(id) {
            mgr.active_id = None;
            mgr.active_cancel = None;
        }
        mgr.last_emit = None;
        mgr.last_save = None;
        if let Err(err) = persist_locked(&mgr) {
            eprintln!("[tasks] 保存任务数据失败：{err}");
        }
        mgr.tasks[idx].clone()
    };
    emit_task(app, &task);
}

fn start_next_if_idle(app: &AppHandle) {
    if ensure_loaded(app).is_err() {
        return;
    }
    struct Pending {
        id: String,
        kind: String,
        payload: Value,
        cancel: Arc<AtomicBool>,
    }
    let (pending, snapshot) = {
        let mut mgr = lock_manager();
        if mgr.active_id.is_some() {
            return;
        }
        let Some(idx) = mgr
            .tasks
            .iter()
            .enumerate()
            .filter(|(_, task)| task.status == "queued")
            .min_by_key(|(_, task)| task.created_at)
            .map(|(idx, _)| idx)
        else {
            return;
        };
        let now = now_ms();
        let id = mgr.tasks[idx].id.clone();
        let kind = mgr.tasks[idx].kind.clone();
        let payload = mgr.tasks[idx].payload.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let task = &mut mgr.tasks[idx];
            task.status = "running".into();
            task.phase = "starting".into();
            task.percent = None;
            task.message = "任务开始执行…".into();
            task.error.clear();
            task.result = Value::Null;
            task.started_at = now;
            task.finished_at = 0;
            task.updated_at = now;
            push_log(task, "开始执行任务");
        }
        mgr.active_id = Some(id.clone());
        mgr.active_cancel = Some(cancel.clone());
        mgr.last_emit = None;
        mgr.last_save = None;
        if let Err(err) = persist_locked(&mgr) {
            eprintln!("[tasks] 保存任务数据失败：{err}");
        }
        (
            Pending {
                id,
                kind,
                payload,
                cancel,
            },
            mgr.tasks[idx].clone(),
        )
    };
    emit_task(app, &snapshot);
    let worker_app = app.clone();
    std::thread::spawn(move || {
        run_task_worker(
            worker_app,
            pending.id,
            pending.kind,
            pending.payload,
            pending.cancel,
        );
    });
}

fn run_zsxq_backfill_task(
    app: &AppHandle,
    id: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<Value, String> {
    let app_for_hook = app.clone();
    let id_for_hook = id.to_string();
    let hook: crate::zsxq::SyncProgressHook = Arc::new(move |payload: Value| {
        let stage = payload
            .get("stage")
            .and_then(Value::as_str)
            .unwrap_or("backfill")
            .to_string();
        let message = payload
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if message.is_empty() {
            return;
        }
        let _ = update_task_record(&app_for_hook, &id_for_hook, false, |task| {
            if task.status != "running" {
                return;
            }
            task.phase = stage.clone();
            task.message = message.clone();
            push_log(task, &message);
        });
    });
    tauri::async_runtime::block_on(crate::zsxq::run_backfill_task(
        app,
        cancel.clone(),
        hook,
    ))
}

fn task_result_message(kind: &str, value: &Value) -> String {
    if kind == KIND_ZSXQ_BACKFILL {
        return value
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .unwrap_or("知识星球历史回填完成")
            .to_string();
    }
    "任务已完成".to_string()
}

fn run_task_worker(
    app: AppHandle,
    id: String,
    kind: String,
    payload_value: Value,
    cancel: Arc<AtomicBool>,
) {
    let result = match kind.as_str() {
        KIND_ZSXQ_BACKFILL => run_zsxq_backfill_task(&app, &id, &cancel),
        _ => {
            let _ = payload_value;
            Err("暂不支持的任务类型".into())
        }
    };

    match result {
        Ok(value) => {
            let message = task_result_message(&kind, &value);
            finish_running(
                &app,
                &id,
                "success",
                "done",
                Some(100.0),
                &message,
                "",
                value,
            );
        }
        Err(err) => {
            let cancelled = cancel.load(Ordering::SeqCst)
                || err == crate::zsxq::TASK_CANCELLED_MSG;
            if cancelled {
                let message = "已取消，可点击「继续任务」从上次游标恢复";
                finish_running(
                    &app,
                    &id,
                    "cancelled",
                    "cancelled",
                    None,
                    message,
                    "",
                    Value::Null,
                );
            } else {
                finish_running(
                    &app,
                    &id,
                    "failed",
                    "error",
                    None,
                    "任务失败，可点击「继续任务」重试",
                    &err,
                    Value::Null,
                );
            }
        }
    }
    start_next_if_idle(&app);
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCreateInput {
    pub kind: String,
    #[allow(dead_code)]
    pub payload: Value,
    #[serde(default)]
    pub title: Option<String>,
}

#[tauri::command]
pub fn task_manager_list(app: AppHandle) -> Result<Value, String> {
    ensure_loaded(&app)?;
    let mgr = lock_manager();
    Ok(json!({
        "tasks": mgr.tasks,
        "activeId": mgr.active_id,
        "storagePath": mgr.path.to_string_lossy(),
    }))
}

#[tauri::command]
pub fn task_manager_create(app: AppHandle, input: TaskCreateInput) -> Result<Value, String> {
    ensure_loaded(&app)?;
    let (kind, title, payload, initial_logs, percent): (String, String, Value, Vec<String>, Option<f64>) =
        match input.kind.as_str() {
            KIND_ZSXQ_BACKFILL => {
                if cfg!(target_os = "android") {
                    return Err("知识星球历史回填任务仅支持桌面端".into());
                }
                let title = input
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| "知识星球历史回填".to_string());
                (
                    KIND_ZSXQ_BACKFILL.to_string(),
                    title,
                    json!({"mode": "backfill"}),
                    vec!["任务已添加，等待开始（从当前游标继续向前回填）".into()],
                    None,
                )
            }
            _ => return Err("暂不支持的任务类型".into()),
        };

    let record = {
        let mut mgr = lock_manager();
        if kind == KIND_ZSXQ_BACKFILL
            && mgr
                .tasks
                .iter()
                .any(|task| {
                    task.kind == KIND_ZSXQ_BACKFILL
                        && (task.status == "queued" || task.status == "running")
                })
        {
            return Err("已有排队或运行中的知识星球历史回填任务".into());
        }
        let now = now_ms();
        let mut id = format!("task_{now}");
        let mut suffix = 1u32;
        while mgr.tasks.iter().any(|task| task.id == id) {
            id = format!("task_{now}_{suffix}");
            suffix += 1;
        }
        let task = TaskRecord {
            id,
            kind,
            title,
            status: "queued".into(),
            phase: "queued".into(),
            percent,
            message: "已加入队列，等待开始…".into(),
            error: String::new(),
            payload,
            logs: initial_logs,
            result: Value::Null,
            created_at: now,
            updated_at: now,
            started_at: 0,
            finished_at: 0,
        };
        let task_id = task.id.clone();
        mgr.tasks.insert(0, task);
        mgr.last_emit = None;
        mgr.last_save = None;
        if let Err(err) = persist_locked(&mgr) {
            eprintln!("[tasks] 保存任务数据失败：{err}");
        }
        mgr.tasks
            .iter()
            .find(|task| task.id == task_id)
            .cloned()
            .expect("new task exists")
    };
    emit_task(&app, &record);
    start_next_if_idle(&app);
    let latest = next_record_snapshot(&record.id).unwrap_or(record);
    Ok(serde_json::to_value(latest).map_err(|e| e.to_string())?)
}

fn next_record_snapshot(id: &str) -> Option<TaskRecord> {
    let mgr = lock_manager();
    mgr.tasks.iter().find(|task| task.id == id).cloned()
}

#[tauri::command]
pub fn task_manager_continue(app: AppHandle, id: String) -> Result<Value, String> {
    ensure_loaded(&app)?;
    let snapshot = {
        let mut mgr = lock_manager();
        let Some(idx) = mgr.tasks.iter().position(|task| task.id == id) else {
            return Err("任务不存在".into());
        };
        let status = mgr.tasks[idx].status.clone();
        match status.as_str() {
            "failed" | "cancelled" | "interrupted" => {
                let kind = mgr.tasks[idx].kind.clone();
                if kind != KIND_ZSXQ_BACKFILL {
                    return Err("暂不支持继续该类型任务".into());
                }
                let now = now_ms();
                let task = &mut mgr.tasks[idx];
                task.status = "queued".into();
                task.phase = "queued".into();
                task.percent = None;
                task.message = "已重新加入队列，等待开始…".into();
                task.error.clear();
                task.result = Value::Null;
                task.finished_at = 0;
                task.updated_at = now;
                push_log(task, "用户点击继续任务，重新加入队列");
            }
            "queued" | "running" => {}
            _ => return Err("任务已完成，无需继续".into()),
        }
        mgr.last_emit = None;
        mgr.last_save = None;
        if let Err(err) = persist_locked(&mgr) {
            eprintln!("[tasks] 保存任务数据失败：{err}");
        }
        mgr.tasks[idx].clone()
    };
    emit_task(&app, &snapshot);
    start_next_if_idle(&app);
    let latest = next_record_snapshot(&snapshot.id).unwrap_or(snapshot);
    Ok(serde_json::to_value(latest).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn task_manager_cancel(app: AppHandle, id: String) -> Result<Value, String> {
    ensure_loaded(&app)?;
    let snapshot = {
        let mut mgr = lock_manager();
        let Some(idx) = mgr.tasks.iter().position(|task| task.id == id) else {
            return Err("任务不存在".into());
        };
        let now = now_ms();
        let status = mgr.tasks[idx].status.clone();
        if mgr.active_id.as_deref() == Some(id.as_str()) {
            if let Some(cancel) = &mgr.active_cancel {
                cancel.store(true, Ordering::SeqCst);
            }
            let task = &mut mgr.tasks[idx];
            task.message = "正在取消…".into();
            task.updated_at = now;
            push_log(task, "用户请求取消任务");
        } else if status == "queued" {
            let task = &mut mgr.tasks[idx];
            task.status = "cancelled".into();
            task.phase = "cancelled".into();
            task.message = "已取消，可点击「继续任务」恢复".into();
            task.finished_at = now;
            task.updated_at = now;
            push_log(task, "排队任务已取消");
        } else if status == "running" {
            return Err("任务当前未在运行".into());
        } else {
            return Ok(serde_json::to_value(&mgr.tasks[idx]).map_err(|e| e.to_string())?);
        }
        mgr.last_emit = None;
        mgr.last_save = None;
        if let Err(err) = persist_locked(&mgr) {
            eprintln!("[tasks] 保存任务数据失败：{err}");
        }
        mgr.tasks[idx].clone()
    };
    emit_task(&app, &snapshot);
    Ok(serde_json::to_value(&snapshot).map_err(|e| e.to_string())?)
}

#[tauri::command]
pub fn task_manager_remove(app: AppHandle, id: String) -> Result<Value, String> {
    ensure_loaded(&app)?;
    {
        let mut mgr = lock_manager();
        let Some(idx) = mgr.tasks.iter().position(|task| task.id == id) else {
            return Err("任务不存在".into());
        };
        let status = mgr.tasks[idx].status.clone();
        if status == "running" || mgr.active_id.as_deref() == Some(id.as_str()) {
            return Err("任务正在运行，请先取消任务再删除".into());
        }
        mgr.tasks.remove(idx);
        mgr.last_emit = None;
        mgr.last_save = None;
        if let Err(err) = persist_locked(&mgr) {
            eprintln!("[tasks] 保存任务数据失败：{err}");
        }
    }
    emit_event(&app, json!({"type": "removed", "id": id}));
    Ok(json!({"removed": true, "id": id}))
}

#[tauri::command]
pub fn task_manager_clear(app: AppHandle) -> Result<Value, String> {
    ensure_loaded(&app)?;
    let snapshot = {
        let mut mgr = lock_manager();
        mgr.tasks
            .retain(|task| task.status == "running" || task.status == "queued");
        mgr.last_emit = None;
        mgr.last_save = None;
        if let Err(err) = persist_locked(&mgr) {
            eprintln!("[tasks] 保存任务数据失败：{err}");
        }
        json!({
            "tasks": mgr.tasks,
            "activeId": mgr.active_id,
            "storagePath": mgr.path.to_string_lossy(),
        })
    };
    let mut event = snapshot.clone();
    if let Some(obj) = event.as_object_mut() {
        obj.insert("type".into(), Value::String("reload".into()));
    }
    emit_task_snapshot_value(&app, event);
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_task() -> TaskRecord {
        TaskRecord {
            id: "task_1".into(),
            kind: KIND_ZSXQ_BACKFILL.into(),
            title: "知识星球历史回填".into(),
            status: "queued".into(),
            phase: "queued".into(),
            percent: None,
            message: String::new(),
            error: String::new(),
            payload: json!({}),
            logs: vec![],
            result: Value::Null,
            created_at: 1,
            updated_at: 1,
            started_at: 0,
            finished_at: 0,
        }
    }

    #[test]
    fn logs_are_capped_and_trimmed() {
        let mut task = sample_task();
        for index in 0..(MAX_LOGS + 50) {
            push_log(&mut task, &format!("line {index}"));
        }
        assert_eq!(task.logs.len(), MAX_LOGS);
        assert!(task.logs.first().unwrap().starts_with("line 50"));
        push_log(&mut task, &"x".repeat(1500));
        assert_eq!(task.logs.last().unwrap().chars().count(), 1001);
    }

    #[test]
    fn zsxq_result_message_prefers_server_message() {
        let value = json!({"status": "SUCCESS", "message": "历史回填完成：新话题 3 条"});
        assert_eq!(
            task_result_message(KIND_ZSXQ_BACKFILL, &value),
            "历史回填完成：新话题 3 条"
        );
        assert_eq!(
            task_result_message(KIND_ZSXQ_BACKFILL, &json!({"status": "SUCCESS"})),
            "知识星球历史回填完成"
        );
    }
}
