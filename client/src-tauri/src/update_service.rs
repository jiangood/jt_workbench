#![cfg_attr(not(target_os = "android"), allow(dead_code))]

#[cfg(target_os = "android")]
use serde_json::json;
#[cfg(target_os = "android")]
use std::sync::OnceLock;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;
#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
static SERVICE_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

/// Android 更新下载前台服务插件（进度通知、后台保活与 completion 安装入口）。
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("update-service")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    _api.register_android_plugin("com.jt.workbench", "UpdateServicePlugin")?;
                let _ = SERVICE_HANDLE.set(handle);
                if let Ok(cache_dir) = _app.path().app_cache_dir() {
                    let current = env!("CARGO_PKG_VERSION");
                    if crate::update::prune_stale_cache_for_current(&cache_dir, current) {
                        tauri::async_runtime::spawn(async {
                            crate::update_service::dismiss().await;
                        });
                    }
                }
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
        .ok_or_else(|| "更新服务未初始化".to_string())?;
    handle
        .run_mobile_plugin_async::<serde_json::Value>(command, payload)
        .await
        .map_err(|e| format!("更新服务调用失败：{e}"))
}

pub async fn start(version: &str) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android("start", json!({ "version": version })).await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = version;
    Ok(())
}

/// 上报进度并返回原生侧是否已请求取消下载。
pub async fn progress(received: u64, total: Option<u64>, percent: Option<u32>) -> bool {
    #[cfg(target_os = "android")]
    {
        return match invoke_android(
            "progress",
            json!({
                "received": received as i64,
                "total": total.map(|value| value as i64).unwrap_or(-1),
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
        let _ = (received, total, percent);
        false
    }
}

/// 通知 Kotlin 侧下载完成；返回是否在后台完成（应用当时不在前台）。
/// 前台完成时不再弹出「下载完成」通知，避免随后应用内自动安装期间残留通知。
pub async fn finish(version: &str, path: &str) -> bool {
    #[cfg(target_os = "android")]
    {
        return match invoke_android("finish", json!({ "version": version, "path": path })).await {
            Ok(value) => !value
                .get("foreground")
                .and_then(|value| value.as_bool())
                .unwrap_or(true),
            Err(_) => false,
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (version, path);
        false
    }
}

pub async fn fail(version: &str, message: &str) {
    #[cfg(target_os = "android")]
    {
        let _ = invoke_android("fail", json!({ "version": version, "message": message })).await;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (version, message);
}

pub async fn stop() {
    #[cfg(target_os = "android")]
    {
        let _ = invoke_android("stop", json!({})).await;
    }
}

/// 清理已结束下载留下的安装通知，避免应用升级后再次点旧通知重复安装。
pub async fn dismiss() {
    #[cfg(target_os = "android")]
    {
        let _ = invoke_android("dismiss", json!({})).await;
    }
}

pub async fn is_foreground() -> bool {
    #[cfg(target_os = "android")]
    {
        return match invoke_android("isForeground", json!({})).await {
            Ok(value) => value
                .get("foreground")
                .and_then(|value| value.as_bool())
                .unwrap_or(true),
            Err(_) => true,
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        true
    }
}
