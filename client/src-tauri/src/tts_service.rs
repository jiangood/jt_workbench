#![cfg_attr(not(target_os = "android"), allow(dead_code))]

#[cfg(not(target_os = "windows"))]
use serde_json::json;
use serde_json::Value;
use tauri::AppHandle;

#[cfg(target_os = "android")]
use std::sync::OnceLock;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
static SERVICE_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

/// Android 原生听书（sherpa-onnx Kokoro 实时 TTS）服务插件：语音朗读队列、通知栏控制与后台播放。
/// Windows 端实时合成由 `tts_kokoro` 模块提供，前端按句合成 WAV 后本地播放。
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
    volume: Option<f64>,
    book_title: Option<String>,
    sid: Option<i64>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "start",
            json!({
                "chunks": chunks,
                "title": title,
                "bookTitle": book_title.unwrap_or_default(),
                "volume": volume.unwrap_or(1.0),
                "sid": sid.unwrap_or(0),
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (chunks, title, volume, book_title, sid);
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
pub async fn tts_set_volume(volume: f64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("setVolume", json!({ "volume": volume })).await?;
    #[cfg(not(target_os = "android"))]
    let _ = volume;
    Ok(())
}

#[tauri::command]
pub async fn tts_set_voice(sid: i64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("setVoice", json!({ "sid": sid })).await?;
    #[cfg(not(target_os = "android"))]
    let _ = sid;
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

#[tauri::command]
pub async fn tts_model_status(app: AppHandle, sid: Option<i64>) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return invoke_android_value("modelStatus", json!({ "sid": sid.unwrap_or(0) })).await;
    }
    #[cfg(target_os = "windows")]
    {
        return crate::tts_kokoro::model_status(&app, sid.unwrap_or(0));
    }
    #[cfg(all(not(target_os = "android"), not(target_os = "windows")))]
    {
        let _ = (app, sid);
        Ok(json!({
            "status": "unsupported",
            "percent": 0,
            "received": 0,
            "total": 0,
            "fileIndex": -1,
            "fileCount": 0,
            "fileName": "",
            "error": "",
            "sizeLabel": "",
            "abiSupported": false,
        }))
    }
}

#[tauri::command]
pub async fn tts_download_model(app: AppHandle, sid: Option<i64>) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return invoke_android_value("downloadModel", json!({ "sid": sid.unwrap_or(0) })).await;
    }
    #[cfg(target_os = "windows")]
    {
        return crate::tts_kokoro::start_model_download(&app, sid.unwrap_or(0));
    }
    #[cfg(all(not(target_os = "android"), not(target_os = "windows")))]
    {
        let _ = (app, sid);
        Err("当前客户端不支持离线语音模型下载".to_string())
    }
}

#[tauri::command]
pub async fn tts_cancel_model_download(app: AppHandle, sid: Option<i64>) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return invoke_android_value("cancelModelDownload", json!({ "sid": sid.unwrap_or(0) }))
            .await;
    }
    #[cfg(target_os = "windows")]
    {
        return crate::tts_kokoro::cancel_model_download(&app, sid.unwrap_or(0));
    }
    #[cfg(all(not(target_os = "android"), not(target_os = "windows")))]
    {
        let _ = (app, sid);
        Ok(json!({ "status": "unsupported" }))
    }
}

/// Windows 端按句实时合成 Kokoro 音频：返回 { wav: base64, sampleRate }。
#[tauri::command]
pub async fn tts_kokoro_synth(
    app: AppHandle,
    text: String,
    sid: Option<i64>,
) -> Result<Value, String> {
    #[cfg(target_os = "windows")]
    {
        let sid = sid.unwrap_or(0);
        tauri::async_runtime::spawn_blocking(move || crate::tts_kokoro::synthesize(&app, &text, sid))
            .await
            .map_err(|e| format!("离线语音合成失败：{e}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, text, sid);
        Err("当前平台不支持 Windows 实时语音合成".to_string())
    }
}
