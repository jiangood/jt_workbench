#[cfg(target_os = "android")]
use serde_json::json;
#[cfg(target_os = "android")]
use std::sync::OnceLock;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
static SERVICE_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

/// Android 前台音乐播放服务插件（通知栏 / 锁屏媒体控制与后台保活）。
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("music-service")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("com.jt.workbench", "MusicServicePlugin")?;
                let _ = SERVICE_HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

#[tauri::command]
pub async fn music_service_sync(
    title: String,
    artist: Option<String>,
    album: Option<String>,
    playing: bool,
    duration_ms: Option<i64>,
    position_ms: Option<i64>,
    speed: Option<f64>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        if let Some(handle) = SERVICE_HANDLE.get() {
            handle
                .run_mobile_plugin_async::<serde_json::Value>(
                    "sync",
                    json!({
                        "title": title,
                        "artist": artist.unwrap_or_default(),
                        "album": album.unwrap_or_default(),
                        "playing": playing,
                        "durationMs": duration_ms.unwrap_or(0),
                        "positionMs": position_ms.unwrap_or(0),
                        "speed": speed.unwrap_or(1.0),
                    }),
                )
                .await
                .map_err(|e| format!("同步系统媒体通知失败：{e}"))?;
        }
    }
    #[cfg(not(target_os = "android"))]
    let _ = (
        title, artist, album, playing, duration_ms, position_ms, speed,
    );
    Ok(())
}

#[tauri::command]
pub async fn music_service_stop() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        if let Some(handle) = SERVICE_HANDLE.get() {
            handle
                .run_mobile_plugin_async::<serde_json::Value>("stop", json!({}))
                .await
                .map_err(|e| format!("关闭系统媒体通知失败：{e}"))?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn music_service_request_bluetooth_permission() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        if let Some(handle) = SERVICE_HANDLE.get() {
            return handle
                .run_mobile_plugin_async::<serde_json::Value>("ensureBluetoothPermission", json!({}))
                .await
                .map_err(|e| format!("请求蓝牙权限失败：{e}"));
        }
    }
    Ok(serde_json::json!({ "granted": false }))
}

#[tauri::command]
pub async fn music_service_bluetooth_devices() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        if let Some(handle) = SERVICE_HANDLE.get() {
            return handle
                .run_mobile_plugin_async::<serde_json::Value>("bluetoothDevices", json!({}))
                .await
                .map_err(|e| format!("读取蓝牙设备失败：{e}"));
        }
    }
    Ok(serde_json::json!({
        "granted": false,
        "enabled": false,
        "devices": [],
    }))
}
