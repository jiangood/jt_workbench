use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

use crate::store::{app_data_dir, write_private};

const AUTOSTART_ARG: &str = "--autostart";
const TRAY_ID: &str = "jt-workbench-tray";

static TRAY_ENABLED: AtomicBool = AtomicBool::new(cfg!(target_os = "windows"));
static START_MINIMIZED: AtomicBool = AtomicBool::new(false);
static QUITTING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DesktopPrefs {
    tray_enabled: bool,
    start_minimized: bool,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            tray_enabled: cfg!(target_os = "windows"),
            start_minimized: false,
        }
    }
}

fn prefs_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("desktop-prefs.json"))
}

fn load_prefs(app: &AppHandle) -> DesktopPrefs {
    let Ok(path) = prefs_path(app) else {
        return DesktopPrefs::default();
    };
    if !path.is_file() {
        return DesktopPrefs::default();
    }
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_else(|err| {
            eprintln!("读取桌面偏好设置失败，已使用默认值：{err}");
            DesktopPrefs::default()
        }),
        Err(err) => {
            eprintln!("读取桌面偏好设置失败，已使用默认值：{err}");
            DesktopPrefs::default()
        }
    }
}

fn save_prefs(app: &AppHandle, prefs: &DesktopPrefs) -> Result<(), String> {
    let path = prefs_path(app)?;
    let raw = serde_json::to_string_pretty(prefs)
        .map_err(|err| format!("序列化桌面偏好设置失败：{err}"))?;
    write_private(&path, &raw)
}

fn desktop_status(app: &AppHandle) -> Result<Value, String> {
    #[cfg(target_os = "windows")]
    let autostart_enabled = {
        use tauri_plugin_autostart::ManagerExt;
        match app.autolaunch().is_enabled() {
            Ok(value) => value,
            Err(err) => {
                eprintln!("读取开机自启动状态失败：{err}");
                false
            }
        }
    };
    #[cfg(not(target_os = "windows"))]
    let autostart_enabled = false;

    Ok(json!({
        "supported": cfg!(target_os = "windows"),
        "trayEnabled": TRAY_ENABLED.load(Ordering::SeqCst),
        "startMinimized": START_MINIMIZED.load(Ordering::SeqCst),
        "autostartEnabled": autostart_enabled,
    }))
}

#[tauri::command]
pub fn desktop_prefs_get(app: AppHandle) -> Result<Value, String> {
    desktop_status(&app)
}

#[tauri::command]
pub fn desktop_prefs_save(
    app: AppHandle,
    tray_enabled: Option<bool>,
    start_minimized: Option<bool>,
    autostart_enabled: Option<bool>,
) -> Result<Value, String> {
    #[cfg(target_os = "windows")]
    {
        use tauri_plugin_autostart::ManagerExt;
        if let Some(enabled) = autostart_enabled {
            let manager = app.autolaunch();
            let result = if enabled {
                manager.enable()
            } else {
                manager.disable()
            };
            result.map_err(|err| {
                format!(
                    "{}开机自启动失败：{err}",
                    if enabled { "开启" } else { "关闭" }
                )
            })?;
        }
        let mut prefs = load_prefs(&app);
        if let Some(enabled) = tray_enabled {
            prefs.tray_enabled = enabled;
        }
        if let Some(minimized) = start_minimized {
            prefs.start_minimized = minimized;
        }
        if tray_enabled.is_some() || start_minimized.is_some() {
            save_prefs(&app, &prefs)?;
        }
        TRAY_ENABLED.store(prefs.tray_enabled, Ordering::SeqCst);
        START_MINIMIZED.store(prefs.start_minimized, Ordering::SeqCst);
        sync_tray(&app, prefs.tray_enabled);
        desktop_status(&app)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, tray_enabled, start_minimized, autostart_enabled);
        Err("系统托盘与开机自启动目前仅支持 Windows 客户端".to_string())
    }
}

/// Windows 端初始化桌面偏好（托盘图标、开机自启动后的静默启动）。
pub fn setup(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        let prefs = load_prefs(app);
        TRAY_ENABLED.store(prefs.tray_enabled, Ordering::SeqCst);
        START_MINIMIZED.store(prefs.start_minimized, Ordering::SeqCst);
        QUITTING.store(false, Ordering::SeqCst);
        sync_tray(app, prefs.tray_enabled);
        if launched_by_autostart() && prefs.tray_enabled && prefs.start_minimized {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.hide();
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
    }
}

/// 拦截主窗口关闭事件：托盘模式开启时隐藏窗口而不是退出。
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    #[cfg(target_os = "windows")]
    {
        if window.label() != "main" {
            return;
        }
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if TRAY_ENABLED.load(Ordering::SeqCst) && !QUITTING.load(Ordering::SeqCst) {
                api.prevent_close();
                if let Err(err) = window.hide() {
                    eprintln!("最小化到系统托盘失败：{err}");
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, event);
    }
}

/// 桌面端听书时保持屏幕常亮：开启时阻止系统关闭显示器/进入睡眠，关闭后恢复系统原有息屏策略。
/// `SetThreadExecutionState` 的状态绑定在调用线程上，因此固定在一个后台线程中执行开启/恢复。
#[cfg(target_os = "windows")]
pub fn set_keep_awake(enabled: bool) {
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, OnceLock};

    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
    const ES_DISPLAY_REQUIRED: u32 = 0x0000_0002;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(es_flags: u32) -> u32;
    }

    static CHANNEL: OnceLock<Mutex<Option<Sender<bool>>>> = OnceLock::new();
    let lock = CHANNEL.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<bool>();
        let spawned = std::thread::Builder::new()
            .name("jt-keep-awake".to_string())
            .spawn(move || {
                let mut active = false;
                while let Ok(next) = rx.recv() {
                    if next == active {
                        continue;
                    }
                    active = next;
                    let flags = if active {
                        ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
                    } else {
                        ES_CONTINUOUS
                    };
                    unsafe {
                        SetThreadExecutionState(flags);
                    }
                }
            });
        Mutex::new(if spawned.is_ok() { Some(tx) } else { None })
    });
    if let Ok(guard) = lock.lock() {
        if let Some(sender) = guard.as_ref() {
            let _ = sender.send(enabled);
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_keep_awake(_enabled: bool) {}

/// 显示并聚焦主窗口（托盘点击/菜单、二次启动均复用）。
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        #[cfg(desktop)]
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "windows")]
fn launched_by_autostart() -> bool {
    std::env::args_os()
        .skip(1)
        .any(|arg| arg.to_string_lossy() == AUTOSTART_ARG)
}

#[cfg(target_os = "windows")]
fn sync_tray(app: &AppHandle, enabled: bool) {
    if enabled {
        if app.tray_by_id(TRAY_ID).is_some() {
            return;
        }
        if let Err(err) = build_tray(app) {
            eprintln!("创建系统托盘图标失败：{err}");
        }
    } else {
        let _ = app.remove_tray_by_id(TRAY_ID);
    }
}

#[cfg(target_os = "windows")]
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item = MenuItem::with_id(app, "tray-show", "显示主窗口", true, None::<&str>)?;
    let open_sync_item = MenuItem::with_id(app, "tray-open-sync", "打开同步文件夹", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "tray-quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &open_sync_item, &separator, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("个人工作台");
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show" => show_main_window(app),
            "tray-open-sync" => {
                if let Err(err) = crate::vfs::vfs_open_folder(app.clone()) {
                    eprintln!("打开同步文件夹失败：{err}");
                }
            }
            "tray-quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn quit_app(app: &AppHandle) {
    QUITTING.store(true, Ordering::SeqCst);
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_prefs_defaults_are_windows_friendly() {
        let prefs = DesktopPrefs::default();
        assert_eq!(prefs.tray_enabled, cfg!(target_os = "windows"));
        assert!(!prefs.start_minimized);
    }

    #[test]
    fn desktop_prefs_accept_partial_json() {
        let prefs: DesktopPrefs = serde_json::from_str(r#"{"trayEnabled":false}"#).unwrap();
        assert!(!prefs.tray_enabled);
        assert!(!prefs.start_minimized);
        let json = serde_json::to_value(&prefs).unwrap();
        assert_eq!(json["trayEnabled"], false);
        assert_eq!(json["startMinimized"], false);
    }
}
