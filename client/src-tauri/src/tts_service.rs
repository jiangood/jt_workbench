#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use serde::Deserialize;
use serde_json::{json, Value};

#[cfg(target_os = "android")]
use std::sync::OnceLock;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
static SERVICE_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

/// Android 原生听书（TTS）服务插件：系统语音/云端音频朗读队列、通知栏控制与后台播放。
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSentenceArg {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub start_ms: i64,
    #[serde(default)]
    pub end_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudUnitArg {
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub sentences: Vec<CloudSentenceArg>,
}

fn cloud_units_json(units: &[CloudUnitArg]) -> Value {
    Value::Array(
        units
            .iter()
            .map(|unit| {
                json!({
                    "file": unit.file,
                    "sentences": unit.sentences.iter().map(|sentence| json!({
                        "text": sentence.text,
                        "startMs": sentence.start_ms,
                        "endMs": sentence.end_ms,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect(),
    )
}

#[tauri::command]
pub async fn tts_start(
    chunks: Vec<String>,
    title: String,
    rate: Option<f64>,
    volume: Option<f64>,
    book_title: Option<String>,
    voice: Option<String>,
    paragraph_ends: Option<Vec<bool>>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "start",
            json!({
                "chunks": chunks,
                "title": title,
                "bookTitle": book_title.unwrap_or_default(),
                "rate": rate.unwrap_or(1.0),
                "volume": volume.unwrap_or(1.0),
                "voice": voice.unwrap_or_default(),
                "paragraphEnds": paragraph_ends.unwrap_or_default(),
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (chunks, title, rate, volume, book_title, voice, paragraph_ends);
    Ok(())
}

#[tauri::command]
pub async fn tts_cloud_start(
    title: String,
    book_title: Option<String>,
    rate: Option<f64>,
    volume: Option<f64>,
    units: Vec<CloudUnitArg>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "startCloud",
            json!({
                "title": title,
                "bookTitle": book_title.unwrap_or_default(),
                "rate": rate.unwrap_or(1.0),
                "volume": volume.unwrap_or(1.0),
                "units": cloud_units_json(&units),
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (title, book_title, rate, volume, units);
    Ok(())
}

#[tauri::command]
pub async fn tts_append(
    chunks: Vec<String>,
    title: String,
    book_title: Option<String>,
    paragraph_ends: Option<Vec<bool>>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "append",
            json!({
                "chunks": chunks,
                "title": title,
                "bookTitle": book_title.unwrap_or_default(),
                "paragraphEnds": paragraph_ends.unwrap_or_default(),
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (chunks, title, book_title, paragraph_ends);
    Ok(())
}

#[tauri::command]
pub async fn tts_cloud_append(
    title: String,
    book_title: Option<String>,
    units: Vec<CloudUnitArg>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        invoke_android(
            "appendCloud",
            json!({
                "title": title,
                "bookTitle": book_title.unwrap_or_default(),
                "units": cloud_units_json(&units),
            }),
        )
        .await?;
    }
    #[cfg(not(target_os = "android"))]
    let _ = (title, book_title, units);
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
pub async fn tts_set_rate(rate: f64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    invoke_android("setRate", json!({ "rate": rate })).await?;
    #[cfg(not(target_os = "android"))]
    let _ = rate;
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

#[tauri::command]
pub async fn tts_list_voices() -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        return invoke_android_value("listVoices", json!({})).await;
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(json!({
            "engineAvailable": false,
            "hasChinese": false,
            "hasOfflineChinese": false,
            "message": "当前平台使用浏览器系统语音",
            "voices": [],
        }))
    }
}
