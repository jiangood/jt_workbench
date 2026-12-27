#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use serde_json::{json, Value};

#[cfg(target_os = "android")]
use std::sync::OnceLock;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
static SERVICE_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

/// Android 原生听书（系统 TextToSpeech）服务插件：语音朗读队列、通知栏控制与后台播放。
/// Windows 端使用 WebView2 的系统 speechSynthesis 语音引擎（前端直接调用），不经过 Rust 合成。
pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("tts-service")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    _api.register_android_plugin("com.jt.workbench", "TtsServicePlugin")?;
                let _ = SERVICE_HANDLE.set(handle);
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
async fn invoke_android(command: &str, payload: serde_json::Value) -> Result<(), String> {
    invoke_android_value(command, payload).await.map(|_| ())
}

#[cfg(target_os = "android")]
async fn invoke_android_value(
    command: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let handle = SERVICE_HANDLE
        .get()
        .ok_or_else(|| "语音服务未初始化".to_string())?;
    handle
        .run_mobile_plugin_async::<serde_json::Value>(command, payload)
        .await
        .map_err(|e| format!("语音朗读失败：{e}"))
}

#[tauri::command]
pub async fn tts_start(
    chunks: Vec<String>,
    title: String,
    book_title: Option<String>,
    voice: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "start",
            json!({
                "chunks": chunks,
                "title": title,
                "bookTitle": book_title.unwrap_or_default(),
                "voice": voice.unwrap_or_default(),
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (chunks, title, book_title, voice);
    Ok(())
}

#[tauri::command]
pub async fn tts_append(
    chunks: Vec<String>,
    title: String,
    book_title: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "append",
            json!({
                "chunks": chunks,
                "title": title,
                "bookTitle": book_title.unwrap_or_default(),
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (chunks, title, book_title);
    Ok(())
}

#[tauri::command]
pub async fn tts_pause() -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("pause", json!({})).await?;
    Ok(())
}

#[tauri::command]
pub async fn tts_resume() -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("resume", json!({})).await?;
    Ok(())
}

#[tauri::command]
pub async fn tts_stop() -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("stop", json!({})).await?;
    Ok(())
}

#[tauri::command]
pub async fn tts_prev() -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("prev", json!({})).await?;
    Ok(())
}

#[tauri::command]
pub async fn tts_next() -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("next", json!({})).await?;
    Ok(())
}

#[tauri::command]
pub async fn tts_set_voice(voice: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("setVoice", json!({ "voice": voice })).await?;
    #[cfg(not(target_os = "android"))]
    let _ = voice;
    Ok(())
}

#[tauri::command]
pub async fn tts_set_sleep_timer(minutes: i64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("setSleepTimer", json!({ "minutes": minutes })).await?;
    #[cfg(not(target_os = "android"))]
    let _ = minutes;
    Ok(())
}

/// 桌面端听书播放时保持屏幕常亮；暂停/停止/结束时恢复系统原有息屏策略。
#[tauri::command]
pub async fn tts_set_keep_awake(enabled: bool) -> Result<(), String> {
    #[cfg(desktop)]
    crate::desktop::set_keep_awake(enabled);
    #[cfg(not(desktop))]
    let _ = enabled;
    Ok(())
}

/// 读取系统语音引擎可用音色列表（Android 原生 TextToSpeech；Windows 由前端读取 speechSynthesis）。
#[tauri::command]
pub async fn tts_list_voices() -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        return invoke_android_value("listVoices", json!({})).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(json!({ "voices": [] }))
    }
}
