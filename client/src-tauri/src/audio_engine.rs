//! 音乐播放引擎：Windows 使用 libmpv，Android 使用 Media3 ExoPlayer。
//!
//! Windows 侧通过动态加载 `libmpv-2.dll` 避免编译期链接依赖；Android 侧的命令转发给
//! Kotlin `AudioEnginePlugin`（Media3 ExoPlayer）；其他平台返回不可用，前端自动回退到
//! WebView HTMLAudio。

#![cfg_attr(target_os = "android", allow(dead_code))]

use serde::Serialize;
use serde_json::{json, Value};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "windows")]
use tauri::Manager;
#[cfg(target_os = "android")]
use serde::Deserialize;
#[cfg(target_os = "android")]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(target_os = "android")]
use std::sync::Arc;
#[cfg(target_os = "android")]
use std::time::Duration;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;
#[cfg(target_os = "android")]
use tauri::Emitter;
use tauri::AppHandle;

#[cfg(target_os = "android")]
static ANDROID_ENGINE_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

/// Android 原生音频引擎插件（Media3 ExoPlayer）。
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("audio-engine")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    _api.register_android_plugin("com.jt.workbench", "AudioEnginePlugin")?;
                let _ = ANDROID_ENGINE_HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
async fn android_engine_value(command: &str, payload: Value) -> Result<Value, String> {
    let handle = ANDROID_ENGINE_HANDLE
        .get()
        .ok_or_else(|| "Android 音频引擎尚未初始化".to_string())?;
    handle
        .run_mobile_plugin_async::<Value>(command, payload)
        .await
        .map_err(|e| format!("Android 音频引擎调用失败：{e}"))
}

#[cfg(target_os = "android")]
async fn android_engine_call(command: &str, payload: Value) -> Result<(), String> {
    android_engine_value(command, payload).await.map(|_| ())
}

#[cfg(target_os = "android")]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeQueueTrack {
    #[serde(default)]
    id: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
    #[serde(default)]
    album: String,
    #[serde(default)]
    duration_ms: Option<i64>,
}

#[cfg(target_os = "android")]
struct NativeQueueState {
    generation: u64,
    sequence: Vec<NativeQueueTrack>,
    loop_all: bool,
    cancel: Arc<AtomicBool>,
}

#[cfg(target_os = "android")]
static NATIVE_QUEUE: OnceLock<Mutex<Option<NativeQueueState>>> = OnceLock::new();
#[cfg(target_os = "android")]
static NATIVE_QUEUE_GEN: AtomicU64 = AtomicU64::new(0);

#[cfg(target_os = "android")]
fn native_queue_slot() -> &'static Mutex<Option<NativeQueueState>> {
    NATIVE_QUEUE.get_or_init(|| Mutex::new(None))
}

#[cfg(target_os = "android")]
fn cancel_native_queue() {
    NATIVE_QUEUE_GEN.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut guard) = native_queue_slot().lock() {
        if let Some(old) = guard.take() {
            old.cancel.store(true, Ordering::Relaxed);
        }
    }
}

#[cfg(target_os = "android")]
fn peek_native_queue(generation: u64) -> Option<(Vec<NativeQueueTrack>, bool)> {
    let guard = native_queue_slot().lock().ok()?;
    let state = guard.as_ref()?;
    if state.generation != generation || state.cancel.load(Ordering::Relaxed) {
        return None;
    }
    Some((state.sequence.clone(), state.loop_all))
}

#[cfg(target_os = "android")]
fn pick_next_native_track(
    current_id: &str,
    sequence: &[NativeQueueTrack],
    loop_all: bool,
) -> Option<NativeQueueTrack> {
    if sequence.is_empty() {
        return None;
    }
    if let Some(position) = sequence.iter().position(|track| track.id == current_id) {
        if position + 1 < sequence.len() {
            return sequence.get(position + 1).cloned();
        }
        if loop_all {
            return sequence.first().cloned();
        }
        return None;
    }
    sequence.first().cloned()
}

#[cfg(target_os = "android")]
async fn run_native_queue_worker(
    app: AppHandle,
    generation: u64,
    cancel: Arc<AtomicBool>,
) {
    let mut last_applied_key: Option<String> = None;
    let mut retry_after: Option<(String, tokio::time::Instant)> = None;
    loop {
        if cancel.load(Ordering::Relaxed)
            || NATIVE_QUEUE_GEN.load(Ordering::SeqCst) != generation
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(450)).await;
        if cancel.load(Ordering::Relaxed)
            || NATIVE_QUEUE_GEN.load(Ordering::SeqCst) != generation
        {
            return;
        }
        let state = match android_engine_value("state", json!({})).await {
            Ok(value) => value,
            Err(_) => continue,
        };
        let current_id = state
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if current_id.is_empty() {
            continue;
        }
        let eof = state.get("eof").and_then(Value::as_bool).unwrap_or(false);
        let playlist_pos = state
            .get("playlistPos")
            .and_then(Value::as_i64)
            .unwrap_or(-1);
        let Some((sequence, loop_all)) = peek_native_queue(generation) else {
            return;
        };
        let Some(next) = pick_next_native_track(&current_id, &sequence, loop_all) else {
            return;
        };
        let current_key = format!("{current_id}|{playlist_pos}");
        if let Some(path) = crate::music::cached_audio_path_for_track(
            &app,
            &next.id,
            &next.path,
            &next.version,
            next.format.as_deref(),
        ) {
            let path_text = match path.to_str() {
                Some(text) => text.to_string(),
                None => continue,
            };
            let applied_key = format!("{current_key}|{}|{path_text}", next.id);
            if last_applied_key.as_deref() != Some(applied_key.as_str()) {
                let payload = json!({
                    "path": path_text,
                    "id": next.id.clone(),
                    "title": next.title.clone(),
                    "artist": next.artist.clone(),
                    "album": next.album.clone(),
                    "durationMs": next.duration_ms.unwrap_or(0),
                    "autoPlay": eof,
                });
                match android_engine_call("setNext", payload).await {
                    Ok(()) => {
                        last_applied_key = Some(applied_key);
                        retry_after = None;
                    }
                    Err(_) => {
                        retry_after = Some((
                            next.id.clone(),
                            tokio::time::Instant::now() + Duration::from_secs(2),
                        ));
                    }
                }
            } else if let Some(after_next) =
                pick_next_native_track(&next.id, &sequence, loop_all)
            {
                if after_next.id != next.id
                    && crate::music::cached_audio_path_for_track(
                        &app,
                        &after_next.id,
                        &after_next.path,
                        &after_next.version,
                        after_next.format.as_deref(),
                    )
                    .is_none()
                    && !retry_after
                        .as_ref()
                        .is_some_and(|(id, at)| id == &after_next.id && tokio::time::Instant::now() < *at)
                {
                    let keep_ids = if current_id.is_empty() {
                        vec![after_next.id.clone()]
                    } else {
                        vec![current_id.clone()]
                    };
                    let result = crate::music::prefetch_music_cache(
                        app.clone(),
                        after_next.id.clone(),
                        after_next.path.clone(),
                        after_next.version.clone(),
                        after_next.format.clone(),
                        keep_ids,
                        cancel.clone(),
                    )
                    .await;
                    if cancel.load(Ordering::Relaxed)
                        || NATIVE_QUEUE_GEN.load(Ordering::SeqCst) != generation
                    {
                        return;
                    }
                    match result {
                        Ok(value)
                            if value
                                .get("cachedSize")
                                .and_then(Value::as_u64)
                                .unwrap_or(0)
                                > 0 =>
                        {
                            let _ = app.emit(
                                "music-auto-cache-item",
                                json!({
                                    "id": after_next.id,
                                    "result": value,
                                    "lyricCached": false,
                                    "lyricCachedVersion": Value::Null,
                                    "done": 1,
                                    "total": 1,
                                    "title": after_next.title,
                                }),
                            );
                            retry_after = None;
                        }
                        _ => {
                            retry_after = Some((
                                after_next.id,
                                tokio::time::Instant::now() + Duration::from_secs(5),
                            ));
                        }
                    }
                }
            }
            continue;
        }
        if retry_after
            .as_ref()
            .is_some_and(|(id, at)| id == &next.id && tokio::time::Instant::now() < *at)
        {
            continue;
        }
        let keep_ids = if current_id.is_empty() {
            vec![next.id.clone()]
        } else {
            vec![current_id.clone()]
        };
        let result = crate::music::prefetch_music_cache(
            app.clone(),
            next.id.clone(),
            next.path.clone(),
            next.version.clone(),
            next.format.clone(),
            keep_ids,
            cancel.clone(),
        )
        .await;
        if cancel.load(Ordering::Relaxed)
            || NATIVE_QUEUE_GEN.load(Ordering::SeqCst) != generation
        {
            return;
        }
        match result {
            Ok(value)
                if value
                    .get("cachedSize")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    > 0 =>
            {
                let _ = app.emit(
                    "music-auto-cache-item",
                    json!({
                        "id": next.id.clone(),
                        "result": value,
                        "lyricCached": false,
                        "lyricCachedVersion": Value::Null,
                        "done": 1,
                        "total": 1,
                        "title": next.title.clone(),
                    }),
                );
                retry_after = None;
                last_applied_key = None;
            }
            _ => {
                retry_after = Some((
                    next.id.clone(),
                    tokio::time::Instant::now() + Duration::from_secs(3),
                ));
            }
        }
    }
}

/// 同步 Android 原生队列的后续播放顺序；后台由 Rust 持续预取下一首并通知 ExoPlayer，
/// 即使 WebView 暂停轮询也能自动续播。
#[tauri::command]
pub async fn audio_engine_queue_sync(
    app: AppHandle,
    current_id: String,
    sequence: Vec<Value>,
    loop_all: Option<bool>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = current_id;
        let tracks: Vec<NativeQueueTrack> = sequence
            .into_iter()
            .filter_map(|value| serde_json::from_value::<NativeQueueTrack>(value).ok())
            .filter(|track| {
                !track.id.trim().is_empty()
                    && !track.path.trim().is_empty()
                    && !track.version.trim().is_empty()
            })
            .collect();
        let has_tracks = !tracks.is_empty();
        let generation = NATIVE_QUEUE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut guard = native_queue_slot()
                .lock()
                .map_err(|_| "原生播放队列状态锁失败".to_string())?;
            if let Some(old) = guard.take() {
                old.cancel.store(true, Ordering::Relaxed);
            }
            if has_tracks {
                *guard = Some(NativeQueueState {
                    generation,
                    sequence: tracks,
                    loop_all: loop_all.unwrap_or(false),
                    cancel: cancel.clone(),
                });
            }
        }
        if !has_tracks {
            return Ok(());
        }
        tauri::async_runtime::spawn(run_native_queue_worker(app, generation, cancel));
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, current_id, sequence, loop_all);
        Ok(())
    }
}

const MPV_FORMAT_FLAG: c_int = 3;
const MPV_FORMAT_INT64: c_int = 4;
const MPV_FORMAT_DOUBLE: c_int = 5;

const AUDIO_FX_FREQS: [f64; 10] = [
    31.0, 62.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

type FnCreate = unsafe extern "C" fn() -> *mut c_void;
type FnInitialize = unsafe extern "C" fn(*mut c_void) -> c_int;
type FnTerminateDestroy = unsafe extern "C" fn(*mut c_void);
type FnSetOptionString = unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type FnSetPropertyString = unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type FnGetProperty =
    unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int;
type FnGetPropertyString = unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_char;
type FnFree = unsafe extern "C" fn(*mut c_void);
type FnCommand = unsafe extern "C" fn(*mut c_void, *mut *const c_char) -> c_int;
type FnErrorString = unsafe extern "C" fn(c_int) -> *const c_char;

struct MpvApi {
    _library: libloading::Library,
    create: FnCreate,
    initialize: FnInitialize,
    terminate_destroy: FnTerminateDestroy,
    set_option_string: FnSetOptionString,
    set_property_string: FnSetPropertyString,
    get_property: FnGetProperty,
    get_property_string: FnGetPropertyString,
    free: FnFree,
    command: FnCommand,
    error_string: FnErrorString,
}

struct MpvInner {
    api: MpvApi,
    ctx: *mut c_void,
    exclusive: bool,
    fx: Value,
    replaygain: String,
}

unsafe impl Send for MpvInner {}

enum EngineSlot {
    Uninitialized,
    Unavailable(String),
    Ready(MpvInner),
}

static ENGINE: OnceLock<Mutex<EngineSlot>> = OnceLock::new();

fn engine_slot() -> &'static Mutex<EngineSlot> {
    ENGINE.get_or_init(|| Mutex::new(EngineSlot::Uninitialized))
}

fn is_supported_platform() -> bool {
    cfg!(target_os = "windows")
}

fn library_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(override_path) = std::env::var("JT_MPV_LIBRARY") {
        let path = PathBuf::from(override_path.trim());
        if path.is_file() {
            return Ok(path);
        }
    }
    #[cfg(target_os = "windows")]
    {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(dir) = app.path().resource_dir() {
            candidates.push(dir.join("libmpv-2.dll"));
            candidates.push(dir.join("resources").join("libmpv-2.dll"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("libmpv-2.dll"));
                candidates.push(dir.join("resources").join("libmpv-2.dll"));
            }
        }
        for candidate in candidates {
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
        return Ok(PathBuf::from("libmpv-2.dll"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("当前平台不使用 libmpv 播放引擎".into())
    }
}

fn load_api(app: &AppHandle) -> Result<MpvApi, String> {
    let path = library_path(app)?;
    let library = unsafe { libloading::Library::new(&path) }
        .map_err(|e| format!("加载 libmpv 失败（{}）：{e}", path.display()))?;
    unsafe {
        macro_rules! sym {
            ($name:literal, $ty:ty) => {{
                let symbol = library
                    .get::<std::mem::MaybeUninit<$ty>>(concat!($name, "\0").as_bytes())
                    .map_err(|e| format!("libmpv 缺少符号 {}：{e}", $name))?;
                symbol.assume_init()
            }};
        }
        let create = sym!("mpv_create", FnCreate);
        let initialize = sym!("mpv_initialize", FnInitialize);
        let terminate_destroy = sym!("mpv_terminate_destroy", FnTerminateDestroy);
        let set_option_string = sym!("mpv_set_option_string", FnSetOptionString);
        let set_property_string = sym!("mpv_set_property_string", FnSetPropertyString);
        let get_property = sym!("mpv_get_property", FnGetProperty);
        let get_property_string = sym!("mpv_get_property_string", FnGetPropertyString);
        let free = sym!("mpv_free", FnFree);
        let command = sym!("mpv_command", FnCommand);
        let error_string = sym!("mpv_error_string", FnErrorString);
        Ok(MpvApi {
            _library: library,
            create,
            initialize,
            terminate_destroy,
            set_option_string,
            set_property_string,
            get_property,
            get_property_string,
            free,
            command,
            error_string,
        })
    }
}

impl MpvInner {
    fn error_text(&self, code: c_int) -> String {
        unsafe {
            let ptr = (self.api.error_string)(code);
            if ptr.is_null() {
                return format!("错误码 {code}");
            }
            CStr::from_ptr(ptr).to_string_lossy().into_owned()
        }
    }

    unsafe fn set_option(&self, name: &str, value: &str) -> Result<(), String> {
        let cname = CString::new(name).map_err(|_| "无效选项名".to_string())?;
        let cvalue = CString::new(value).map_err(|_| "无效选项值".to_string())?;
        let rc = (self.api.set_option_string)(self.ctx, cname.as_ptr(), cvalue.as_ptr());
        if rc < 0 {
            Err(format!(
                "mpv 设置选项 {name} 失败：{}",
                self.error_text(rc)
            ))
        } else {
            Ok(())
        }
    }

    unsafe fn set_property_str(&self, name: &str, value: &str) -> Result<(), String> {
        let cname = CString::new(name).map_err(|_| "无效属性名".to_string())?;
        let cvalue = CString::new(value).map_err(|_| "无效属性值".to_string())?;
        let rc = (self.api.set_property_string)(self.ctx, cname.as_ptr(), cvalue.as_ptr());
        if rc < 0 {
            Err(format!(
                "mpv 设置属性 {name} 失败：{}",
                self.error_text(rc)
            ))
        } else {
            Ok(())
        }
    }

    unsafe fn command(&self, args: &[String]) -> Result<(), String> {
        let mut cstrings: Vec<CString> = Vec::with_capacity(args.len());
        for arg in args {
            cstrings.push(
                CString::new(arg.as_str()).map_err(|_| "mpv 命令参数包含空字符".to_string())?,
            );
        }
        let mut ptrs: Vec<*const c_char> = cstrings.iter().map(|s| s.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        let rc = (self.api.command)(self.ctx, ptrs.as_mut_ptr());
        if rc < 0 {
            Err(format!(
                "mpv 命令 {} 失败：{}",
                args.first().map(String::as_str).unwrap_or(""),
                self.error_text(rc)
            ))
        } else {
            Ok(())
        }
    }

    unsafe fn get_double(&self, name: &str) -> Option<f64> {
        let cname = CString::new(name).ok()?;
        let mut value: f64 = 0.0;
        let rc = (self.api.get_property)(
            self.ctx,
            cname.as_ptr(),
            MPV_FORMAT_DOUBLE,
            &mut value as *mut f64 as *mut c_void,
        );
        if rc >= 0 && value.is_finite() {
            Some(value)
        } else {
            None
        }
    }

    unsafe fn get_int64(&self, name: &str) -> Option<i64> {
        let cname = CString::new(name).ok()?;
        let mut value: i64 = 0;
        let rc = (self.api.get_property)(
            self.ctx,
            cname.as_ptr(),
            MPV_FORMAT_INT64,
            &mut value as *mut i64 as *mut c_void,
        );
        if rc >= 0 {
            Some(value)
        } else {
            None
        }
    }

    unsafe fn get_flag(&self, name: &str) -> Option<bool> {
        let cname = CString::new(name).ok()?;
        let mut value: c_int = 0;
        let rc = (self.api.get_property)(
            self.ctx,
            cname.as_ptr(),
            MPV_FORMAT_FLAG,
            &mut value as *mut c_int as *mut c_void,
        );
        if rc >= 0 {
            Some(value != 0)
        } else {
            None
        }
    }

    unsafe fn get_string(&self, name: &str) -> Option<String> {
        let cname = CString::new(name).ok()?;
        let ptr = (self.api.get_property_string)(self.ctx, cname.as_ptr());
        if ptr.is_null() {
            return None;
        }
        let value = CStr::from_ptr(ptr).to_string_lossy().into_owned();
        (self.api.free)(ptr as *mut c_void);
        Some(value)
    }

    fn apply_exclusive(&self) -> Result<(), String> {
        if cfg!(target_os = "windows") {
            unsafe {
                self.set_property_str(
                    "audio-exclusive",
                    if self.exclusive { "yes" } else { "no" },
                )?;
            }
        }
        let replaygain = if self.exclusive {
            "no"
        } else {
            self.replaygain.as_str()
        };
        unsafe { self.set_property_str("replaygain", replaygain) }
    }

    fn apply_fx(&self) -> Result<(), String> {
        let af = if self.exclusive {
            String::new()
        } else {
            build_af_filter(&self.fx)
        };
        unsafe { self.set_property_str("af", &af) }
    }
}

fn build_af_filter(fx: &Value) -> String {
    if fx.get("enabled").and_then(Value::as_bool) != Some(true) {
        return String::new();
    }
    let mut filters: Vec<String> = Vec::new();
    let preamp = fx
        .get("preamp")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .clamp(-6.0, 6.0);
    if preamp.abs() > 0.01 {
        filters.push(format!("lavfi=[volume={preamp:.2}dB]"));
    }
    if let Some(bands) = fx.get("bands").and_then(Value::as_array) {
        for (index, gain) in bands.iter().enumerate() {
            let Some(freq) = AUDIO_FX_FREQS.get(index) else {
                continue;
            };
            let gain = gain.as_f64().unwrap_or(0.0).clamp(-12.0, 12.0);
            if gain.abs() < 0.01 {
                continue;
            }
            filters.push(format!(
                "lavfi=[equalizer=f={freq}:t=o:w=1:g={gain:.2}]"
            ));
        }
    }
    filters.join(",")
}

fn has_gui_audio_fx(value: &Value) -> bool {
    value.get("enabled").and_then(Value::as_bool) == Some(true)
}

impl Drop for MpvInner {
    fn drop(&mut self) {
        unsafe {
            (self.api.terminate_destroy)(self.ctx);
        }
    }
}

fn init_engine(app: &AppHandle) -> Result<MpvInner, String> {
    let api = load_api(app)?;
    unsafe {
        let ctx = (api.create)();
        if ctx.is_null() {
            return Err("创建 libmpv 实例失败".into());
        }
        let inner = MpvInner {
            api,
            ctx,
            exclusive: false,
            fx: json!({}),
            replaygain: "no".to_string(),
        };
        let options: [(&str, &str); 17] = [
            ("terminal", "no"),
            ("msg-level", "all=error"),
            ("config", "no"),
            ("load-scripts", "no"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("osc", "no"),
            ("video", "no"),
            ("audio-display", "no"),
            ("force-window", "no"),
            ("idle", "yes"),
            ("keep-open", "no"),
            ("gapless-audio", "yes"),
            ("prefetch-playlist", "yes"),
            ("ytdl", "no"),
            ("cache", "yes"),
            ("ao", "wasapi"),
        ];
        for (name, value) in options {
            if let Err(err) = inner.set_option(name, value) {
                if name == "ao" {
                    // 让 mpv 自动选择可用输出，避免单一 AO 不可用导致初始化失败。
                    continue;
                }
                return Err(err);
            }
        }
        let rc = (inner.api.initialize)(ctx);
        if rc < 0 {
            return Err(format!("初始化 libmpv 失败：{}", inner.error_text(rc)));
        }
        Ok(inner)
    }
}

fn with_engine<F, T>(app: &AppHandle, f: F) -> Result<T, String>
where
    F: FnOnce(&mut MpvInner) -> Result<T, String>,
{
    if !is_supported_platform() {
        return Err("当前平台未启用 libmpv 播放引擎".into());
    }
    let mut guard = engine_slot()
        .lock()
        .map_err(|_| "音频引擎状态锁失败".to_string())?;
    if matches!(*guard, EngineSlot::Uninitialized) {
        match init_engine(app) {
            Ok(engine) => *guard = EngineSlot::Ready(engine),
            Err(err) => *guard = EngineSlot::Unavailable(err),
        }
    }
    match &mut *guard {
        EngineSlot::Ready(inner) => f(inner),
        EngineSlot::Unavailable(err) => Err(err.clone()),
        EngineSlot::Uninitialized => Err("音频引擎尚未初始化".into()),
    }
}

fn cached_path(app: &AppHandle, id: &str, filename: Option<&str>) -> Result<PathBuf, String> {
    crate::music::resolve_cached_audio_path(app, id, filename)
}

fn apply_play_settings(inner: &mut MpvInner, speed: f64, volume: f64) -> Result<(), String> {
    unsafe {
        inner.set_property_str("pause", "no")?;
        inner.set_property_str("speed", &format!("{:.4}", speed.clamp(0.25, 4.0)))?;
        inner.set_property_str("volume", &format!("{:.2}", volume.clamp(0.0, 100.0)))?;
    }
    // 输出与 DSP 选项在个别驱动/版本上可能不可用，失败时不阻断基础播放。
    let _ = inner.apply_exclusive();
    let _ = inner.apply_fx();
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioEngineStatus {
    pub available: bool,
    pub backend: &'static str,
    pub platform: &'static str,
    pub exclusive_supported: bool,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn audio_engine_status(app: AppHandle) -> AudioEngineStatus {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return match android_engine_value("status", json!({})).await {
            Ok(_) => AudioEngineStatus {
                available: true,
                backend: "exoplayer",
                platform: "android",
                exclusive_supported: false,
                error: None,
            },
            Err(err) => AudioEngineStatus {
                available: false,
                backend: "html",
                platform: "android",
                exclusive_supported: false,
                error: Some(err),
            },
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        let platform = if cfg!(target_os = "windows") {
            "windows"
        } else {
            "other"
        };
        let exclusive_supported = cfg!(target_os = "windows");
        if !is_supported_platform() {
            return AudioEngineStatus {
                available: false,
                backend: "html",
                platform,
                exclusive_supported,
                error: Some("当前平台使用 WebView 音频引擎".into()),
            };
        }
        match with_engine(&app, |_| Ok(())) {
            Ok(()) => AudioEngineStatus {
                available: true,
                backend: "libmpv",
                platform,
                exclusive_supported,
                error: None,
            },
            Err(err) => AudioEngineStatus {
                available: false,
                backend: "html",
                platform,
                exclusive_supported,
                error: Some(err),
            },
        }
    }
}

#[tauri::command]
pub async fn audio_engine_play_cached(
    app: AppHandle,
    id: String,
    filename: Option<String>,
    next_id: Option<String>,
    next_filename: Option<String>,
    speed: Option<f64>,
    volume: Option<f64>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration_ms: Option<i64>,
) -> Result<(), String> {
    #[cfg(not(target_os = "android"))]
    let _ = (&title, &artist, &album, duration_ms);
    let path = cached_path(&app, &id, filename.as_deref())?;
    let next_path = match (next_id.as_deref(), next_filename.as_deref()) {
        (Some(next_id), Some(next_filename)) if !next_id.trim().is_empty() => {
            cached_path(&app, next_id, Some(next_filename)).ok()
        }
        _ => None,
    };
    let path_text = path
        .to_str()
        .ok_or_else(|| "缓存文件路径不是有效 UTF-8".to_string())?
        .to_string();
    let next_text = match &next_path {
        Some(next_path) => Some(
            next_path
                .to_str()
                .ok_or_else(|| "预加载路径不是有效 UTF-8".to_string())?
                .to_string(),
        ),
        None => None,
    };
    #[cfg(target_os = "android")]
    {
        cancel_native_queue();
        return android_engine_call(
            "play",
            json!({
                "path": path_text,
                "nextPath": next_text.unwrap_or_default(),
                "speed": speed.unwrap_or(1.0),
                "volume": volume.unwrap_or(100.0),
                "id": id,
                "title": title.unwrap_or_default(),
                "artist": artist.unwrap_or_default(),
                "album": album.unwrap_or_default(),
                "durationMs": duration_ms.unwrap_or(0),
            }),
        )
        .await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| {
            apply_play_settings(inner, speed.unwrap_or(1.0), volume.unwrap_or(100.0))?;
            unsafe {
                let _ = inner.command(&["stop".into()]);
                let _ = inner.command(&["playlist-clear".into()]);
                inner.command(&["loadfile".into(), path_text.clone(), "append-play".into()])?;
                if let Some(next_text) = &next_text {
                    inner.command(&[
                        "loadfile".into(),
                        next_text.clone(),
                        "append".into(),
                    ])?;
                }
            }
            Ok(())
        })
    }
}

#[tauri::command]
pub async fn audio_engine_set_next(
    app: AppHandle,
    id: Option<String>,
    filename: Option<String>,
) -> Result<(), String> {
    let next_path = match (id.as_deref(), filename.as_deref()) {
        (Some(id), Some(filename)) if !id.trim().is_empty() => {
            Some(cached_path(&app, id, Some(filename))?)
        }
        _ => None,
    };
    let next_text = match &next_path {
        Some(next_path) => Some(
            next_path
                .to_str()
                .ok_or_else(|| "预加载路径不是有效 UTF-8".to_string())?
                .to_string(),
        ),
        None => None,
    };
    #[cfg(target_os = "android")]
    {
        return android_engine_call(
            "setNext",
            json!({ "path": next_text.unwrap_or_default() }),
        )
        .await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe {
            let count = inner.get_int64("playlist-count").unwrap_or(0);
            let pos = inner.get_int64("playlist-pos").unwrap_or(-1);
            if pos >= 0 && count > pos + 1 {
                for index in (pos + 1..count).rev() {
                    let _ = inner.command(&["playlist-remove".into(), index.to_string()]);
                }
            }
            // 清理已经播放过的历史条目，避免长队列循环时 playlist 无限增长。
            if pos > 0 {
                for _ in 0..pos {
                    if inner
                        .command(&["playlist-remove".into(), "0".into()])
                        .is_err()
                    {
                        break;
                    }
                }
            }
            if let Some(next_text) = &next_text {
                inner.command(&[
                    "loadfile".into(),
                    next_text.clone(),
                    "append".into(),
                ])?;
            }
            Ok(())
        })
    }
}

#[tauri::command]
pub async fn audio_engine_set_loop(app: AppHandle, loop_file: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return android_engine_call("setLoop", json!({ "loopFile": loop_file })).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe {
            inner.set_property_str("loop-file", if loop_file { "inf" } else { "no" })
        })
    }
}

#[tauri::command]
pub async fn audio_engine_pause(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return android_engine_call("pause", json!({})).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe { inner.set_property_str("pause", "yes") })
    }
}

#[tauri::command]
pub async fn audio_engine_resume(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return android_engine_call("resume", json!({})).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe { inner.set_property_str("pause", "no") })
    }
}

#[tauri::command]
pub async fn audio_engine_stop(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        cancel_native_queue();
        return android_engine_call("stop", json!({})).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe {
            let _ = inner.command(&["stop".into()]);
            Ok(())
        })
    }
}

#[tauri::command]
pub async fn audio_engine_seek(app: AppHandle, position_ms: f64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return android_engine_call("seek", json!({ "positionMs": position_ms })).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        let seconds = (position_ms.max(0.0)) / 1000.0;
        with_engine(&app, |inner| unsafe {
            inner.command(&[
                "seek".into(),
                format!("{seconds:.3}"),
                "absolute".into(),
                "exact".into(),
            ])
        })
    }
}

#[tauri::command]
pub async fn audio_engine_set_speed(app: AppHandle, speed: f64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return android_engine_call("setSpeed", json!({ "speed": speed })).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe {
            inner.set_property_str("speed", &format!("{:.4}", speed.clamp(0.25, 4.0)))
        })
    }
}

#[tauri::command]
pub async fn audio_engine_set_volume(app: AppHandle, volume: f64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return android_engine_call("setVolume", json!({ "volume": volume })).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe {
            inner.set_property_str("volume", &format!("{:.2}", volume.clamp(0.0, 100.0)))
        })
    }
}

#[tauri::command]
pub async fn audio_engine_set_output(app: AppHandle, exclusive: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (app, exclusive);
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| {
            inner.exclusive = exclusive;
            inner.apply_exclusive()?;
            inner.apply_fx()?;
            Ok(())
        })
    }
}

#[tauri::command]
pub async fn audio_engine_set_fx(app: AppHandle, fx: Value) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (app, fx);
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| {
            let enabled = has_gui_audio_fx(&fx);
            let normalized = if enabled { fx } else { json!({}) };
            inner.fx = normalized;
            inner.apply_fx()
        })
    }
}

#[tauri::command]
pub async fn audio_engine_set_replaygain(app: AppHandle, mode: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (app, mode);
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        let value = match mode.trim().to_ascii_lowercase().as_str() {
            "track" => "track",
            "album" => "album",
            _ => "no",
        };
        with_engine(&app, |inner| {
            inner.replaygain = value.to_string();
            inner.apply_exclusive()
        })
    }
}

#[tauri::command]
pub async fn audio_engine_state(app: AppHandle) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return android_engine_value("state", json!({})).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        with_engine(&app, |inner| unsafe {
            let position = inner.get_double("time-pos");
            let duration = inner.get_double("duration");
            let paused = inner.get_flag("pause").unwrap_or(false);
            let idle = inner.get_flag("idle-active").unwrap_or(true);
            let eof = inner.get_flag("eof-reached").unwrap_or(false);
            let buffering = inner.get_flag("paused-for-cache").unwrap_or(false);
            let seeking = inner.get_flag("seeking").unwrap_or(false);
            let path = inner.get_string("path").unwrap_or_default();
            let playlist_pos = inner.get_int64("playlist-pos").unwrap_or(-1);
            let volume = inner.get_double("volume");
            let speed = inner.get_double("speed");
            Ok(json!({
                "available": true,
                "positionMs": position.map(|v| (v.max(0.0) * 1000.0).round()).unwrap_or(0.0),
                "durationMs": duration.map(|v| (v.max(0.0) * 1000.0).round()).unwrap_or(0.0),
                "paused": paused,
                "idle": idle,
                "eof": eof,
                "buffering": buffering,
                "seeking": seeking,
                "path": path,
                "playlistPos": playlist_pos,
                "volume": volume,
                "speed": speed,
                "exclusive": inner.exclusive,
                "error": "",
            }))
        })
    }
}

#[tauri::command]
pub async fn audio_engine_shutdown() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        cancel_native_queue();
        return android_engine_call("shutdown", json!({})).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        if let Ok(mut guard) = engine_slot().lock() {
            *guard = EngineSlot::Uninitialized;
        }
        Ok(())
    }
}
