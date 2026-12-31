use crate::task_service::{transfer_progress_text, BackgroundTask};
use jt_zsxq::{BoxFuture, Host};
use jt_zsxq::*;
use serde_json::{json, Value};
use crate::http;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::http::{Request, Response};
use tauri::{AppHandle, Emitter};

pub(crate) const TASK_CANCELLED_MSG: &str = "__jt_zsxq_cancelled__";

/// 任务中心接入知识星球同步进度/日志的回调钩子。
pub(crate) type SyncProgressHook = Arc<dyn Fn(Value) + Send + Sync>;

static QR_LOGIN_RUNNING: AtomicBool = AtomicBool::new(false);
static ACTIVE_TASK: OnceLock<Mutex<Option<Arc<BackgroundTask>>>> = OnceLock::new();
static PROGRESS_HOOK: OnceLock<Mutex<Option<SyncProgressHook>>> = OnceLock::new();

fn progress_hook_slot() -> &'static Mutex<Option<SyncProgressHook>> {
    PROGRESS_HOOK.get_or_init(|| Mutex::new(None))
}

fn set_progress_hook(hook: Option<SyncProgressHook>) {
    if let Ok(mut slot) = progress_hook_slot().lock() {
        *slot = hook;
    }
}

fn current_progress_hook() -> Option<SyncProgressHook> {
    progress_hook_slot().lock().ok().and_then(|slot| slot.clone())
}

fn active_task_slot() -> &'static Mutex<Option<Arc<BackgroundTask>>> {
    ACTIVE_TASK.get_or_init(|| Mutex::new(None))
}

fn set_active_task(task: Option<Arc<BackgroundTask>>) {
    if let Ok(mut slot) = active_task_slot().lock() {
        *slot = task;
    }
}

fn active_task() -> Option<Arc<BackgroundTask>> {
    active_task_slot()
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
}

/// 客户端 Host 实现：本地缓存位于应用数据目录，网盘读写复用客户端百度模块。
pub(crate) struct ClientHost {
    app: AppHandle,
}

impl ClientHost {
    pub(crate) fn new(app: &AppHandle) -> Self {
        Self { app: app.clone() }
    }
}

impl Host for ClientHost {
    fn data_dir(&self) -> Result<PathBuf, String> {
        crate::store::app_data_dir(&self.app)
    }

    fn baidu_authorized(&self) -> bool {
        crate::baidu::baidu_status(self.app.clone())
            .ok()
            .and_then(|value| value.get("authorized").and_then(|v| v.as_bool()))
            .unwrap_or(false)
    }

    fn cloud_read<'a>(&'a self, rel: &'a str) -> BoxFuture<'a, Result<Option<Vec<u8>>, String>> {
        let app = self.app.clone();
        Box::pin(async move {
            let cfg = crate::baidu::ensure_config(&app, false)?;
            crate::baidu::read_bytes_remote(&app, &cfg, rel).await
        })
    }

    fn cloud_write<'a>(&'a self, rel: &'a str, bytes: &'a [u8]) -> BoxFuture<'a, Result<(), String>> {
        let app = self.app.clone();
        Box::pin(async move {
            let cfg = crate::baidu::ensure_config(&app, false)?;
            crate::baidu::save_bytes_remote(&app, &cfg, rel, bytes).await
        })
    }

    fn cloud_delete<'a>(&'a self, rel: &'a str) -> BoxFuture<'a, Result<(), String>> {
        let app = self.app.clone();
        let rel = rel.to_string();
        Box::pin(async move {
            crate::baidu::baidu_delete(app, vec![rel]).await.map(|_| ())
        })
    }

    fn emit(&self, payload: Value) {
        let _ = self.app.emit("zsxq-sync-progress", payload.clone());
        if let Some(hook) = current_progress_hook() {
            hook(payload.clone());
        }
        if let Some(task) = active_task() {
            let message = payload
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| "正在同步知识星球…".to_string());
            tauri::async_runtime::spawn(async move {
                if task.progress(None, &message).await {
                    jt_zsxq::request_cancel();
                }
            });
        }
    }
}

fn spawn_cancel_watcher(task: Arc<BackgroundTask>) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_task = stop.clone();
    tauri::async_runtime::spawn(async move {
        while !stop_for_task.load(Ordering::SeqCst) {
            if task.is_cancelled() {
                jt_zsxq::request_cancel();
                break;
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    });
    stop
}

#[tauri::command]
pub fn zsxq_status(app: AppHandle) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    jt_zsxq::status(&host)
}

#[tauri::command]
pub async fn zsxq_cloud_pull(app: AppHandle) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    if active_task().is_some() {
        return cloud_pull_inner(&host).await;
    }
    let task = Arc::new(
        BackgroundTask::start(
            "zsxq-cloud",
            "拉取知识星球网盘数据",
            "正在读取网盘数据…",
            None,
        )
        .await,
    );
    set_active_task(Some(task.clone()));
    let result = cloud_pull_inner(&host).await;
    set_active_task(None);
    let (success, message) = match &result {
        Ok(value) => (
            value.get("available").and_then(Value::as_bool) != Some(false),
            value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("网盘数据同步完成")
                .to_string(),
        ),
        Err(err) => (false, err.clone()),
    };
    task.finish(success, &message).await;
    result
}

#[tauri::command]
pub async fn zsxq_save_config(app: AppHandle, token: String) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    jt_zsxq::save_config_and_cloud(&host, &token).await
}

#[tauri::command]
pub async fn zsxq_qr_login(app: AppHandle) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    struct QrLoginGuard;
    impl Drop for QrLoginGuard {
        fn drop(&mut self) {
            QR_LOGIN_RUNNING.store(false, Ordering::SeqCst);
        }
    }
    if QR_LOGIN_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("已有扫码登录窗口正在等待确认".into());
    }
    let _guard = QrLoginGuard;
    let mut state_bytes = [0u8; 16];
    getrandom::getrandom(&mut state_bytes).map_err(|e| format!("生成登录状态失败：{e}"))?;
    let state = hex::encode(state_bytes);
    let qr_url = crate::zsxq_login::qrconnect_url(&state);
    let code = crate::zsxq_login::open_qr_login(app.clone(), &qr_url, &state).await?;
    let (token, user_name) = exchange_wechat_login_code(&host, &code).await?;
    let mut status = jt_zsxq::save_config_and_cloud(&host, &token).await?;
    if let Some(obj) = status.as_object_mut() {
        obj.insert("loginMethod".into(), json!("qr"));
        if let Some(name) = user_name {
            obj.insert("loginUserName".into(), json!(name));
        }
    }
    Ok(status)
}

#[tauri::command]
pub async fn zsxq_clear_config(app: AppHandle) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    jt_zsxq::clear_config(&host).await
}

#[tauri::command]
pub async fn zsxq_clear_data(app: AppHandle, group_id: Option<String>) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    fn clear_directory(dir: &Path) {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let _ = fs::remove_dir_all(&path);
                } else {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
    fn group_remote_months(meta: &ZsxqMeta, group_id: &str, host: &dyn Host) -> Vec<String> {
        let mut months: Vec<String> = meta
            .topic_files
            .get(group_id)
            .map(|items| items.keys().cloned().collect())
            .unwrap_or_default();
        if let Ok(local) = list_topic_months(host, group_id) {
            for month in local {
                if !months.contains(&month) {
                    months.push(month);
                }
            }
        }
        months.sort();
        months
    }
    let mut meta = load_meta(&host)?;
    if let Some(gid) = group_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let manifest_months: Vec<String> = meta
            .topic_files
            .get(&gid)
            .map(|items| items.keys().cloned().collect())
            .unwrap_or_default();
        let remote_months = group_remote_months(&meta, &gid, &host);
        if let Ok(dir) = group_topics_dir(&host, &gid) {
            let _ = fs::remove_dir_all(&dir);
        }
        if let Ok(path) = legacy_topic_file_path(&host, &gid) {
            let _ = fs::remove_file(path);
        }
        if let Ok(dir) = group_index_dir(&host, &gid) {
            let _ = fs::remove_dir_all(&dir);
        }
        if let Ok(path) = index_dir(&host).map(|dir| dir.join(format!("{}.json", group_key(&gid)))) {
            let _ = fs::remove_file(path);
        }
        if let Ok(dir) = group_search_dir(&host, &gid) {
            let _ = fs::remove_dir_all(&dir);
        }
        let _ = remove_local_group_stamps(&host, &gid);
        cache_clear();
        meta.topic_counts.remove(&gid);
        meta.cursors.remove(&gid);
        meta.topic_files.remove(&gid);
        meta.columns.retain(|c| c.group_id != gid);
        meta.topic_layout_version = 2;
        save_meta(&host, &meta)?;
        let mut value = json!({"groupId": gid});
        if baidu_authorized(&host) {
            let mut errors: Vec<String> = Vec::new();
            for month in remote_months {
                let rel = cloud_month_topic_path(&gid, &month);
                if manifest_months.contains(&month) {
                    if let Err(err) = cloud_delete(&host, &rel).await {
                        errors.push(err);
                    }
                } else {
                    cloud_delete_legacy(&host, &rel).await;
                }
            }
            if let Err(err) = cloud_delete(&host, &cloud_topic_path(&gid)).await {
                errors.push(err);
            }
            cloud_delete_legacy(&host, &previous_cloud_topic_path(&gid)).await;
            cloud_delete_legacy(&host, &legacy_cloud_topic_path(&gid)).await;
            let meta_push = cloud_push_meta(&host).await;
            if let Some(err) = meta_push.get("error").and_then(|v| v.as_str()) {
                errors.push(err.to_string());
            }
            if !errors.is_empty() {
                attach_cloud_warning(&mut value, json!({"error": errors.join("；")}));
            }
        }
        return Ok(value);
    }
    let group_ids = collect_group_ids(&meta);
    let mut remote_month_paths: Vec<String> = Vec::new();
    for gid in &group_ids {
        for month in group_remote_months(&meta, gid, &host) {
            remote_month_paths.push(cloud_month_topic_path(gid, &month));
        }
    }
    if let Ok(dir) = topics_dir(&host) {
        clear_directory(&dir);
    }
    if let Ok(dir) = index_dir(&host) {
        clear_directory(&dir);
    }
    if let Ok(dir) = search_dir(&host) {
        clear_directory(&dir);
    }
    if let Ok(dir) = images_dir(&host) {
        clear_directory(&dir);
    }
    if let Ok(dir) = files_cache_dir(&host) {
        clear_directory(&dir);
    }
    if let Ok(path) = local_topic_files_path(&host) {
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
    if let Ok(manifest) = image_manifest_path(&host) {
        if manifest.is_file() {
            let _ = fs::remove_file(manifest);
        }
    }
    cache_clear();
    meta.topic_counts.clear();
    meta.cursors.clear();
    meta.columns.clear();
    meta.topic_files.clear();
    meta.topic_layout_version = 2;
    meta.columns_last_ok = 0;
    meta.last_sync_message = "已清空本机知识星球数据".into();
    save_meta(&host, &meta)?;
    let mut value = json!({"cleared": true});
    if baidu_authorized(&host) {
        let mut errors: Vec<String> = Vec::new();
        for gid in group_ids {
            if let Err(err) = cloud_delete(&host, &cloud_topic_path(&gid)).await {
                errors.push(err);
            }
            cloud_delete_legacy(&host, &previous_cloud_topic_path(&gid)).await;
            cloud_delete_legacy(&host, &legacy_cloud_topic_path(&gid)).await;
        }
        for rel in remote_month_paths {
            cloud_delete_legacy(&host, &rel).await;
        }
        let meta_push = cloud_push_meta(&host).await;
        if let Some(err) = meta_push.get("error").and_then(|v| v.as_str()) {
            errors.push(err.to_string());
        }
        if !errors.is_empty() {
            attach_cloud_warning(&mut value, json!({"error": errors.join("；")}));
        }
    }
    Ok(value)
}

#[tauri::command]
pub fn zsxq_feed(
    app: AppHandle,
    keyword: Option<String>,
    column_id: Option<String>,
    owner_only: Option<bool>,
    sort_asc: Option<bool>,
    page: Option<u32>,
    size: Option<u32>,
) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let meta = load_meta(&host)?;
    let keyword = keyword.unwrap_or_default().trim().to_lowercase();
    let column_filter = column_id.unwrap_or_default().trim().to_string();
    let owner_only = owner_only.unwrap_or(false);
    let sort_asc = sort_asc.unwrap_or(false);
    let page = page.unwrap_or(1).max(1) as usize;
    let size = size.unwrap_or(20).clamp(1, 100) as usize;
    let group_ids = collect_group_ids(&meta);
    let mut topics: Vec<TopicIndexEntry> = Vec::new();
    for gid in group_ids {
        if gid.trim().is_empty() {
            continue;
        }
        let group_index = load_group_index(&host, &gid)?;
        let search_map = if keyword.is_empty() {
            None
        } else {
            Some(load_group_search(&host, &gid)?)
        };
        for (id, entry) in group_index.iter() {
            let mut entry = entry.clone();
            if entry.topic_id.is_empty() {
                entry.topic_id = id.clone();
            }
            if !entry.visible {
                continue;
            }
            let topic_column = entry.column_id.clone().unwrap_or_default();
            if column_filter.is_empty() {
                if !topic_column.trim().is_empty() {
                    continue;
                }
            } else if topic_column.trim() != column_filter {
                continue;
            }
            if !keyword.is_empty() {
                let matched = search_map
                    .as_ref()
                    .and_then(|map| map.get(id))
                    .map(|text| text.contains(&keyword))
                    .unwrap_or(false);
                if !matched {
                    continue;
                }
            }
            if owner_only {
                let group = find_group(&meta, &entry.group_id);
                let owner_id = group.map(|g| g.owner_id.trim().to_string()).unwrap_or_default();
                let owner = group.map(|g| g.owner.trim().to_string()).unwrap_or_default();
                let owner_post = (!owner_id.is_empty()
                    && entry.author_id.as_deref().map(|s| s.trim()) == Some(owner_id.as_str()))
                    || (!owner.is_empty()
                        && entry.author.as_deref().map(|s| s.trim()) == Some(owner.as_str()));
                if !owner_post && !entry.has_owner_comment {
                    continue;
                }
            }
            topics.push(entry);
        }
    }
    topics.sort_by(|a, b| {
        let cmp = a.source_create_time.cmp(&b.source_create_time);
        if sort_asc {
            cmp.then_with(|| a.topic_id.cmp(&b.topic_id))
        } else {
            cmp.reverse().then_with(|| b.topic_id.cmp(&a.topic_id))
        }
    });
    let total = topics.len();
    let total_pages = if total == 0 {
        0
    } else {
        (total + size - 1) / size
    };
    let start = (page - 1).saturating_mul(size);
    let rows: Vec<Value> = topics
        .iter()
        .skip(start)
        .take(size)
        .map(|topic| topic.to_value(find_group(&meta, &topic.group_id)))
        .collect();
    Ok(json!({
        "content": rows,
        "totalElements": total,
        "total": total,
        "page": page,
        "size": size,
        "totalPages": total_pages,
        "hasMore": page < total_pages,
    }))
}

#[tauri::command]
pub fn zsxq_topic(app: AppHandle, topic_id: String) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let meta = load_meta(&host)?;
    match find_topic(&host, &meta, topic_id.trim())? {
        Some((_, topic)) => Ok(topic_detail_value(&topic, &meta)),
        None => Ok(Value::Null),
    }
}

#[tauri::command]
pub fn zsxq_column(app: AppHandle, column_id: String) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let meta = load_meta(&host)?;
    let Some(column) = meta
        .columns
        .iter()
        .find(|c| c.column_id == column_id.trim())
        .cloned()
    else {
        return Ok(Value::Null);
    };
    let group = find_group(&meta, &column.group_id);
    let mut value = serde_json::to_value(&column).unwrap_or_else(|_| json!({}));
    if let Some(obj) = value.as_object_mut() {
        obj.insert(
            "groupName".into(),
            json!(group.map(|g| g.name.clone()).unwrap_or_default()),
        );
        obj.insert(
            "groupOwner".into(),
            json!(group.map(|g| g.owner.clone()).unwrap_or_default()),
        );
    }
    Ok(value)
}

#[tauri::command]
pub fn zsxq_column_toc(app: AppHandle, column_id: String) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let meta = load_meta(&host)?;
    let cid = column_id.trim().to_string();
    if cid.is_empty() {
        return Ok(json!([]));
    }
    let gid = meta
        .columns
        .iter()
        .find(|c| c.column_id == cid)
        .map(|c| c.group_id.clone());
    let Some(gid) = gid else {
        return Ok(json!([]));
    };
    let index = load_group_index(&host, &gid)?;
    let mut rows: Vec<&TopicIndexEntry> = index
        .values()
        .filter(|t| {
            t.visible
                && t.column_id
                    .as_deref()
                    .map(|v| v.trim() == cid.as_str())
                    .unwrap_or(false)
        })
        .collect();
    rows.sort_by(|a, b| {
        a.source_create_time
            .cmp(&b.source_create_time)
            .then_with(|| a.topic_id.cmp(&b.topic_id))
    });
    let items: Vec<Value> = rows
        .into_iter()
        .map(|t| {
            json!({
                "id": t.topic_id,
                "title": topic_index_title(t),
                "sourceCreateTime": t.source_create_time,
                "deleted": t.deleted,
                "deletedAt": t.deleted_at,
            })
        })
        .collect();
    Ok(Value::Array(items))
}

#[tauri::command]
pub async fn zsxq_delete_topic(app: AppHandle, topic_id: String) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let topic_id = topic_id.trim().to_string();
    if topic_id.is_empty() {
        return Err("缺少话题 ID".into());
    }
    if baidu_authorized(&host) {
        let _ = cloud_pull_inner(&host).await;
    }
    let mut meta = load_meta(&host)?;
    let Some((gid, mut topic)) = find_topic(&host, &meta, &topic_id)? else {
        return Err("帖子不存在".into());
    };
    topic.visible = false;
    topic.update_time = now_ms();
    save_single_topic(&host, &mut meta, &gid, topic, false)?;
    save_meta(&host, &meta)?;
    let mut value = json!({"topicId": topic_id, "visible": false});
    if baidu_authorized(&host) {
        let mut errors: Vec<String> = Vec::new();
        if let Err(err) = cloud_push_group(&host, &gid).await {
            errors.push(err);
        }
        let meta_push = cloud_push_meta(&host).await;
        if let Some(err) = meta_push.get("error").and_then(|v| v.as_str()) {
            errors.push(err.to_string());
        }
        if !errors.is_empty() {
            attach_cloud_warning(&mut value, json!({"error": errors.join("；")}));
        }
    }
    Ok(value)
}

#[tauri::command]
pub fn zsxq_cancel_sync() -> Value {
    if jt_zsxq::request_cancel() {
        json!({"cancelled": true})
    } else {
        json!({"cancelled": false})
    }
}

/// 任务中心复用入口：执行知识星球历史回填并转发进度到任务回调。
pub(crate) async fn run_backfill_task(
    app: &AppHandle,
    cancel: Arc<AtomicBool>,
    hook: SyncProgressHook,
) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let Some(_guard) = try_start_sync() else {
        return Err("知识星球同步/历史回填正在运行，请等待完成后再试".into());
    };
    jt_zsxq::clear_cancel();
    set_progress_hook(Some(hook));
    let stop = Arc::new(AtomicBool::new(false));
    let stop_for_watcher = stop.clone();
    let cancel_for_watcher = cancel.clone();
    let watcher = tauri::async_runtime::spawn(async move {
        while !stop_for_watcher.load(Ordering::SeqCst) {
            if cancel_for_watcher.load(Ordering::SeqCst) {
                jt_zsxq::request_cancel();
                break;
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    });
    let result = jt_zsxq::sync(&host, true).await;
    stop.store(true, Ordering::SeqCst);
    let _ = watcher.await;
    set_progress_hook(None);
    let value = match result {
        Ok(value) => value,
        Err(err) => {
            if cancel.load(Ordering::SeqCst) {
                return Err(TASK_CANCELLED_MSG.to_string());
            }
            return Err(err);
        }
    };
    let status = value
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if status == "SUCCESS" {
        return Ok(value);
    }
    let message = value
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("知识星球历史回填未完成")
        .to_string();
    if cancel.load(Ordering::SeqCst) || (status == "SKIPPED" && message.contains("取消")) {
        return Err(TASK_CANCELLED_MSG.to_string());
    }
    Err(message)
}

#[tauri::command]
pub async fn zsxq_sync(app: AppHandle, mode: Option<String>) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let Some(_guard) = try_start_sync() else {
        return Ok(json!({
            "status": "SKIPPED",
            "message": "知识星球同步跳过（另一轮同步正在执行）",
        }));
    };
    jt_zsxq::clear_cancel();
    let backfill = mode
        .as_deref()
        .map(|m| m.eq_ignore_ascii_case("backfill"))
        .unwrap_or(false);
    let task = Arc::new(
        BackgroundTask::start(
            "zsxq-sync",
            if backfill {
                "知识星球历史回填"
            } else {
                "知识星球同步"
            },
            if backfill {
                "正在准备历史回填…"
            } else {
                "正在准备同步…"
            },
            None,
        )
        .await,
    );
    set_active_task(Some(task.clone()));
    let cancel_watcher_stop = spawn_cancel_watcher(task.clone());
    let value = jt_zsxq::sync(&host, backfill).await;
    set_active_task(None);
    cancel_watcher_stop.store(true, Ordering::SeqCst);
    let value = match value {
        Ok(value) => value,
        Err(err) => {
            task.finish(false, &err).await;
            return Err(err);
        }
    };
    let success = value.get("status").and_then(Value::as_str) == Some("SUCCESS");
    let finish_message = value
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("知识星球同步结束")
        .to_string();
    task.finish(success, &finish_message).await;
    Ok(value)
}

#[tauri::command]
pub async fn zsxq_sync_topic(app: AppHandle, topic_id: String) -> Result<Value, String> {
    let host = ClientHost::new(&app);
    let tid = normalize_id(&topic_id);
    if tid.is_empty() {
        return Ok(json!({"status": "FAILED", "message": "缺少话题 ID"}));
    }
    let Some(_guard) = try_start_sync() else {
        return Ok(json!({"status": "SKIPPED", "message": "知识星球同步跳过（另一轮同步正在执行）"}));
    };
    jt_zsxq::clear_cancel();
    if baidu_authorized(&host) {
        let _ = cloud_pull_inner(&host).await;
    }
    let token = load_token(&host)?;
    if token.is_empty() {
        return Ok(json!({"status": "SKIPPED", "message": "未配置知识星球 Token，跳过"}));
    }
    let mut meta = load_meta(&host)?;
    if let Some(cooling) = cooldown_message(&meta) {
        return Ok(json!({"status": "COOLDOWN", "message": cooling}));
    }
    let mut client = match ApiClient::new(&token) {
        Ok(client) => client,
        Err(err) => {
            return Ok(json!({
                "status": "FAILED",
                "message": format!("知识星球 Token 校验失败（code={}）：{}", err.code, err.message),
            }));
        }
    };
    let task = Arc::new(
        BackgroundTask::start(
            "zsxq-topic",
            "同步知识星球帖子",
            "正在拉取帖子…",
            None,
        )
        .await,
    );
    set_active_task(Some(task.clone()));
    let cancel_watcher_stop = spawn_cancel_watcher(task.clone());
    let result: Result<Value, String> = async {
    let images = images_dir(&host)?;
    let local = find_topic(&host, &meta, &tid)?;
    let mut gid = local
        .as_ref()
        .map(|(gid, _)| gid.clone())
        .unwrap_or_default();
    let local_topic = local.map(|(_, topic)| topic);
    let detail = match client.topic_detail(&tid).await {
        Ok(Some(detail)) => detail,
        Ok(None) => {
            if let Some(mut topic) = local_topic {
                mark_topic_deleted(&mut topic);
                save_single_topic(&host, &mut meta, &gid, topic, false)?;
                save_meta(&host, &meta)?;
                let mut value = json!({"status": "SUCCESS", "message": format!("话题已在星球侧删除，已标记为已删除 topicId={tid}")});
                let push = cloud_push_all(&host, false).await;
                attach_cloud_warning(&mut value, push);
                return Ok(value);
            }
            return Ok(json!({"status": "FAILED", "message": format!("话题不存在或已删除 topicId={tid}")}));
        }
        Err(err) => {
            let sync_err: SyncError = err.into();
            if sync_err.is_risk() {
                let message = enter_cooldown(&mut meta, &sync_err);
                meta.last_sync_message = message.clone();
                save_meta(&host, &meta)?;
                return Ok(json!({"status": "COOLDOWN", "message": message}));
            }
            if matches!(sync_err.code, 404 | 1001 | 1003)
                || ((sync_err.message.contains("删除") || sync_err.message.contains("不存在"))
                    && (sync_err.message.contains("话题")
                        || sync_err.message.contains("主题")
                        || sync_err.message.contains("帖子")))
            {
                if let Some(mut topic) = local_topic {
                    mark_topic_deleted(&mut topic);
                    save_single_topic(&host, &mut meta, &gid, topic, false)?;
                    save_meta(&host, &meta)?;
                    let mut value = json!({"status": "SUCCESS", "message": format!("话题已在星球侧删除，已标记为已删除 topicId={tid}")});
                    let push = cloud_push_all(&host, false).await;
                    attach_cloud_warning(&mut value, push);
                    return Ok(value);
                }
            }
            return Ok(json!({"status": "FAILED", "message": format!("话题拉取失败：{}", sync_err.message)}));
        }
    };
    if gid.is_empty() {
        gid = value_id(nested(&detail, &["group", "group_id"]).or_else(|| detail.get("group_id")));
    }
    if gid.is_empty() {
        return Ok(json!({"status": "FAILED", "message": "无法确定话题所属星球"}));
    }
    let group_owner = find_group(&meta, &gid).map(|g| g.owner.clone());
    let column_id = local_topic.as_ref().and_then(|t| t.column_id.clone());
    let existing = local_topic.clone();
    let is_new_topic = existing.is_none();
    let mut topic = apply_topic(
        &tid,
        &gid,
        existing,
        &detail,
        column_id.as_deref(),
        &images,
    )
    .await;
    topic.comment_count = detail
        .get("comments_count")
        .and_then(|v| v.as_i64())
        .unwrap_or(topic.comment_count);
    let comments_result = fetch_comments(
        &mut client,
        group_owner.as_deref(),
        &mut topic,
        &images,
    )
    .await;
    let mut comments_error: Option<String> = None;
    let comments_added = match comments_result {
        Ok(value) => value,
        Err(err) if err.is_risk() => {
            let message = enter_cooldown(&mut meta, &err);
            meta.last_sync_message = message.clone();
            save_meta(&host, &meta)?;
            return Ok(json!({"status": "COOLDOWN", "message": message}));
        }
        Err(err) => {
            comments_error = Some(err.message);
            0
        }
    };
    let image_count = topic.images.len();
    save_single_topic(&host, &mut meta, &gid, topic, is_new_topic)?;
    meta.risk_strikes = 0;
    meta.risk_until = 0;
    save_meta(&host, &meta)?;
    let mut message = format!(
        "话题已同步 topicId={tid}，评论新增 {} 条，图片 {} 张",
        comments_added, image_count
    );
    if let Some(err) = comments_error {
        message.push_str(&format!("；评论同步失败：{err}"));
    }
    let mut value = json!({
        "status": "SUCCESS",
        "message": message,
    });
    let push = cloud_push_all(&host, true).await;
    attach_cloud_warning(&mut value, push);
    Ok(value)
    }
    .await;
    set_active_task(None);
    cancel_watcher_stop.store(true, Ordering::SeqCst);
    let (success, message) = match &result {
        Ok(value) => (
            value.get("status").and_then(Value::as_str) == Some("SUCCESS"),
            value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("帖子同步结束")
                .to_string(),
        ),
        Err(err) => (false, err.clone()),
    };
    task.finish(success, &message).await;
    result
}

async fn unique_book_rel(app: &AppHandle, file_name: &str, format: &str) -> Result<(String, String), String> {
    let (stem, ext) = match file_name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, ext),
        _ => (file_name, format),
    };
    for index in 1..=100usize {
        let candidate = if index == 1 {
            file_name.to_string()
        } else {
            format!("{stem} ({index}).{ext}")
        };
        let rel = format!("书籍/{candidate}");
        if crate::baidu::stat_rel_entry(app, &rel).await?.is_none() {
            return Ok((candidate, rel));
        }
    }
    Err("书籍目录中同名文件过多，请先整理后再导入".into())
}

async fn ensure_zsxq_file_cached(
    app: &AppHandle,
    file_id: &str,
    file_name: &str,
    task: &BackgroundTask,
) -> Result<(PathBuf, u64), String> {
    let host = ClientHost::new(&app);
    let cache_path = files_cache_dir(&host)?.join(format!(
        "{}_{}",
        sha1_hex(file_id),
        sanitize_file_name(file_name)
    ));
    if cache_path.is_file() {
        let size = fs::metadata(&cache_path)
            .map_err(|e| format!("读取附件缓存失败：{e}"))?
            .len();
        return Ok((cache_path, size));
    }
    let token = load_token(&host)?;
    if token.is_empty() {
        return Err("未配置知识星球 Token，无法下载附件".into());
    }
    let mut client = ApiClient::new(&token).map_err(|e| e.message)?;
    let url = client
        .file_download_url(file_id)
        .await
        .map_err(|e| format!("获取附件下载地址失败：{}", e.message))?;
    if !trusted_zsxq_file_url(&url) {
        return Err("知识星球附件地址不在受信域名内".into());
    }
    if let Some(parent) = cache_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let response = http::client_builder(BROWSER_UA)
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("创建下载客户端失败：{e}"))?
        .get(&url)
        .header("Referer", format!("{WEB_ORIGIN}/"))
        .header("User-Agent", BROWSER_UA)
        .send()
        .await
        .map_err(|e| format!("知识星球附件下载失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "知识星球附件下载失败（HTTP {}）",
            response.status().as_u16()
        ));
    }
    let total = response.content_length().filter(|value| *value > 0);
    let mut part_os = cache_path.as_os_str().to_os_string();
    part_os.push(".part");
    let part = PathBuf::from(part_os);
    let mut file_writer =
        fs::File::create(&part).map_err(|e| format!("创建附件临时文件失败：{e}"))?;
    let mut response = response;
    let mut received: u64 = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("下载附件内容失败：{e}"))?
    {
        if chunk.is_empty() {
            continue;
        }
        file_writer
            .write_all(&chunk)
            .map_err(|e| format!("写入附件缓存失败：{e}"))?;
        received += chunk.len() as u64;
        let percent = total.map(|value| {
            ((received as f64 / value as f64) * 100.0)
                .round()
                .min(100.0) as u32
        });
        let message = transfer_progress_text("已下载", received, total);
        if task.report(percent, message) {
            let _ = file_writer.flush();
            drop(file_writer);
            let _ = fs::remove_file(&part);
            return Err("已取消下载".into());
        }
    }
    file_writer
        .flush()
        .map_err(|e| format!("写入附件缓存失败：{e}"))?;
    drop(file_writer);
    if received == 0 {
        let _ = fs::remove_file(&part);
        return Err("知识星球附件内容为空".into());
    }
    if let Some(value) = total {
        if received != value {
            let _ = fs::remove_file(&part);
            return Err("附件下载不完整".into());
        }
    }
    if cache_path.exists() {
        let _ = fs::remove_file(&cache_path);
    }
    fs::rename(&part, &cache_path).map_err(|e| format!("保存附件缓存失败：{e}"))?;
    Ok((cache_path, received))
}

fn find_topic_file(
    app: &AppHandle,
    topic_id: &str,
    file_id: &str,
) -> Result<TopicFile, String> {
    let host = ClientHost::new(&app);
    let meta = load_meta(&host)?;
    let Some((_, topic)) = find_topic(&host, &meta, topic_id)? else {
        return Err("帖子不存在".into());
    };
    topic
        .files
        .iter()
        .find(|f| f.file_id == file_id)
        .cloned()
        .ok_or_else(|| "附件不存在".to_string())
}

#[tauri::command]
pub async fn zsxq_download_file(
    app: AppHandle,
    topic_id: String,
    file_id: String,
    target_path: String,
) -> Result<Value, String> {
    let topic_id = topic_id.trim().to_string();
    let file_id = file_id.trim().to_string();
    if topic_id.is_empty() || file_id.is_empty() {
        return Err("缺少话题或附件 ID".into());
    }
    if target_path.trim().is_empty() {
        return Err("保存路径无效".into());
    }
    let file = find_topic_file(&app, &topic_id, &file_id)?;
    let task = Arc::new(
        BackgroundTask::start(
            "zsxq-file",
            &format!("下载附件 {}", file.name),
            "准备下载…",
            None,
        )
        .await,
    );
    let result: Result<Value, String> = async {
        let (cache_path, size) =
            ensure_zsxq_file_cached(&app, &file_id, &file.name, &task).await?;
        let _ = task.progress(Some(100), "正在保存附件…").await;
        if target_path.starts_with("content://") {
            let copied = crate::task_service::copy_file_to_android_uri(&cache_path, &target_path).await?;
            if copied != size {
                return Err(format!("保存附件大小不一致：{copied} != {size}"));
            }
        } else {
            let target = PathBuf::from(&target_path);
            if let Some(parent) = target.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent).map_err(|e| format!("创建保存目录失败：{e}"))?;
                }
            }
            if target != cache_path {
                if target.exists() {
                    let _ = fs::remove_file(&target);
                }
                fs::copy(&cache_path, &target).map_err(|e| format!("保存附件失败：{e}"))?;
            }
        }
        Ok(json!({"size": size, "name": file.name}))
    }
    .await;
    match result {
        Ok(value) => {
            task.finish(true, "附件已保存").await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn zsxq_import_book(
    app: AppHandle,
    topic_id: String,
    file_id: String,
) -> Result<Value, String> {
    let topic_id = topic_id.trim().to_string();
    let file_id = file_id.trim().to_string();
    if topic_id.is_empty() || file_id.is_empty() {
        return Err("缺少话题或附件 ID".into());
    }
    let file = find_topic_file(&app, &topic_id, &file_id)?;
    let Some(format) = book_format_for_file(&file) else {
        return Err("仅支持将 PDF 或 EPUB 附件导入书籍".into());
    };
    let task = BackgroundTask::start(
        "zsxq-book",
        &format!("导入书籍 {}", file.name),
        "准备下载附件…",
        None,
    )
    .await;
    let result: Result<Value, String> = async {
        let (cache_path, size) =
            ensure_zsxq_file_cached(&app, &file_id, &file.name, &task).await?;
        if task.progress(Some(100), "正在校验书籍文件…").await {
            return Err("已取消导入".into());
        }
        crate::book::validate_file_format(&cache_path, format)?;
        let base_name = book_import_file_name(&file, format);
        let (name, rel) = unique_book_rel(&app, &base_name, format).await?;
        let cfg = crate::baidu::ensure_config(&app, false)?;
        let _ = task.progress(Some(0), "正在上传到百度网盘书籍…").await;
        let upload = crate::baidu::save_file_remote_with_progress(
            &app,
            &cfg,
            &rel,
            &cache_path,
            |received, total| {
                let percent = if total > 0 {
                    Some(((received as f64 / total as f64) * 100.0).round().min(100.0) as u32)
                } else {
                    None
                };
                let message = transfer_progress_text("已上传", received, (total > 0).then_some(total));
                !task.report(percent, message)
            },
        )
        .await;
        if let Err(err) = upload {
            if task.is_cancelled() {
                return Err("已取消导入".into());
            }
            return Err(err);
        }
        Ok(json!({
            "name": name,
            "path": rel,
            "size": size,
            "format": format,
        }))
    }
    .await;
    match result {
        Ok(value) => {
            let name = value
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("书籍");
            task.finish(true, &format!("已导入书籍《{name}》")).await;
            Ok(value)
        }
        Err(err) => {
            task.finish(false, &err).await;
            Err(err)
        }
    }
}

pub async fn handle_media_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let host = ClientHost::new(&app);
    let raw_name = request.uri().path().trim_start_matches('/');
    let not_found = || {
        Response::builder()
            .status(404)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()))
    };
    if raw_name.is_empty()
        || raw_name.len() > 160
        || raw_name.starts_with('.')
        || raw_name.contains("..")
        || !raw_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        || !raw_name.contains('.')
    {
        return not_found();
    }
    let Ok(dir) = images_dir(&host) else {
        return not_found();
    };
    let path = dir.join(raw_name);
    let data = match fs::read(&path) {
        Ok(data) if !data.is_empty() => data,
        _ => {
            if !baidu_authorized(&host) {
                return not_found();
            }
            let rel = format!("{CLOUD_IMAGE_PREFIX}{raw_name}");
            let Ok(cfg) = crate::baidu::ensure_config(&app, false) else {
                return not_found();
            };
            match crate::baidu::read_bytes_remote(&app, &cfg, &rel).await {
                Ok(Some(bytes)) if !bytes.is_empty() => {
                    let _ = write_private(&path, &bytes);
                    bytes
                }
                _ => return not_found(),
            }
        }
    };
    let mime = if data.len() >= 12 && data.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if data.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if data.starts_with(b"GIF8") {
        "image/gif"
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "application/octet-stream"
    };
    Response::builder()
        .status(200)
        .header("Content-Type", mime)
        .header("Cache-Control", "private, max-age=31536000, immutable")
        .body(data)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}
