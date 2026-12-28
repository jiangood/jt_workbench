use crate::store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VfsConfig {
    #[serde(default)]
    folder: Option<String>,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(store::app_data_dir(app)?.join("vfs-config.json"))
}

fn load_config(app: &AppHandle) -> VfsConfig {
    let Ok(path) = config_path(app) else {
        return VfsConfig::default();
    };
    if !path.is_file() {
        return VfsConfig::default();
    }
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<VfsConfig>(&raw).ok())
        .unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn save_config(app: &AppHandle, cfg: &VfsConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let raw = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    store::write_private(&path, &raw)
}

fn configured_folder(app: &AppHandle) -> Option<PathBuf> {
    load_config(app)
        .folder
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// 统一的同步文件夹根目录：优先用户配置，否则默认 `文档/<appName>/`。
pub fn sync_folder(app: &AppHandle) -> Result<PathBuf, String> {
    let folder = match configured_folder(app) {
        Some(folder) => folder,
        None => store::default_sync_root(app)?,
    };
    fs::create_dir_all(&folder).map_err(|e| format!("创建同步文件夹失败：{e}"))?;
    Ok(folder)
}

fn app_name_of(app: &AppHandle) -> Result<String, String> {
    let raw = store::load_config(app)?;
    let cfg = store::effective_config(&raw);
    let name = cfg.app_name.trim().trim_matches('/').to_string();
    if name.is_empty() {
        Ok(store::DEFAULT_APP_NAME.to_string())
    } else {
        Ok(name)
    }
}

/// 将 Windows 绝对路径规范化为“卷内路径”（去掉盘符、`\\?\` 前缀和 `\Device\HarddiskVolumeN` 前缀）。
fn strip_volume_prefix(path: &str) -> String {
    let mut s = path.replace('\\', "/");
    for prefix in ["//?/", "//./"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            let rest = if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("UNC/") {
                format!("//{}", &rest[4..])
            } else {
                rest.to_string()
            };
            s = rest;
            break;
        }
    }
    // 折叠重复斜杠，但保留 UNC 开头的双斜杠。
    if s.starts_with("//") {
        let collapsed = s[2..].split('/').filter(|part| !part.is_empty()).collect::<Vec<_>>().join("/");
        s = format!("//{collapsed}");
    } else {
        s = s.split('/').filter(|part| !part.is_empty()).collect::<Vec<_>>().join("/");
    }
    if !s.starts_with("//") {
        if s.len() >= 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes()[1] == b':' {
            s = s[2..].to_string();
        }
        if !s.starts_with('/') {
            s.insert(0, '/');
        }
        if s.len() >= 8 && s.as_bytes()[..8].eq_ignore_ascii_case(b"/device/") {
            s = match s[8..].find('/') {
                Some(index) => s[8 + index..].to_string(),
                None => "/".to_string(),
            };
        }
    }
    while s.len() > 1 && s.ends_with('/') && !s.ends_with("//") {
        s.pop();
    }
    if s.is_empty() {
        s.push('/');
    }
    s
}

/// 根据同步根还原 cfapi 回调中的相对路径。
/// `NormalizedPath` 可能是卷内绝对路径（`\Users\...`）、带盘符路径（`C:\Users\...`）
/// 或设备路径（`\Device\HarddiskVolume1\Users\...`），不能直接裁掉开头斜杠当作相对路径。
fn rel_from_paths(root: &Path, raw: &str) -> Result<String, String> {
    let root_norm = strip_volume_prefix(&root.to_string_lossy());
    let raw_norm = strip_volume_prefix(raw);
    if raw_norm.eq_ignore_ascii_case(&root_norm) {
        return Ok(String::new());
    }
    if root_norm == "/" {
        return Ok(raw_norm.trim_start_matches('/').to_string());
    }
    if raw_norm.len() > root_norm.len()
        && raw_norm
            .get(..root_norm.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(&root_norm))
        && raw_norm.as_bytes()[root_norm.len()] == b'/'
    {
        return Ok(raw_norm[root_norm.len() + 1..].to_string());
    }
    Err(format!(
        "回调路径不在同步文件夹内：{raw}（同步根：{}）",
        root.display()
    ))
}

/// Windows 上启用统一存储后，应用不再直接写入同步文件夹中的占位符。
pub fn unified_storage_on_windows() -> bool {
    cfg!(target_os = "windows")
}

pub fn setup(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    windows_impl::setup(app);
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

/// 配置或产品名称变化后重建同步根。
pub fn on_config_changed(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    windows_impl::restart(app);
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

pub fn notify_remote_change(app: &AppHandle, rels: &[String]) {
    #[cfg(target_os = "windows")]
    windows_impl::notify_remote_change(app, rels);
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, rels);
    }
}

pub fn ensure_placeholder(app: &AppHandle, rel: &str) -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        return windows_impl::ensure_placeholder(app, rel);
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(store::sync_root(app)?.join(rel))
    }
}

pub fn hydrate_rel(app: &AppHandle, rel: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        return windows_impl::hydrate_rel(app, rel);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let path = store::sync_root(app)?.join(rel);
        if path.is_file() {
            let _ = fs::metadata(path);
        }
        Ok(())
    }
}

pub fn placeholder_on_disk_size(path: &Path) -> Option<u64> {
    #[cfg(target_os = "windows")]
    {
        return windows_impl::placeholder_on_disk_size(path);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        None
    }
}

/// 释放单个文件在同步文件夹中的本地内容（恢复为占位符）。
pub fn dehydrate_rel(app: &AppHandle, rel: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        return windows_impl::dehydrate_rel(app, rel);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, rel);
        Ok(())
    }
}

#[tauri::command]
pub fn vfs_status(app: AppHandle) -> Result<Value, String> {
    let folder = sync_folder(&app)?;
    let app_name = app_name_of(&app)?;
    let base = json!({
        "folderPath": folder.to_string_lossy().to_string(),
        "rootPath": format!("/apps/{app_name}"),
        "appName": app_name,
        "mandatory": cfg!(target_os = "windows"),
    });
    let mut obj = base.as_object().cloned().unwrap_or_default();
    #[cfg(target_os = "windows")]
    {
        for (key, value) in windows_impl::status_fields(&folder) {
            obj.insert(key, value);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        obj.insert("supported".into(), json!(false));
        obj.insert("state".into(), json!("unsupported"));
        obj.insert("message".into(), json!("同步文件夹只在 Windows 端启用"));
    }
    Ok(Value::Object(obj))
}

#[tauri::command]
pub fn vfs_set_folder(app: AppHandle, folder: Option<String>) -> Result<Value, String> {
    let requested = folder
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if !cfg!(target_os = "windows") {
        return Err("同步文件夹只在 Windows 端启用".into());
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(value) = requested.as_deref() {
            windows_impl::validate_folder(&app, Path::new(value))?;
        }
        let mut cfg = load_config(&app);
        cfg.folder = requested.clone();
        save_config(&app, &cfg)?;
        windows_impl::restart(&app);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = &requested;
    let _ = app;
    vfs_status(app)
}

#[tauri::command]
pub fn vfs_open_folder(app: AppHandle) -> Result<(), String> {
    let folder = sync_folder(&app)?;
    app.opener()
        .open_path(folder.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("打开同步文件夹失败：{e}"))
}

#[tauri::command]
pub async fn vfs_refresh(app: AppHandle, rel: Option<String>) -> Result<Value, String> {
    let rel = rel.unwrap_or_default();
    #[cfg(target_os = "windows")]
    windows_impl::refresh(&app, &rel);
    #[cfg(not(target_os = "windows"))]
    let _ = &app;
    Ok(json!({ "refreshed": true, "path": rel }))
}

#[tauri::command]
pub async fn vfs_free_space(app: AppHandle, rel: Option<String>) -> Result<Value, String> {
    let rel = rel.unwrap_or_default();
    #[cfg(target_os = "windows")]
    {
        let (files, bytes) = windows_impl::free_space(&app, &rel)?;
        return Ok(json!({ "dehydrated": files, "bytes": bytes }));
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, rel);
        Err("同步文件夹空间释放只在 Windows 端启用".into())
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::collections::{HashMap, HashSet};
    use std::ffi::OsStr;
    use std::io::Read;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use windows::core::{GUID, PCWSTR};
    use windows::Win32::Foundation::{
        NTSTATUS, STATUS_ACCESS_DENIED, STATUS_CLOUD_FILE_ACCESS_DENIED,
        STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE, STATUS_UNSUCCESSFUL,
    };
    use windows::Win32::Storage::CloudFilters::*;
    use windows::Win32::System::CorrelationVector::CORRELATION_VECTOR;
    use windows::Win32::Storage::FileSystem::{
        GetVolumeInformationW, GetVolumePathNameW, SetFileAttributesW, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY, FILE_BASIC_INFO,
    };

    const PROVIDER_NAME: &str = "JT Workbench";
    const PROVIDER_VERSION: &str = "1.0";
    const BLOCK_SIZE: u64 = 1024 * 1024;
    const CACHE_LIMIT: usize = 64 * 1024 * 1024;
    const DLINK_TTL: Duration = Duration::from_secs(30 * 60);

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn wide_path(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn guid() -> GUID {
        GUID::from_u128(0x7a5f3d2e_8c41_4b9a_9f15_2d6e4c8a1b30)
    }

    #[derive(Clone)]
    struct TransferCtx {
        connection_key: CF_CONNECTION_KEY,
        transfer_key: i64,
        request_key: i64,
        correlation: Option<CORRELATION_VECTOR>,
    }

    impl TransferCtx {
        fn from_info(info: &CF_CALLBACK_INFO) -> Self {
            let correlation = if info.CorrelationVector.is_null() {
                None
            } else {
                Some(unsafe { *info.CorrelationVector })
            };
            Self {
                connection_key: info.ConnectionKey,
                transfer_key: info.TransferKey,
                request_key: info.RequestKey,
                correlation,
            }
        }

        fn correlation_ptr(&self) -> *const CORRELATION_VECTOR {
            self.correlation
                .as_ref()
                .map(|value| value as *const CORRELATION_VECTOR)
                .unwrap_or(std::ptr::null())
        }
    }

    struct CachedDlink {
        dlink: String,
        size: u64,
        fetched_at: Instant,
    }

    struct BlockCache {
        blocks: HashMap<(String, u64), (Arc<Vec<u8>>, Instant)>,
        bytes: usize,
    }

    impl BlockCache {
        fn new() -> Self {
            Self {
                blocks: HashMap::new(),
                bytes: 0,
            }
        }

        fn get(&self, rel: &str, index: u64) -> Option<Arc<Vec<u8>>> {
            self.blocks
                .get(&(rel.to_string(), index))
                .map(|(data, _)| data.clone())
        }

        fn insert(&mut self, rel: &str, index: u64, data: Arc<Vec<u8>>) {
            let key = (rel.to_string(), index);
            if let Some((old, _)) = self.blocks.remove(&key) {
                self.bytes = self.bytes.saturating_sub(old.len());
            }
            self.bytes += data.len();
            self.blocks.insert(key, (data, Instant::now()));
            while self.bytes > CACHE_LIMIT && !self.blocks.is_empty() {
                let oldest = self
                    .blocks
                    .iter()
                    .min_by_key(|(_, (_, at))| *at)
                    .map(|(key, _)| key.clone());
                let Some(oldest) = oldest else { break };
                if let Some((old, _)) = self.blocks.remove(&oldest) {
                    self.bytes = self.bytes.saturating_sub(old.len());
                }
            }
        }
    }

    struct ProviderShared {
        app: AppHandle,
        root: PathBuf,
        connection: Mutex<Option<CF_CONNECTION_KEY>>,
        listings: Mutex<HashMap<String, (Instant, Vec<Value>)>>,
        dlinks: Mutex<HashMap<String, CachedDlink>>,
        blocks: Mutex<BlockCache>,
        cancelled: Mutex<HashSet<i64>>,
    }

    impl ProviderShared {
        fn is_cancelled(&self, transfer_key: i64) -> bool {
            self.cancelled
                .lock()
                .map(|set| set.contains(&transfer_key))
                .unwrap_or(false)
        }
    }

    struct StatusState {
        connected: bool,
        error: Option<String>,
    }

    static SHARED: OnceLock<Mutex<Option<Arc<ProviderShared>>>> = OnceLock::new();
    static STATUS: OnceLock<Mutex<StatusState>> = OnceLock::new();
    static RUNTIME: OnceLock<Option<tokio::runtime::Runtime>> = OnceLock::new();
    static CONNECT_ATTEMPT: AtomicBool = AtomicBool::new(false);

    fn shared_slot() -> &'static Mutex<Option<Arc<ProviderShared>>> {
        SHARED.get_or_init(|| Mutex::new(None))
    }

    fn status_slot() -> &'static Mutex<StatusState> {
        STATUS.get_or_init(|| Mutex::new(StatusState {
            connected: false,
            error: None,
        }))
    }

    fn runtime() -> Option<&'static tokio::runtime::Runtime> {
        RUNTIME
            .get_or_init(|| {
                tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .thread_name("jt-vfs")
                    .enable_all()
                    .build()
                    .map_err(|err| {
                        set_error(format!("创建同步文件夹后台线程失败：{err}"));
                        err
                    })
                    .ok()
            })
            .as_ref()
    }

    fn shared() -> Option<Arc<ProviderShared>> {
        shared_slot()
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().cloned())
    }

    fn set_error(message: String) {
        eprintln!("同步文件夹：{message}");
        if let Ok(mut guard) = status_slot().lock() {
            guard.connected = false;
            guard.error = Some(message);
        }
    }

    fn set_connected() {
        if let Ok(mut guard) = status_slot().lock() {
            guard.connected = true;
            guard.error = None;
        }
    }

    pub(super) fn status_fields(folder: &Path) -> Vec<(String, Value)> {
        let (connected, error) = status_slot()
            .lock()
            .map(|guard| (guard.connected, guard.error.clone()))
            .unwrap_or((false, Some("同步文件夹状态不可用".into())));
        let state = if connected {
            "connected"
        } else if error.is_some() {
            "error"
        } else {
            "starting"
        };
        vec![
            ("supported".into(), json!(true)),
            ("state".into(), json!(state)),
            (
                "message".into(),
                json!(error.unwrap_or_else(|| {
                    if connected {
                        "只读同步文件夹已连接".into()
                    } else {
                        "正在启动同步文件夹…".into()
                    }
                })),
            ),
            ("folderExists".into(), json!(folder.is_dir())),
        ]
    }

    fn is_ntfs(path: &Path) -> Result<bool, String> {
        let path_wide = wide_path(path);
        let mut volume_path = vec![0u16; 1024];
        unsafe {
            GetVolumePathNameW(PCWSTR(path_wide.as_ptr()), &mut volume_path)
                .map_err(|e| format!("读取同步文件夹所在卷失败：{e}"))?;
        }
        let mut fs_name = vec![0u16; 64];
        unsafe {
            GetVolumeInformationW(
                PCWSTR(volume_path.as_ptr()),
                None,
                None,
                None,
                None,
                Some(&mut fs_name),
            )
            .map_err(|e| format!("读取同步文件夹文件系统失败：{e}"))?;
        }
        let len = fs_name.iter().position(|c| *c == 0).unwrap_or(fs_name.len());
        let name = String::from_utf16_lossy(&fs_name[..len]);
        Ok(name.eq_ignore_ascii_case("NTFS"))
    }

    pub(super) fn validate_folder(app: &AppHandle, folder: &Path) -> Result<(), String> {
        if !folder.is_absolute() {
            return Err("同步文件夹必须使用绝对路径".into());
        }
        fs::create_dir_all(folder).map_err(|e| format!("创建同步文件夹失败：{e}"))?;
        if !is_ntfs(folder)? {
            return Err("同步文件夹必须位于 NTFS 分区".into());
        }
        if let Ok(legacy) = store::default_sync_root(app) {
            if paths_equal(legacy.as_path(), folder) {
                return validate_root_contents(app, folder, true);
            }
        }
        validate_root_contents(app, folder, false)
    }

    fn paths_equal(a: &Path, b: &Path) -> bool {
        a.to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .eq_ignore_ascii_case(b.to_string_lossy().trim_end_matches(['\\', '/']))
    }

    fn is_sync_root_registered(folder: &Path) -> bool {
        let folder_wide = wide_path(folder);
        let mut info = CF_SYNC_ROOT_PROVIDER_INFO::default();
        let result = unsafe {
            CfGetSyncRootInfoByPath(
                PCWSTR(folder_wide.as_ptr()),
                CF_SYNC_ROOT_INFO_PROVIDER,
                &mut info as *mut _ as *mut std::ffi::c_void,
                std::mem::size_of::<CF_SYNC_ROOT_PROVIDER_INFO>() as u32,
                None,
            )
        };
        if result.is_err() {
            return false;
        }
        let len = info
            .ProviderName
            .iter()
            .position(|c| *c == 0)
            .unwrap_or(info.ProviderName.len());
        let name = String::from_utf16_lossy(&info.ProviderName[..len]);
        name == PROVIDER_NAME
    }

    fn validate_root_contents(app: &AppHandle, folder: &Path, allow_legacy: bool) -> Result<(), String> {
        if is_sync_root_registered(folder) {
            return Ok(());
        }
        let entries: Vec<_> = fs::read_dir(folder)
            .map_err(|e| format!("读取同步文件夹失败：{e}"))?
            .flatten()
            .map(|entry| entry.file_name())
            .collect();
        if entries.is_empty() {
            return Ok(());
        }
        if !allow_legacy {
            return Err("同步文件夹不是空目录，请选择空文件夹或先清理旧文件".into());
        }
        let legacy_allowed = ["音乐", "书籍", ".db"];
        let unknown: Vec<String> = entries
            .iter()
            .map(|name| name.to_string_lossy().to_string())
            .filter(|name| !legacy_allowed.iter().any(|allowed| allowed == name))
            .collect();
        if !unknown.is_empty() {
            return Err(format!(
                "同步文件夹包含非本应用旧镜像文件（{}），请先自行移走后再启用",
                unknown.join("、")
            ));
        }
        // 旧版本把应用镜像直接写进此目录，统一存储后需要先移走实体文件再注册 cfapi。
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let backup = store::app_data_dir(app)?.join(format!("legacy-local-mirror-{stamp}"));
        fs::create_dir_all(&backup).map_err(|e| format!("创建旧镜像备份目录失败：{e}"))?;
        for name in entries {
            let from = folder.join(&name);
            let to = backup.join(&name);
            fs::rename(&from, &to).map_err(|e| {
                format!(
                    "迁移旧本地镜像失败（{} -> {}）：{e}",
                    from.display(),
                    to.display()
                )
            })?;
        }
        Ok(())
    }

    pub(super) fn restart(app: &AppHandle) {
        std::thread::spawn({
            let app = app.clone();
            move || {
                stop_current();
                if let Err(err) = start(&app) {
                    set_error(err);
                }
            }
        });
    }

    pub(super) fn setup(app: &AppHandle) {
        if CONNECT_ATTEMPT.swap(true, Ordering::SeqCst) {
            return;
        }
        restart(app);
    }

    fn stop_current() {
        let old = shared_slot().lock().ok().and_then(|mut guard| guard.take());
        if let Some(old) = old {
            let key = old.connection.lock().ok().and_then(|mut guard| guard.take());
            if let Some(key) = key {
                unsafe {
                    let _ = CfDisconnectSyncRoot(key);
                }
            }
            let folder_wide = wide_path(&old.root);
            unsafe {
                let _ = CfUnregisterSyncRoot(PCWSTR(folder_wide.as_ptr()));
            }
        }
        if let Ok(mut guard) = status_slot().lock() {
            guard.connected = false;
            guard.error = None;
        }
    }

    fn start(app: &AppHandle) -> Result<(), String> {
        let folder = super::sync_folder(app)?;
        validate_folder(app, &folder)?;
        let shared = Arc::new(ProviderShared {
            app: app.clone(),
            root: folder.clone(),
            connection: Mutex::new(None),
            listings: Mutex::new(HashMap::new()),
            dlinks: Mutex::new(HashMap::new()),
            blocks: Mutex::new(BlockCache::new()),
            cancelled: Mutex::new(HashSet::new()),
        });
        {
            let mut guard = shared_slot()
                .lock()
                .map_err(|_| "同步文件夹状态锁异常".to_string())?;
            *guard = Some(shared.clone());
        }
        let root_wide = wide_path(&folder);
        let provider_name = wide(PROVIDER_NAME);
        let provider_version = wide(PROVIDER_VERSION);
        let identity = b"jt-workbench-vfs";
        let registration = CF_SYNC_REGISTRATION {
            StructSize: std::mem::size_of::<CF_SYNC_REGISTRATION>() as u32,
            ProviderName: PCWSTR(provider_name.as_ptr()),
            ProviderVersion: PCWSTR(provider_version.as_ptr()),
            SyncRootIdentity: identity.as_ptr() as *const std::ffi::c_void,
            SyncRootIdentityLength: identity.len() as u32,
            FileIdentity: std::ptr::null(),
            FileIdentityLength: 0,
            ProviderId: guid(),
        };
        let policies = CF_SYNC_POLICIES {
            StructSize: std::mem::size_of::<CF_SYNC_POLICIES>() as u32,
            Hydration: CF_HYDRATION_POLICY {
                Primary: CF_HYDRATION_POLICY_PROGRESSIVE,
                Modifier: CF_HYDRATION_POLICY_MODIFIER(
                    CF_HYDRATION_POLICY_MODIFIER_STREAMING_ALLOWED.0
                        | CF_HYDRATION_POLICY_MODIFIER_AUTO_DEHYDRATION_ALLOWED.0,
                ),
            },
            Population: CF_POPULATION_POLICY {
                Primary: CF_POPULATION_POLICY_FULL,
                Modifier: CF_POPULATION_POLICY_MODIFIER_NONE,
            },
            InSync: CF_INSYNC_POLICY_TRACK_ALL,
            HardLink: CF_HARDLINK_POLICY_NONE,
            PlaceholderManagement: CF_PLACEHOLDER_MANAGEMENT_POLICY_DEFAULT,
        };
        let registered = is_sync_root_registered(&folder);
        let register_flags = if registered {
            CF_REGISTER_FLAG_UPDATE
        } else {
            CF_REGISTER_FLAG_NONE
        };
        unsafe {
            CfRegisterSyncRoot(
                PCWSTR(root_wide.as_ptr()),
                &registration,
                &policies,
                register_flags,
            )
            .map_err(|e| format!("注册同步文件夹失败：{e}"))?;
        }
        let key = unsafe {
            CfConnectSyncRoot(
                PCWSTR(root_wide.as_ptr()),
                callback_table().as_ptr(),
                None,
                CF_CONNECT_FLAG_NONE,
            )
            .map_err(|e| format!("连接同步文件夹失败：{e}"))?
        };
        if let Ok(mut guard) = shared.connection.lock() {
            *guard = Some(key);
        }
        let _ = runtime();
        set_connected();
        Ok(())
    }

    fn callback_table() -> &'static [CF_CALLBACK_REGISTRATION] {
        static TABLE: OnceLock<Vec<CF_CALLBACK_REGISTRATION>> = OnceLock::new();
        TABLE.get_or_init(|| {
            vec![
                CF_CALLBACK_REGISTRATION {
                    Type: CF_CALLBACK_TYPE_FETCH_PLACEHOLDERS,
                    Callback: Some(cb_fetch_placeholders),
                },
                CF_CALLBACK_REGISTRATION {
                    Type: CF_CALLBACK_TYPE_FETCH_DATA,
                    Callback: Some(cb_fetch_data),
                },
                CF_CALLBACK_REGISTRATION {
                    Type: CF_CALLBACK_TYPE_CANCEL_FETCH_DATA,
                    Callback: Some(cb_cancel_fetch_data),
                },
                CF_CALLBACK_REGISTRATION {
                    Type: CF_CALLBACK_TYPE_NOTIFY_DEHYDRATE,
                    Callback: Some(cb_notify_dehydrate),
                },
                CF_CALLBACK_REGISTRATION {
                    Type: CF_CALLBACK_TYPE_NOTIFY_DELETE,
                    Callback: Some(cb_notify_delete),
                },
                CF_CALLBACK_REGISTRATION {
                    Type: CF_CALLBACK_TYPE_NOTIFY_RENAME,
                    Callback: Some(cb_notify_rename),
                },
                CF_CALLBACK_REGISTRATION {
                    Type: CF_CALLBACK_TYPE_NONE,
                    Callback: None,
                },
            ]
        })
    }

    fn rel_from_info(info: &CF_CALLBACK_INFO, root: &Path) -> Result<String, String> {
        let raw = unsafe { info.NormalizedPath.to_string().unwrap_or_default() };
        rel_from_paths(root, &raw)
    }

    fn filetime_from_ms(mtime_ms: i64) -> i64 {
        if mtime_ms <= 0 {
            return 0;
        }
        let secs = mtime_ms / 1000;
        (secs + 11_644_473_600) * 10_000_000 + (mtime_ms % 1000) * 10_000
    }

    fn file_attributes(entry: &Value) -> u32 {
        let is_dir = entry.get("isDir").and_then(Value::as_bool).unwrap_or(false);
        let mut attrs = FILE_ATTRIBUTE_READONLY.0;
        if is_dir {
            attrs |= FILE_ATTRIBUTE_DIRECTORY.0;
        }
        let name = entry.get("name").and_then(Value::as_str).unwrap_or("");
        if name.starts_with('.') {
            attrs |= FILE_ATTRIBUTE_HIDDEN.0;
        }
        attrs
    }

    fn fs_metadata_for(entry: &Value) -> CF_FS_METADATA {
        let mtime_ms = entry.get("mtime").and_then(Value::as_i64).unwrap_or(0);
        let ft = filetime_from_ms(mtime_ms);
        let is_dir = entry.get("isDir").and_then(Value::as_bool).unwrap_or(false);
        let size = if is_dir {
            0
        } else {
            entry.get("size").and_then(Value::as_u64).unwrap_or(0) as i64
        };
        CF_FS_METADATA {
            BasicInfo: FILE_BASIC_INFO {
                CreationTime: ft,
                LastAccessTime: ft,
                LastWriteTime: ft,
                ChangeTime: ft,
                FileAttributes: file_attributes(entry),
            },
            FileSize: size,
        }
    }

    fn valid_windows_name(name: &str) -> bool {
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.ends_with(['.', ' '])
            || name.chars().count() > 255
        {
            return false;
        }
        if name.chars().any(|ch| {
            ch < '\u{20}' || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        }) {
            return false;
        }
        let stem = name.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
        !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL"
                | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
                | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
        )
    }

    fn execute_transfer_placeholders(
        ctx: &TransferCtx,
        entries: &[Value],
        status: NTSTATUS,
    ) {
        let names: Vec<Vec<u16>> = entries
            .iter()
            .map(|entry| {
                let rel = entry.get("path").and_then(Value::as_str).unwrap_or("");
                let name = rel.rsplit('/').next().unwrap_or(rel);
                wide(name)
            })
            .collect();
        let identities: Vec<Vec<u8>> = entries
            .iter()
            .map(|entry| {
                entry
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .as_bytes()
                    .to_vec()
            })
            .collect();
        let mut placeholders: Vec<CF_PLACEHOLDER_CREATE_INFO> =
            Vec::with_capacity(entries.len());
        for (index, entry) in entries.iter().enumerate() {
            placeholders.push(CF_PLACEHOLDER_CREATE_INFO {
                RelativeFileName: PCWSTR(names[index].as_ptr()),
                FsMetadata: fs_metadata_for(entry),
                FileIdentity: identities[index].as_ptr() as *const std::ffi::c_void,
                FileIdentityLength: identities[index].len() as u32,
                Flags: CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC,
                Result: Default::default(),
                CreateUsn: 0,
            });
        }
        let op_info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_TRANSFER_PLACEHOLDERS,
            ConnectionKey: ctx.connection_key,
            TransferKey: ctx.transfer_key,
            CorrelationVector: ctx.correlation_ptr(),
            SyncStatus: std::ptr::null(),
            RequestKey: ctx.request_key,
        };
        let mut params: CF_OPERATION_PARAMETERS = unsafe { std::mem::zeroed() };
        params.ParamSize = std::mem::size_of::<CF_OPERATION_PARAMETERS>() as u32;
        params.Anonymous.TransferPlaceholders = CF_OPERATION_PARAMETERS_0_4 {
            Flags: CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_NONE,
            CompletionStatus: status,
            PlaceholderTotalCount: entries.len() as i64,
            PlaceholderArray: if entries.is_empty() {
                std::ptr::null_mut()
            } else {
                placeholders.as_mut_ptr()
            },
            PlaceholderCount: entries.len() as u32,
            EntriesProcessed: 0,
        };
        unsafe {
            if let Err(err) = CfExecute(&op_info, &mut params) {
                eprintln!("同步文件夹：返回占位符失败：{err}");
            }
        }
    }

    unsafe extern "system" fn cb_fetch_placeholders(
        info: *const CF_CALLBACK_INFO,
        _params: *const CF_CALLBACK_PARAMETERS,
    ) {
        let Some(shared) = shared() else { return };
        let Some(runtime) = runtime() else { return };
        let info = unsafe { *info };
        let ctx = TransferCtx::from_info(&info);
        let rel = match rel_from_info(&info, &shared.root) {
            Ok(rel) => rel,
            Err(err) => {
                set_error(format!("读取网盘目录失败：{err}"));
                execute_transfer_placeholders(&ctx, &[], STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE);
                return;
            }
        };
        runtime.spawn(async move {
            let listed = match crate::baidu::baidu_list_dir(shared.app.clone(), rel.clone()).await
            {
                Ok(value) => value,
                Err(err) => {
                    set_error(format!("读取网盘目录失败（{rel}）：{err}"));
                    execute_transfer_placeholders(
                        &ctx,
                        &[],
                        if err.contains("授权") {
                            STATUS_ACCESS_DENIED
                        } else {
                            STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE
                        },
                    );
                    return;
                }
            };
            let entries = filter_entries(listed);
            if let Ok(mut cache) = shared.listings.lock() {
                cache.insert(rel, (Instant::now(), entries.clone()));
            }
            execute_transfer_placeholders(&ctx, &entries, NTSTATUS(0));
        });
    }

    fn filter_entries(listed: Value) -> Vec<Value> {
        let Some(items) = listed.as_array() else {
            return Vec::new();
        };
        let mut seen = HashSet::new();
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            if !valid_windows_name(name) {
                eprintln!("同步文件夹：跳过 Windows 不支持的名称：{name}");
                continue;
            }
            let key = name.to_lowercase();
            if !seen.insert(key) {
                eprintln!("同步文件夹：跳过大小写冲突名称：{name}");
                continue;
            }
            out.push(item.clone());
        }
        out
    }

    fn respond_transfer_data(
        ctx: &TransferCtx,
        offset: u64,
        bytes: Option<&[u8]>,
        status: NTSTATUS,
    ) {
        let op_info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_TRANSFER_DATA,
            ConnectionKey: ctx.connection_key,
            TransferKey: ctx.transfer_key,
            CorrelationVector: ctx.correlation_ptr(),
            SyncStatus: std::ptr::null(),
            RequestKey: ctx.request_key,
        };
        let mut params: CF_OPERATION_PARAMETERS = unsafe { std::mem::zeroed() };
        params.ParamSize = std::mem::size_of::<CF_OPERATION_PARAMETERS>() as u32;
        params.Anonymous.TransferData = CF_OPERATION_PARAMETERS_0_0 {
            Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
            CompletionStatus: status,
            Buffer: bytes
                .map(|b| b.as_ptr() as *const std::ffi::c_void)
                .unwrap_or(std::ptr::null()),
            Offset: offset as i64,
            Length: bytes.map(|b| b.len() as i64).unwrap_or(0),
        };
        unsafe {
            if let Err(err) = CfExecute(&op_info, &mut params) {
                eprintln!("同步文件夹：返回文件数据失败：{err}");
            }
        }
    }

    unsafe extern "system" fn cb_fetch_data(
        info: *const CF_CALLBACK_INFO,
        params: *const CF_CALLBACK_PARAMETERS,
    ) {
        let Some(shared) = shared() else { return };
        let Some(runtime) = runtime() else { return };
        let info = unsafe { *info };
        let fetch = unsafe { (*params).Anonymous.FetchData };
        let ctx = TransferCtx::from_info(&info);
        let offset = fetch.RequiredFileOffset.max(0) as u64;
        let length = fetch.RequiredLength.max(0) as u64;
        let rel = match rel_from_info(&info, &shared.root) {
            Ok(rel) => rel,
            Err(err) => {
                eprintln!("同步文件夹：{err}");
                respond_transfer_data(&ctx, offset, None, STATUS_UNSUCCESSFUL);
                return;
            }
        };
        if length == 0 || rel.is_empty() {
            respond_transfer_data(&ctx, offset, None, STATUS_UNSUCCESSFUL);
            return;
        }
        runtime.spawn(async move {
            if shared.is_cancelled(ctx.transfer_key) {
                return;
            }
            match fetch_range(&shared, &rel, offset, length).await {
                Ok(bytes) => {
                    if shared.is_cancelled(ctx.transfer_key) {
                        return;
                    }
                    respond_transfer_data(&ctx, offset, Some(&bytes), NTSTATUS(0));
                }
                Err(err) => {
                    eprintln!("同步文件夹：下载 {rel} 失败：{err}");
                    respond_transfer_data(
                        &ctx,
                        offset,
                        None,
                        if err.contains("授权") {
                            STATUS_ACCESS_DENIED
                        } else {
                            STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE
                        },
                    );
                }
            }
        });
    }

    unsafe extern "system" fn cb_cancel_fetch_data(
        info: *const CF_CALLBACK_INFO,
        params: *const CF_CALLBACK_PARAMETERS,
    ) {
        let Some(shared) = shared() else { return };
        let info = unsafe { *info };
        let cancel = unsafe { (*params).Anonymous.Cancel };
        let range = unsafe { cancel.Anonymous.FetchData };
        let length = range.Length.max(0) as u64;
        let offset = range.FileOffset.max(0) as u64;
        let mut guard = match shared.cancelled.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        if length == 0 {
            guard.insert(info.TransferKey);
        } else {
            let _ = offset;
            guard.insert(info.TransferKey);
        }
    }

    fn execute_ack_dehydrate(info: &CF_CALLBACK_INFO) {
        let op_info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_ACK_DEHYDRATE,
            ConnectionKey: info.ConnectionKey,
            TransferKey: info.TransferKey,
            CorrelationVector: info.CorrelationVector,
            SyncStatus: std::ptr::null(),
            RequestKey: info.RequestKey,
        };
        let mut params: CF_OPERATION_PARAMETERS = unsafe { std::mem::zeroed() };
        params.ParamSize = std::mem::size_of::<CF_OPERATION_PARAMETERS>() as u32;
        params.Anonymous.AckDehydrate = CF_OPERATION_PARAMETERS_0_5 {
            Flags: CF_OPERATION_ACK_DEHYDRATE_FLAG_NONE,
            CompletionStatus: NTSTATUS(0),
            FileIdentity: info.FileIdentity,
            FileIdentityLength: info.FileIdentityLength,
        };
        unsafe {
            if let Err(err) = CfExecute(&op_info, &mut params) {
                eprintln!("同步文件夹：确认释放空间失败：{err}");
            }
        }
    }

    unsafe extern "system" fn cb_notify_dehydrate(
        info: *const CF_CALLBACK_INFO,
        _params: *const CF_CALLBACK_PARAMETERS,
    ) {
        if info.is_null() {
            return;
        }
        execute_ack_dehydrate(unsafe { &*info });
    }

    fn execute_ack_delete(info: &CF_CALLBACK_INFO, status: NTSTATUS) {
        let op_info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_ACK_DELETE,
            ConnectionKey: info.ConnectionKey,
            TransferKey: info.TransferKey,
            CorrelationVector: info.CorrelationVector,
            SyncStatus: std::ptr::null(),
            RequestKey: info.RequestKey,
        };
        let mut params: CF_OPERATION_PARAMETERS = unsafe { std::mem::zeroed() };
        params.ParamSize = std::mem::size_of::<CF_OPERATION_PARAMETERS>() as u32;
        params.Anonymous.AckDelete = CF_OPERATION_PARAMETERS_0_7 {
            Flags: CF_OPERATION_ACK_DELETE_FLAG_NONE,
            CompletionStatus: status,
        };
        unsafe {
            let _ = CfExecute(&op_info, &mut params);
        }
    }

    fn execute_ack_rename(info: &CF_CALLBACK_INFO, status: NTSTATUS) {
        let op_info = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_ACK_RENAME,
            ConnectionKey: info.ConnectionKey,
            TransferKey: info.TransferKey,
            CorrelationVector: info.CorrelationVector,
            SyncStatus: std::ptr::null(),
            RequestKey: info.RequestKey,
        };
        let mut params: CF_OPERATION_PARAMETERS = unsafe { std::mem::zeroed() };
        params.ParamSize = std::mem::size_of::<CF_OPERATION_PARAMETERS>() as u32;
        params.Anonymous.AckRename = CF_OPERATION_PARAMETERS_0_6 {
            Flags: CF_OPERATION_ACK_RENAME_FLAG_NONE,
            CompletionStatus: status,
        };
        unsafe {
            let _ = CfExecute(&op_info, &mut params);
        }
    }

    unsafe extern "system" fn cb_notify_delete(
        info: *const CF_CALLBACK_INFO,
        _params: *const CF_CALLBACK_PARAMETERS,
    ) {
        if info.is_null() {
            return;
        }
        execute_ack_delete(unsafe { &*info }, STATUS_CLOUD_FILE_ACCESS_DENIED);
    }

    unsafe extern "system" fn cb_notify_rename(
        info: *const CF_CALLBACK_INFO,
        _params: *const CF_CALLBACK_PARAMETERS,
    ) {
        if info.is_null() {
            return;
        }
        execute_ack_rename(unsafe { &*info }, STATUS_CLOUD_FILE_ACCESS_DENIED);
    }

    async fn resolve_dlink_cached(
        shared: &ProviderShared,
        rel: &str,
    ) -> Result<(String, u64), String> {
        if let Ok(cache) = shared.dlinks.lock() {
            if let Some(entry) = cache.get(rel) {
                if entry.fetched_at.elapsed() < DLINK_TTL {
                    return Ok((entry.dlink.clone(), entry.size));
                }
            }
        }
        let cfg = crate::baidu::ensure_config(&shared.app, false)?;
        let Some((dlink, size)) = crate::baidu::resolve_dlink(&shared.app, &cfg, rel).await?
        else {
            return Err(format!("百度网盘文件不存在：{rel}"));
        };
        if let Ok(mut cache) = shared.dlinks.lock() {
            cache.insert(
                rel.to_string(),
                CachedDlink {
                    dlink: dlink.clone(),
                    size,
                    fetched_at: Instant::now(),
                },
            );
        }
        Ok((dlink, size))
    }

    async fn fetch_range(
        shared: &Arc<ProviderShared>,
        rel: &str,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, String> {
        if length == 0 {
            return Ok(Vec::new());
        }
        let first_index = offset / BLOCK_SIZE;
        let last_index = (offset + length - 1) / BLOCK_SIZE;
        let mut out = Vec::with_capacity(length as usize);
        for index in first_index..=last_index {
            let block = fetch_block(shared, rel, index).await?;
            let block_start = index * BLOCK_SIZE;
            let want_start = offset.max(block_start);
            let want_end = (offset + length).min(block_start + block.len() as u64);
            if want_start >= want_end {
                continue;
            }
            let rel_start = (want_start - block_start) as usize;
            let rel_end = (want_end - block_start) as usize;
            if rel_end > block.len() {
                return Err(format!("百度网盘范围读取不足：{rel}"));
            }
            out.extend_from_slice(&block[rel_start..rel_end]);
        }
        Ok(out)
    }

    async fn fetch_block(
        shared: &Arc<ProviderShared>,
        rel: &str,
        index: u64,
    ) -> Result<Arc<Vec<u8>>, String> {
        if let Ok(cache) = shared.blocks.lock() {
            if let Some(data) = cache.get(rel, index) {
                return Ok(data);
            }
        }
        let (mut dlink, size) = resolve_dlink_cached(shared, rel).await?;
        if size == 0 {
            return Err(format!("百度网盘文件为空：{rel}"));
        }
        let start = index * BLOCK_SIZE;
        if start >= size {
            return Err(format!("读取位置超出文件大小：{rel}"));
        }
        let end = (start + BLOCK_SIZE - 1).min(size - 1);
        let mut response =
            crate::baidu::fetch_remote_range(&shared.app, &dlink, start, end, false).await?;
        if response.status == 401 || response.status == 403 {
            let cfg = crate::baidu::ensure_config(&shared.app, true)?;
            let Some((fresh, _)) = crate::baidu::resolve_dlink(&shared.app, &cfg, rel).await?
            else {
                return Err(format!("百度网盘文件不存在：{rel}"));
            };
            dlink = fresh;
            if let Ok(mut cache) = shared.dlinks.lock() {
                cache.insert(
                    rel.to_string(),
                    CachedDlink {
                        dlink: dlink.clone(),
                        size,
                        fetched_at: Instant::now(),
                    },
                );
            }
            response =
                crate::baidu::fetch_remote_range(&shared.app, &dlink, start, end, true).await?;
        }
        if response.status >= 400 {
            return Err(format!("百度网盘下载失败：HTTP {}", response.status));
        }
        let expected = (end - start + 1) as usize;
        if response.bytes.len() < expected {
            return Err(format!("百度网盘下载数据不完整：{rel}"));
        }
        if response.bytes.len() > expected {
            response.bytes.truncate(expected);
        }
        let data = Arc::new(response.bytes);
        if let Ok(mut cache) = shared.blocks.lock() {
            cache.insert(rel, index, data.clone());
        }
        Ok(data)
    }

    fn entry_for_segment(
        app: &AppHandle,
        parent_rel: &str,
        name: &str,
    ) -> Result<Value, String> {
        if let Some(found) = crate::baidu::baidu_list_dir_entry_blocking(app, parent_rel, name)? {
            return Ok(found);
        }
        Err(format!(
            "网盘路径不存在：{}",
            if parent_rel.is_empty() {
                name.to_string()
            } else {
                format!("{parent_rel}/{name}")
            }
        ))
    }

    fn create_placeholder_locked(
        app: &AppHandle,
        folder: &Path,
        parent_rel: &str,
        name: &str,
    ) -> Result<(), String> {
        let parent_path = if parent_rel.is_empty() {
            folder.to_path_buf()
        } else {
            folder.join(parent_rel)
        };
        let entry = entry_for_segment(app, parent_rel, name)?;
        let child_rel = if parent_rel.is_empty() {
            name.to_string()
        } else {
            format!("{parent_rel}/{name}")
        };
        let name_wide = wide(name);
        let identity = child_rel.as_bytes();
        let mut info = CF_PLACEHOLDER_CREATE_INFO {
            RelativeFileName: PCWSTR(name_wide.as_ptr()),
            FsMetadata: fs_metadata_for(&entry),
            FileIdentity: identity.as_ptr() as *const std::ffi::c_void,
            FileIdentityLength: identity.len() as u32,
            Flags: CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC,
            Result: Default::default(),
            CreateUsn: 0,
        };
        let parent_wide = wide_path(&parent_path);
        let mut processed = 0u32;
        unsafe {
            CfCreatePlaceholders(
                PCWSTR(parent_wide.as_ptr()),
                std::slice::from_mut(&mut info),
                CF_CREATE_FLAG_NONE,
                Some(&mut processed),
            )
            .map_err(|e| format!("创建占位符失败（{child_rel}）：{e}"))?;
        }
        Ok(())
    }

    pub(super) fn ensure_placeholder(app: &AppHandle, rel: &str) -> Result<PathBuf, String> {
        let rel = crate::baidu::normalize_rel(rel, false)?;
        let folder = super::sync_folder(app)?;
        let target = folder.join(&rel);
        if target.exists() {
            return Ok(target);
        }
        let shared = shared().ok_or_else(|| "同步文件夹尚未连接".to_string())?;
        if shared
            .connection
            .lock()
            .map(|guard| guard.is_none())
            .unwrap_or(true)
        {
            return Err("同步文件夹尚未连接".into());
        }
        let segments: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        let mut parent_rel = String::new();
        for segment in segments {
            let child_path = if parent_rel.is_empty() {
                folder.join(segment)
            } else {
                folder.join(&parent_rel).join(segment)
            };
            if !child_path.exists() {
                create_placeholder_locked(app, &folder, &parent_rel, segment)?;
            }
            if parent_rel.is_empty() {
                parent_rel = segment.to_string();
            } else {
                parent_rel = format!("{parent_rel}/{segment}");
            }
        }
        if target.exists() {
            Ok(target)
        } else {
            Err(format!("同步文件夹中未生成路径：{rel}"))
        }
    }

    pub(super) fn hydrate_rel(app: &AppHandle, rel: &str) -> Result<(), String> {
        let path = ensure_placeholder(app, rel)?;
        hydrate_path(&path)
    }

    fn hydrate_path(path: &Path) -> Result<(), String> {
        if !path.is_file() {
            return Ok(());
        }
        let mut file = fs::File::open(path).map_err(|e| format!("打开同步文件失败：{e}"))?;
        let mut buffer = vec![0u8; 256 * 1024];
        loop {
            let read = file
                .read(&mut buffer)
                .map_err(|e| format!("读取同步文件失败：{e}"))?;
            if read == 0 {
                break;
            }
        }
        Ok(())
    }

    fn update_placeholder_from_entry(path: &Path, rel: &str, entry: &Value) {
        if entry.get("isDir").and_then(Value::as_bool).unwrap_or(false) {
            return;
        }
        let wide = wide_path(path);
        let handle = unsafe {
            CfOpenFileWithOplock(
                PCWSTR(wide.as_ptr()),
                CF_OPEN_FILE_FLAG_WRITE_ACCESS,
            )
            .or_else(|_| CfOpenFileWithOplock(PCWSTR(wide.as_ptr()), CF_OPEN_FILE_FLAG_NONE))
        };
        let Ok(handle) = handle else { return };
        let metadata = fs_metadata_for(entry);
        let identity = rel.as_bytes();
        let mut usn = 0i64;
        let flags = CF_UPDATE_FLAGS(
            CF_UPDATE_FLAG_MARK_IN_SYNC.0 | CF_UPDATE_FLAG_DEHYDRATE.0,
        );
        unsafe {
            if let Err(err) = CfUpdatePlaceholder(
                handle,
                Some(&metadata as *const CF_FS_METADATA),
                Some(identity.as_ptr() as *const std::ffi::c_void),
                identity.len() as u32,
                None,
                flags,
                Some(&mut usn),
                None,
            ) {
                eprintln!("同步文件夹：刷新占位符失败（{rel}）：{err}");
            }
            CfCloseHandle(handle);
        }
    }

    fn clear_readonly_and_remove(path: &Path) -> bool {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return false;
        };
        if meta.is_dir() {
            if let Ok(entries) = fs::read_dir(path) {
                for entry in entries.flatten() {
                    clear_readonly_and_remove(&entry.path());
                }
            }
            let wide = wide_path(path);
            unsafe {
                let _ = SetFileAttributesW(PCWSTR(wide.as_ptr()), FILE_ATTRIBUTE_NORMAL);
            }
            return fs::remove_dir(path).is_ok();
        }
        let wide = wide_path(path);
        unsafe {
            let _ = SetFileAttributesW(PCWSTR(wide.as_ptr()), FILE_ATTRIBUTE_NORMAL);
        }
        fs::remove_file(path).is_ok()
    }

    pub(super) fn notify_remote_change(app: &AppHandle, rels: &[String]) {
        let _ = app;
        let Some(shared) = shared() else { return };
        for rel in rels {
            let normalized = match crate::baidu::normalize_rel(rel, false) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let path = shared.root.join(&normalized);
            if fs::symlink_metadata(&path).is_err() {
                continue;
            }
            let parent = normalized
                .rsplit_once('/')
                .map(|(p, _)| p.to_string())
                .unwrap_or_default();
            let name = normalized.rsplit('/').next().unwrap_or("");
            match crate::baidu::baidu_list_dir_entry_blocking(&shared.app, &parent, name) {
                Ok(Some(entry)) => {
                    if entry.get("isDir").and_then(Value::as_bool).unwrap_or(false) {
                        // 目录暂不更新占位符，清空元数据缓存后由下次枚举刷新。
                    } else {
                        update_placeholder_from_entry(&path, &normalized, &entry);
                    }
                }
                Ok(None) => {
                    let _ = clear_readonly_and_remove(&path);
                }
                Err(err) => {
                    eprintln!("同步文件夹：刷新远端状态失败（{normalized}）：{err}");
                }
            }
        }
        if let Ok(mut cache) = shared.listings.lock() {
            if rels.is_empty() {
                cache.clear();
            } else {
                for rel in rels {
                    let parent = rel.rsplit_once('/').map(|(p, _)| p.to_string()).unwrap_or_default();
                    cache.remove(&parent);
                    cache.remove(rel);
                    let _ = crate::baidu::normalize_rel(rel, false);
                }
            }
        }
        if let Ok(mut cache) = shared.dlinks.lock() {
            for rel in rels {
                cache.remove(rel);
            }
        }
        if let Ok(mut cache) = shared.blocks.lock() {
            if rels.is_empty() {
                cache.blocks.clear();
                cache.bytes = 0;
            } else {
                cache.blocks.retain(|(key, _), _| !rels.iter().any(|rel| rel == key));
                cache.bytes = cache.blocks.values().map(|(data, _)| data.len()).sum();
            }
        }
        if let Ok(mut cancelled) = shared.cancelled.lock() {
            cancelled.clear();
        };
    }

    pub(super) fn refresh(app: &AppHandle, rel: &str) {
        notify_remote_change(app, &[rel.to_string()]);
    }

    fn dehydrate_path(path: &Path) -> Option<u64> {
        let wide = wide_path(path);
        let size = placeholder_on_disk_size(path).unwrap_or(0);
        let handle = unsafe {
            CfOpenFileWithOplock(PCWSTR(wide.as_ptr()), CF_OPEN_FILE_FLAG_NONE).ok()?
        };
        let result = unsafe {
            CfDehydratePlaceholder(handle, 0, -1, CF_DEHYDRATE_FLAG_NONE, None)
        };
        unsafe {
            CfCloseHandle(handle);
        }
        if result.is_ok() && size > 0 {
            Some(size)
        } else if result.is_ok() {
            Some(0)
        } else {
            None
        }
    }

    fn walk_dehydrate(path: &Path, files: &mut u64, bytes: &mut u64) {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return;
        };
        if meta.is_dir() {
            if let Ok(entries) = fs::read_dir(path) {
                for entry in entries.flatten() {
                    walk_dehydrate(&entry.path(), files, bytes);
                }
            }
            return;
        }
        if let Some(freed) = dehydrate_path(path) {
            *files += 1;
            *bytes += freed;
        }
    }

    pub(super) fn dehydrate_rel(app: &AppHandle, rel: &str) -> Result<(), String> {
        let normalized = crate::baidu::normalize_rel(rel, false)?;
        let path = super::sync_folder(app)?.join(normalized);
        if !path.is_file() {
            return Ok(());
        }
        let _ = dehydrate_path(&path);
        Ok(())
    }

    pub(super) fn free_space(app: &AppHandle, rel: &str) -> Result<(u64, u64), String> {
        let folder = super::sync_folder(app)?;
        let path = if rel.trim().is_empty() {
            folder
        } else {
            let normalized = crate::baidu::normalize_rel(rel, false)?;
            folder.join(normalized)
        };
        if !path.exists() {
            return Err("指定路径不存在".into());
        }
        let mut files = 0u64;
        let mut bytes = 0u64;
        walk_dehydrate(&path, &mut files, &mut bytes);
        Ok((files, bytes))
    }

    pub(super) fn placeholder_on_disk_size(path: &Path) -> Option<u64> {
        let wide = wide_path(path);
        let handle = unsafe {
            CfOpenFileWithOplock(PCWSTR(wide.as_ptr()), CF_OPEN_FILE_FLAG_NONE).ok()?
        };
        #[repr(C, align(8))]
        struct Aligned([u8; 2048]);
        let mut buffer = Aligned([0u8; 2048]);
        let mut returned = 0u32;
        let result = unsafe {
            CfGetPlaceholderInfo(
                handle,
                CF_PLACEHOLDER_INFO_STANDARD,
                buffer.0.as_mut_ptr() as *mut std::ffi::c_void,
                buffer.0.len() as u32,
                Some(&mut returned),
            )
        };
        let value = if result.is_ok() && returned as usize >= std::mem::size_of::<CF_PLACEHOLDER_STANDARD_INFO>() {
            let info = unsafe { &*(buffer.0.as_ptr() as *const CF_PLACEHOLDER_STANDARD_INFO) };
            if info.OnDiskDataSize > 0 {
                Some(info.OnDiskDataSize as u64)
            } else {
                Some(0)
            }
        } else {
            None
        };
        unsafe {
            CfCloseHandle(handle);
        }
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vfs_config_default_is_empty() {
        let cfg = VfsConfig::default();
        assert!(cfg.folder.is_none());
    }

    #[test]
    fn rel_from_paths_strips_sync_root_for_volume_paths() {
        let root = Path::new(r"C:\Users\41051\Documents\个人工作台");
        assert_eq!(
            rel_from_paths(root, r"\Users\41051\Documents\个人工作台").unwrap(),
            ""
        );
        assert_eq!(
            rel_from_paths(root, r"\Users\41051\Documents\个人工作台\笔记\index.json").unwrap(),
            "笔记/index.json"
        );
        assert_eq!(
            rel_from_paths(root, r"C:\Users\41051\Documents\个人工作台\音乐").unwrap(),
            "音乐"
        );
        assert_eq!(
            rel_from_paths(
                root,
                r"\Device\HarddiskVolume3\Users\41051\Documents\个人工作台\书籍"
            )
            .unwrap(),
            "书籍"
        );
        assert!(rel_from_paths(root, r"\Users\41051\Documents\其他目录").is_err());
    }

    #[test]
    fn rel_from_paths_handles_custom_root() {
        let root = Path::new(r"D:\Sync\JT");
        assert_eq!(rel_from_paths(root, r"\Sync\JT").unwrap(), "");
        assert_eq!(rel_from_paths(root, r"\Sync\JT\.db\笔记\index.json").unwrap(), ".db/笔记/index.json");
        assert_eq!(rel_from_paths(root, r"D:\Sync\JT\a").unwrap(), "a");
        assert!(rel_from_paths(root, r"\Sync\Other\a").is_err());
    }
}
