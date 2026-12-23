#![cfg_attr(not(target_os = "android"), allow(dead_code))]

#[cfg(target_os = "android")]
use serde_json::json;
#[cfg(target_os = "android")]
use std::sync::OnceLock;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
static PLUGIN_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

/// Android 阅读页划词菜单控制插件：隐藏系统自带的复制/全选浮动工具栏，
/// 避免遮挡客户端自己的 AI 划词工具栏。
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("reader-selection")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin(
                    "com.jt.workbench",
                    "ReaderSelectionPlugin",
                )?;
                let _ = PLUGIN_HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

#[tauri::command]
pub async fn reader_selection_suppress_native_menu(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    if let Some(handle) = PLUGIN_HANDLE.get() {
        handle
            .run_mobile_plugin_async::<serde_json::Value>(
                "setSuppressed",
                json!({ "enabled": enabled }),
            )
            .await
            .map_err(|e| format!("设置系统划词菜单状态失败：{e}"))?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = enabled;
    Ok(())
}
