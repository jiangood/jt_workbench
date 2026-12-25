#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
static SERVICE_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

static FRONTEND_TASKS: OnceLock<Mutex<HashMap<String, Arc<BackgroundTask>>>> = OnceLock::new();

fn frontend_tasks() -> &'static Mutex<HashMap<String, Arc<BackgroundTask>>> {
    FRONTEND_TASKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 将字节数格式化为通知栏易读的单位（B/KB/MB/GB/TB）。
pub fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0usize;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else if value >= 10.0 {
        format!("{value:.0} {}", UNITS[unit])
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

/// 生成带可读单位和百分比的传输进度文案，例如「已下载 12 MB / 45 MB（27%）」。
pub fn transfer_progress_text(action: &str, received: u64, total: Option<u64>) -> String {
    match total.filter(|value| *value > 0) {
        Some(value) => {
            let percent = ((received as f64 / value as f64) * 100.0)
                .round()
                .clamp(0.0, 100.0) as u32;
            format!(
                "{action} {} / {}（{percent}%）",
                format_bytes(received),
                format_bytes(value)
            )
        }
        None => format!("{action} {}", format_bytes(received)),
    }
}

/// Android 通用后台任务前台服务插件（进度通知、取消与进程保活）。
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("task-service")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin(
                    "com.jt.workbench",
                    "BackgroundTaskServicePlugin",
                )?;
                let _ = SERVICE_HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
async fn invoke_android(
    command: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let handle = SERVICE_HANDLE
        .get()
        .ok_or_else(|| "后台任务服务未初始化".to_string())?;
    handle
        .run_mobile_plugin_async::<serde_json::Value>(command, payload)
        .await
        .map_err(|e| format!("后台任务服务调用失败：{e}"))
}

async fn start_task(
    id: &str,
    title: &str,
    message: &str,
    percent: Option<u32>,
    cancellable: bool,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "start",
            json!({
                "id": id,
                "title": title,
                "message": message,
                "percent": percent.map(i64::from).unwrap_or(-1),
                "cancellable": cancellable,
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (id, title, message, percent, cancellable);
    Ok(())
}

async fn update_task(id: &str, message: &str, percent: Option<u32>) -> bool {
    #[cfg(target_os = "android")]
    {
        return match invoke_android(
            "update",
            json!({
                "id": id,
                "message": message,
                "percent": percent.map(i64::from).unwrap_or(-1),
            }),
        )
        .await
        {
            Ok(value) => value
                .get("cancelled")
                .and_then(|value| value.as_bool())
                .unwrap_or(false),
            Err(_) => false,
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (id, message, percent);
        false
    }
}

async fn is_cancelled_id(id: &str) -> bool {
    #[cfg(target_os = "android")]
    {
        return match invoke_android("isCancelled", json!({ "id": id })).await {
            Ok(value) => value
                .get("cancelled")
                .and_then(|value| value.as_bool())
                .unwrap_or(false),
            Err(_) => false,
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = id;
        false
    }
}

async fn finish_task(id: &str, success: bool, message: &str) {
    #[cfg(target_os = "android")]
    {
        let _ = invoke_android(
            "finish",
            json!({
                "id": id,
                "message": message,
                "success": success,
            }),
        )
        .await;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (id, success, message);
}

/// 将本地文件写入 Android 系统保存对话框返回的 content:// URI。
pub async fn copy_file_to_android_uri(source: &std::path::Path, uri: &str) -> Result<u64, String> {
    #[cfg(target_os = "android")]
    {
        let source = source
            .to_str()
            .ok_or_else(|| "源文件路径无效".to_string())?
            .to_string();
        let value = invoke_android(
            "copyToUri",
            json!({
                "source": source,
                "uri": uri,
            }),
        )
        .await?;
        Ok(value.get("size").and_then(|v| v.as_u64()).unwrap_or(0))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (source, uri);
        Err("仅 Android 支持保存到系统文档 URI".into())
    }
}

/// 一次耗时后台任务。
///
/// 在 Android 上启动 dataSync 前台服务并展示通知栏进度；其他平台为空操作。
/// 提供同步 `report` 供下载/上传流式回调使用，也提供异步 `progress`。
/// 忘记显式 `finish` 时会在 drop 时按失败收尾，避免通知栏残留。
pub struct BackgroundTask {
    id: String,
    cancelled: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    finished: AtomicBool,
    last_report: Mutex<Option<(Instant, Option<u32>, String)>>,
}

impl BackgroundTask {
    pub async fn start(kind: &str, title: &str, message: &str, percent: Option<u32>) -> Self {
        Self::start_with_options(kind, title, message, percent, true).await
    }

    pub async fn start_with_options(
        kind: &str,
        title: &str,
        message: &str,
        percent: Option<u32>,
        cancellable: bool,
    ) -> Self {
        let id = format!("{}-{}", kind, uuid::Uuid::new_v4());
        let _ = start_task(&id, title, message, percent, cancellable).await;
        let cancelled = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        #[cfg(target_os = "android")]
        {
            let poll_id = id.clone();
            let poll_cancelled = cancelled.clone();
            let poll_stop = stop.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    if poll_stop.load(Ordering::SeqCst) {
                        break;
                    }
                    if is_cancelled_id(&poll_id).await {
                        poll_cancelled.store(true, Ordering::SeqCst);
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(300)).await;
                }
            });
        }
        Self {
            id,
            cancelled,
            stop,
            finished: AtomicBool::new(false),
            last_report: Mutex::new(None),
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// 同步上报进度（适合流式读写回调），返回当前是否已取消。
    pub fn report(&self, percent: Option<u32>, message: impl Into<String>) -> bool {
        let message = message.into();
        if self.finished.load(Ordering::SeqCst) {
            return self.is_cancelled();
        }
        let should_send = {
            let mut guard = self
                .last_report
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let now = Instant::now();
            let send = match guard.as_ref() {
                Some((last, _, _)) => now.duration_since(*last) >= Duration::from_millis(180),
                None => true,
            };
            if send {
                *guard = Some((now, percent, message.clone()));
            }
            send
        };
        if should_send {
            #[cfg(target_os = "android")]
            {
                let id = self.id.clone();
                let cancelled = self.cancelled.clone();
                tauri::async_runtime::spawn(async move {
                    if update_task(&id, &message, percent).await {
                        cancelled.store(true, Ordering::SeqCst);
                    }
                });
            }
            #[cfg(not(target_os = "android"))]
            let _ = (percent, message);
        }
        self.is_cancelled()
    }

    /// 异步上报进度并直接返回取消状态。
    pub async fn progress(&self, percent: Option<u32>, message: &str) -> bool {
        if self.finished.load(Ordering::SeqCst) {
            return self.is_cancelled();
        }
        {
            let mut guard = self
                .last_report
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some((Instant::now(), percent, message.to_string()));
        }
        if update_task(&self.id, message, percent).await {
            self.cancelled.store(true, Ordering::SeqCst);
        }
        self.is_cancelled()
    }

    pub async fn finish(&self, success: bool, message: &str) {
        self.finished.store(true, Ordering::SeqCst);
        self.stop.store(true, Ordering::SeqCst);
        finish_task(&self.id, success, message).await;
    }
}

impl Drop for BackgroundTask {
    fn drop(&mut self) {
        if self.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        self.stop.store(true, Ordering::SeqCst);
        let id = self.id.clone();
        #[cfg(target_os = "android")]
        tauri::async_runtime::spawn(async move {
            finish_task(&id, false, "任务已中断").await;
        });
        #[cfg(not(target_os = "android"))]
        let _ = id;
    }
}

#[tauri::command]
pub async fn background_task_start(
    kind: Option<String>,
    title: String,
    message: Option<String>,
    percent: Option<u32>,
    cancellable: Option<bool>,
) -> Result<Value, String> {
    let kind = kind
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("frontend");
    let task = BackgroundTask::start_with_options(
        kind,
        title.trim(),
        message.as_deref().unwrap_or(""),
        percent,
        cancellable.unwrap_or(true),
    )
    .await;
    let id = task.id().to_string();
    if let Ok(mut map) = frontend_tasks().lock() {
        map.insert(id.clone(), Arc::new(task));
    }
    Ok(json!({ "id": id }))
}

#[tauri::command]
pub async fn background_task_progress(
    id: String,
    percent: Option<u32>,
    message: Option<String>,
) -> Result<Value, String> {
    let task = frontend_tasks()
        .lock()
        .ok()
        .and_then(|map| map.get(&id).cloned());
    let Some(task) = task else {
        return Ok(json!({ "cancelled": false, "missing": true }));
    };
    let cancelled = task
        .progress(percent, message.as_deref().unwrap_or("处理中…"))
        .await;
    Ok(json!({ "cancelled": cancelled }))
}

#[tauri::command]
pub async fn background_task_finish(
    id: String,
    success: Option<bool>,
    message: Option<String>,
) -> Result<(), String> {
    let task = frontend_tasks()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&id));
    if let Some(task) = task {
        task.finish(success.unwrap_or(true), message.as_deref().unwrap_or(""))
            .await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{format_bytes, transfer_progress_text};

    #[test]
    fn format_bytes_uses_readable_units() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(999), "999 B");
        assert_eq!(format_bytes(1024), "1.0 KB");
        assert_eq!(format_bytes(10 * 1024), "10 KB");
        assert_eq!(format_bytes(1024 * 1024), "1.0 MB");
        assert_eq!(format_bytes(1_500_000), "1.4 MB");
        assert_eq!(format_bytes(5 * 1024 * 1024 * 1024), "5.0 GB");
    }

    #[test]
    fn transfer_progress_text_includes_units_and_percent() {
        assert_eq!(
            transfer_progress_text("已下载", 512, Some(1024)),
            "已下载 512 B / 1.0 KB（50%）"
        );
        assert_eq!(transfer_progress_text("已下载", 512, None), "已下载 512 B");
        assert_eq!(transfer_progress_text("已上传", 2048, Some(0)), "已上传 2.0 KB");
    }
}
