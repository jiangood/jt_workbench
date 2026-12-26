//! Windows 客户端 Kokoro v1.1（sherpa-onnx）端侧实时语音合成与离线模型管理。
//!
//! - 模型为 `kokoro-multi-lang-v1_1`（约 370MB），固定发布到 GitHub prerelease `vits-model-v4`
//! - 首次使用按需下载并逐文件校验 SHA-256，之后完全离线实时合成
//! - 8 个中文音色共用同一份模型，按说话人编号（sid）切换

#![cfg(target_os = "windows")]

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use regex::Regex;
use serde_json::{json, Value};
use sherpa_onnx::{
    GenerationConfig, OfflineTts, OfflineTtsConfig, OfflineTtsKokoroModelConfig,
    OfflineTtsModelConfig,
};
use tauri::{AppHandle, Emitter};

const MODEL_DIR_REL: &str = "tts/kokoro-multi-lang-v1_1";
const MODEL_EVENT: &str = "tts-model-event";
const SIZE_LABEL: &str = "约 370MB";
const DEFAULT_SID: i64 = 0;

struct VoiceInfo {
    id: &'static str,
    label: &'static str,
    speaker_id: i32,
}

const VOICES: [VoiceInfo; 8] = [
    VoiceInfo { id: "kokoro-zf001", label: "女声 · zf_001", speaker_id: 3 },
    VoiceInfo { id: "kokoro-zf002", label: "女声 · zf_002", speaker_id: 4 },
    VoiceInfo { id: "kokoro-zf003", label: "女声 · zf_003", speaker_id: 5 },
    VoiceInfo { id: "kokoro-zf004", label: "女声 · zf_004", speaker_id: 6 },
    VoiceInfo { id: "kokoro-zm009", label: "男声 · zm_009", speaker_id: 58 },
    VoiceInfo { id: "kokoro-zm010", label: "男声 · zm_010", speaker_id: 59 },
    VoiceInfo { id: "kokoro-zm011", label: "男声 · zm_011", speaker_id: 60 },
    VoiceInfo { id: "kokoro-zm012", label: "男声 · zm_012", speaker_id: 61 },
];

struct ModelFile {
    path: &'static str,
    size: u64,
    sha256: &'static str,
    asset: &'static str,
}

const MODEL_FILES: [ModelFile; 8] = [
    ModelFile {
        path: "model.onnx",
        size: 325_561_476,
        sha256: "99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f",
        asset: "vits-model-kokoro-model.onnx",
    },
    ModelFile {
        path: "voices.bin",
        size: 53_790_720,
        sha256: "e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c",
        asset: "vits-model-kokoro-voices.bin",
    },
    ModelFile {
        path: "tokens.txt",
        size: 1_111,
        sha256: "931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14",
        asset: "vits-model-kokoro-tokens.txt",
    },
    ModelFile {
        path: "lexicon-us-en.txt",
        size: 5_956_885,
        sha256: "7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14",
        asset: "vits-model-kokoro-lexicon-us-en.txt",
    },
    ModelFile {
        path: "lexicon-zh.txt",
        size: 2_120_131,
        sha256: "fea060803db3e59193987f1a3436f56917bda09f3b3595b6588e46ae60cebf93",
        asset: "vits-model-kokoro-lexicon-zh.txt",
    },
    ModelFile {
        path: "date-zh.fst",
        size: 59_154,
        sha256: "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718",
        asset: "vits-model-kokoro-date-zh.fst",
    },
    ModelFile {
        path: "number-zh.fst",
        size: 64_482,
        sha256: "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd",
        asset: "vits-model-kokoro-number-zh.fst",
    },
    ModelFile {
        path: "phone-zh.fst",
        size: 88_630,
        sha256: "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7",
        asset: "vits-model-kokoro-phone-zh.fst",
    },
];

const URL_BASES: [&str; 5] = [
    "https://github.com/jiangood/jt_workbench/releases/download/vits-model-v4/",
    "https://gh-proxy.com/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v4/",
    "https://ghfast.top/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v4/",
    "https://ghproxy.net/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v4/",
    "https://github.moeyy.xyz/https://github.com/jiangood/jt_workbench/releases/download/vits-model-v4/",
];

fn total_bytes() -> u64 {
    MODEL_FILES.iter().map(|file| file.size).sum()
}

fn normalize_sid(sid: i64) -> i64 {
    if (0..VOICES.len() as i64).contains(&sid) {
        sid
    } else {
        DEFAULT_SID
    }
}

fn models_base(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(raw) = std::env::var("JT_KOKORO_MODEL_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(crate::store::app_data_dir(app)?.join(MODEL_DIR_REL))
}

fn file_path(base: &Path, file: &ModelFile) -> PathBuf {
    base.join(file.path)
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut file = fs::File::open(path).map_err(|e| format!("读取文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 128 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|e| format!("读取文件失败：{e}"))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn file_valid(path: &Path, file: &ModelFile, verify_hash: bool) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() != file.size {
        return false;
    }
    if !verify_hash {
        return true;
    }
    sha256_file(path)
        .map(|actual| actual.eq_ignore_ascii_case(file.sha256))
        .unwrap_or(false)
}

fn invalid_files(base: &Path, verify_hash: bool) -> Vec<&'static str> {
    MODEL_FILES
        .iter()
        .filter(|file| !file_valid(&file_path(base, file), file, verify_hash))
        .map(|file| file.path)
        .collect()
}

fn present_bytes(base: &Path, verify_hash: bool) -> (bool, u64) {
    let invalid = invalid_files(base, verify_hash);
    let installed = invalid.is_empty();
    let present: u64 = MODEL_FILES
        .iter()
        .filter(|file| !invalid.contains(&file.path))
        .map(|file| file.size)
        .sum();
    (installed, present)
}

fn emit_model_event(app: &AppHandle, payload: &Value) {
    let _ = app.emit(MODEL_EVENT, payload.clone());
}

fn base_payload(
    sid: i64,
    status: &str,
    percent: u32,
    received: u64,
    total: u64,
    file_index: i64,
    file_name: &str,
    error: &str,
) -> Value {
    let sid = normalize_sid(sid);
    let voice = &VOICES[sid as usize];
    json!({
        "sid": sid,
        "voiceId": voice.id,
        "voiceLabel": voice.label,
        "abiSupported": true,
        "sizeLabel": SIZE_LABEL,
        "total": total,
        "fileCount": MODEL_FILES.len(),
        "fileIndex": file_index,
        "fileName": file_name,
        "status": status,
        "percent": percent,
        "received": received,
        "error": error,
    })
}

fn percent_of(received: u64, total: u64) -> u32 {
    if total == 0 {
        0
    } else {
        ((received.min(total) as f64) * 100.0 / total as f64).round() as u32
    }
}

#[derive(Default)]
struct DownloadState {
    task: u64,
    active: bool,
    sid: i64,
    status: String,
    received: u64,
    total: u64,
    file_index: i64,
    file_name: String,
    error: String,
    cancel: Arc<AtomicBool>,
    last_emit: Option<Instant>,
    worker: Option<std::thread::JoinHandle<()>>,
}

fn download_state() -> &'static Mutex<DownloadState> {
    static STATE: OnceLock<Mutex<DownloadState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(DownloadState::default()))
}

fn lock_download() -> std::sync::MutexGuard<'static, DownloadState> {
    download_state().lock().unwrap_or_else(|err| err.into_inner())
}

fn payload_from_state(app: &AppHandle, sid: i64) -> Result<Value, String> {
    let sid = normalize_sid(sid);
    let base = models_base(app)?;
    let full_total = total_bytes();
    let (installed, present) = present_bytes(&base, false);
    if installed {
        return Ok(base_payload(
            sid,
            "installed",
            100,
            full_total,
            full_total,
            -1,
            "",
            "",
        ));
    }
    let snapshot = {
        let st = lock_download();
        (
            st.active,
            st.status.clone(),
            st.received,
            st.file_index,
            st.file_name.clone(),
            st.error.clone(),
        )
    };
    let (active, status, received, file_index, file_name, error) = snapshot;
    if active {
        let received = received.min(full_total);
        return Ok(base_payload(
            sid,
            if status.is_empty() { "downloading" } else { &status },
            percent_of(received, full_total),
            received,
            full_total,
            file_index,
            &file_name,
            "",
        ));
    }
    if status == "failed" || status == "cancelled" {
        let received = received.min(full_total);
        return Ok(base_payload(
            sid,
            &status,
            percent_of(received, full_total),
            received,
            full_total,
            file_index,
            &file_name,
            &error,
        ));
    }
    let received = present.min(full_total);
    Ok(base_payload(
        sid,
        if received > 0 { "partial" } else { "missing" },
        percent_of(received, full_total),
        received,
        full_total,
        -1,
        "",
        "",
    ))
}

pub fn model_status(app: &AppHandle, sid: i64) -> Result<Value, String> {
    payload_from_state(app, sid)
}

pub fn cancel_model_download(app: &AppHandle, sid: i64) -> Result<Value, String> {
    {
        let mut st = lock_download();
        if st.active {
            st.cancel.store(true, Ordering::SeqCst);
            st.active = false;
            st.status = "cancelled".into();
            st.error.clear();
            let payload = base_payload(
                sid,
                "cancelled",
                percent_of(st.received, st.total),
                st.received.min(st.total),
                st.total,
                st.file_index,
                &st.file_name,
                "",
            );
            drop(st);
            emit_model_event(app, &payload);
            return Ok(payload);
        }
    }
    payload_from_state(app, sid)
}

fn finish_download(app: &AppHandle, task_id: u64, sid: i64, result: Result<(), String>) {
    let payload = {
        let mut st = lock_download();
        if st.task != task_id {
            return;
        }
        st.active = false;
        match result {
            Ok(()) => {
                st.status = "installed".into();
                st.received = st.total;
                st.error.clear();
                st.file_index = -1;
                st.file_name.clear();
            }
            Err(err) => {
                if err == "__jt_kokoro_cancelled__" || st.cancel.load(Ordering::SeqCst) {
                    st.status = "cancelled".into();
                    st.error.clear();
                } else {
                    st.status = "failed".into();
                    st.error = err;
                }
            }
        }
        base_payload(
            sid,
            &st.status,
            percent_of(st.received, st.total),
            st.received.min(st.total),
            st.total,
            st.file_index,
            &st.file_name,
            &st.error,
        )
    };
    emit_model_event(app, &payload);
}

fn ensure_models<F>(base: &Path, cancel: &AtomicBool, mut progress: F) -> Result<(), String>
where
    F: FnMut(u64, u64, usize, usize, &str),
{
    fs::create_dir_all(base).map_err(|e| format!("创建离线模型目录失败：{e}"))?;
    let pending: Vec<&ModelFile> = MODEL_FILES
        .iter()
        .filter(|file| !file_valid(&file_path(base, file), file, true))
        .collect();
    if pending.is_empty() {
        return Ok(());
    }
    let total: u64 = pending.iter().map(|file| file.size).sum();
    let mut completed: u64 = 0;
    let count = pending.len();
    tauri::async_runtime::block_on(async {
        let client = crate::http::client_builder("jt-workbench-kokoro-model")
            .connect_timeout(Duration::from_secs(25))
            .timeout(Duration::from_secs(3600))
            .build()
            .map_err(|e| format!("创建模型下载客户端失败：{e}"))?;
        for (index, file) in pending.iter().enumerate() {
            let target = file_path(base, file);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建模型目录失败：{e}"))?;
            }
            let part = target.with_extension(format!(
                "{}.part",
                target
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .unwrap_or("bin")
            ));
            let mut last_error = String::new();
            let mut downloaded = false;
            for base_url in URL_BASES {
                if cancel.load(Ordering::SeqCst) {
                    let _ = fs::remove_file(&part);
                    return Err("__jt_kokoro_cancelled__".into());
                }
                let url = format!("{base_url}{}", file.asset);
                progress(completed, total, index + 1, count, file.path);
                let attempt = async {
                    let mut response = client
                        .get(&url)
                        .header("Accept", "application/octet-stream")
                        .header("Accept-Encoding", "identity")
                        .send()
                        .await
                        .map_err(|e| format!("网络错误：{e}"))?;
                    let status = response.status();
                    if !status.is_success() {
                        return Err(format!("HTTP {}", status.as_u16()));
                    }
                    let _ = fs::remove_file(&part);
                    let mut output = fs::File::create(&part)
                        .map_err(|e| format!("创建临时文件失败：{e}"))?;
                    let mut received: u64 = 0;
                    while let Some(chunk) = response
                        .chunk()
                        .await
                        .map_err(|e| format!("下载中断：{e}"))?
                    {
                        if cancel.load(Ordering::SeqCst) {
                            return Err("__jt_kokoro_cancelled__".into());
                        }
                        if chunk.is_empty() {
                            continue;
                        }
                        received += chunk.len() as u64;
                        if received > file.size {
                            return Err("下载文件大小超出预期".into());
                        }
                        output
                            .write_all(&chunk)
                            .map_err(|e| format!("写入模型文件失败：{e}"))?;
                        progress(completed + received, total, index + 1, count, file.path);
                    }
                    output
                        .flush()
                        .map_err(|e| format!("写入模型文件失败：{e}"))?;
                    drop(output);
                    if received != file.size {
                        return Err(format!("文件大小不符：{received}/{}", file.size));
                    }
                    let actual = sha256_file(&part)?;
                    if !actual.eq_ignore_ascii_case(file.sha256) {
                        return Err("SHA-256 校验失败".into());
                    }
                    if target.exists() {
                        let _ = fs::remove_file(&target);
                    }
                    fs::rename(&part, &target).map_err(|e| format!("保存模型文件失败：{e}"))?;
                    Ok::<(), String>(())
                }
                .await;
                if cancel.load(Ordering::SeqCst) {
                    let _ = fs::remove_file(&part);
                    return Err("__jt_kokoro_cancelled__".into());
                }
                match attempt {
                    Ok(()) => {
                        downloaded = true;
                        break;
                    }
                    Err(err) => {
                        let _ = fs::remove_file(&part);
                        last_error = err;
                    }
                }
            }
            if !downloaded {
                return Err(format!(
                    "下载模型文件 {} 失败（已尝试全部下载源）：{}",
                    file.path, last_error
                ));
            }
            completed += file.size;
            progress(completed, total, index + 1, count, file.path);
        }
        Ok(())
    })
}

pub fn start_model_download(app: &AppHandle, sid: i64) -> Result<Value, String> {
    let sid = normalize_sid(sid);
    let base = models_base(app)?;
    let full_total = total_bytes();
    let (installed, present) = present_bytes(&base, false);
    if installed {
        return Ok(base_payload(
            sid,
            "installed",
            100,
            full_total,
            full_total,
            -1,
            "",
            "",
        ));
    }
    let (task_id, cancel, previous_worker) = {
        let mut st = lock_download();
        if st.active {
            drop(st);
            return payload_from_state(app, sid);
        }
        let previous_worker = st.worker.take();
        st.task += 1;
        st.active = true;
        st.sid = sid;
        st.status = "queued".into();
        st.received = present;
        st.total = full_total;
        st.file_index = -1;
        st.file_name.clear();
        st.error.clear();
        st.cancel = Arc::new(AtomicBool::new(false));
        st.last_emit = None;
        let snapshot = base_payload(
            sid,
            "queued",
            percent_of(present, full_total),
            present,
            full_total,
            -1,
            "",
            "",
        );
        let task_id = st.task;
        let cancel = st.cancel.clone();
        drop(st);
        emit_model_event(app, &snapshot);
        (task_id, cancel, previous_worker)
    };
    if let Some(handle) = previous_worker {
        let _ = handle.join();
    }
    let app_handle = app.clone();
    let cancel_thread = cancel.clone();
    let spawn_result = std::thread::Builder::new()
        .name("jt-kokoro-model".into())
        .spawn(move || {
            let base = match models_base(&app_handle) {
                Ok(base) => base,
                Err(err) => {
                    finish_download(&app_handle, task_id, sid, Err(err));
                    return;
                }
            };
            {
                let mut st = lock_download();
                if st.task == task_id {
                    st.status = "downloading".into();
                }
            }
            let base_present = present;
            let result = ensure_models(&base, &cancel_thread, |done, pending_total, index, _count, rel| {
                let received = base_present
                    .saturating_add(done.min(pending_total))
                    .min(full_total);
                let payload = {
                    let mut st = lock_download();
                    if st.task != task_id || !st.active {
                        return;
                    }
                    let percent = percent_of(received, full_total);
                    st.received = received;
                    st.total = full_total;
                    st.status = "downloading".into();
                    st.file_index = index as i64 - 1;
                    st.file_name = rel.to_string();
                    st.error.clear();
                    let now = Instant::now();
                    let should_emit = match st.last_emit {
                        Some(last) => now.duration_since(last) >= Duration::from_millis(120),
                        None => true,
                    };
                    let payload = base_payload(
                        sid,
                        "downloading",
                        percent,
                        received,
                        full_total,
                        st.file_index,
                        &st.file_name,
                        "",
                    );
                    if should_emit {
                        st.last_emit = Some(now);
                        Some(payload)
                    } else {
                        None
                    }
                };
                if let Some(payload) = payload {
                    emit_model_event(&app_handle, &payload);
                }
            });
            finish_download(&app_handle, task_id, sid, result);
        });
    match spawn_result {
        Ok(handle) => {
            let mut st = lock_download();
            if st.task == task_id {
                st.worker = Some(handle);
            }
        }
        Err(err) => {
            let had_cancel = cancel.load(Ordering::SeqCst);
            finish_download(
                app,
                task_id,
                sid,
                Err(if had_cancel {
                    "__jt_kokoro_cancelled__".to_string()
                } else {
                    format!("启动模型下载线程失败：{err}")
                }),
            );
        }
    }
    payload_from_state(app, sid)
}

struct KokoroEngine {
    tts: OfflineTts,
    lexicon: HashSet<String>,
}

impl KokoroEngine {
    fn load(base: &Path) -> Result<Self, String> {
        if !invalid_files(base, false).is_empty() {
            return Err("neural-model-missing".into());
        }
        let dir = base.to_string_lossy().to_string();
        let join = |name: &str| format!("{}{}{}", dir, std::path::MAIN_SEPARATOR, name);
        let lexicon = format!(
            "{},{}",
            join("lexicon-us-en.txt"),
            join("lexicon-zh.txt")
        );
        let rule_fsts = format!(
            "{},{},{}",
            join("date-zh.fst"),
            join("number-zh.fst"),
            join("phone-zh.fst")
        );
        let config = OfflineTtsConfig {
            model: OfflineTtsModelConfig {
                kokoro: OfflineTtsKokoroModelConfig {
                    model: Some(join("model.onnx")),
                    voices: Some(join("voices.bin")),
                    tokens: Some(join("tokens.txt")),
                    lexicon: Some(lexicon),
                    ..Default::default()
                },
                num_threads: 4,
                debug: false,
                provider: Some("cpu".into()),
                ..Default::default()
            },
            rule_fsts: Some(rule_fsts),
            max_num_sentences: 1,
            silence_scale: 0.2,
            ..Default::default()
        };
        let tts = OfflineTts::create(&config)
            .ok_or_else(|| "neural-load-failed".to_string())?;
        let mut words = HashSet::new();
        for name in ["lexicon-us-en.txt", "lexicon-zh.txt"] {
            let path = base.join(name);
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            for line in raw.lines() {
                if let Some(word) = line.split_whitespace().next() {
                    let trimmed = word.trim();
                    if !trimmed.is_empty() {
                        words.insert(trimmed.to_lowercase());
                    }
                }
            }
        }
        Ok(Self {
            tts,
            lexicon: words,
        })
    }
}

static ENGINE: OnceLock<Mutex<Option<KokoroEngine>>> = OnceLock::new();

fn latin_token_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[A-Za-z]+(?:['’\-][A-Za-z]+)*").expect("valid regex"))
}

fn spell_token(token: &str) -> String {
    token
        .split('-')
        .map(|part| {
            part.split('\'')
                .map(|segment| {
                    segment
                        .chars()
                        .map(|ch| ch.to_ascii_lowercase().to_string())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .collect::<Vec<_>>()
                .join("'")
        })
        .collect::<Vec<_>>()
        .join("-")
}

fn normalize_text(text: &str, lexicon: &HashSet<String>) -> String {
    if !text.chars().any(|ch| ch.is_ascii_alphabetic()) {
        return text.to_string();
    }
    latin_token_regex()
        .replace_all(text, |caps: &regex::Captures<'_>| {
            let token = caps.get(0).map(|m| m.as_str()).unwrap_or("");
            let key = token.to_lowercase().replace('’', "'");
            let chars: Vec<char> = token.chars().collect();
            let acronym = chars.len() >= 2 && chars.iter().all(|ch| ch.is_ascii_uppercase());
            if !acronym && lexicon.contains(&key) {
                token.to_string()
            } else {
                spell_token(token)
            }
        })
        .into_owned()
}

fn encode_wav_base64(samples: &[f32], sample_rate: u32) -> String {
    if samples.is_empty() || sample_rate == 0 {
        return String::new();
    }
    let frame_len = (sample_rate as usize / 50).max(1);
    let frame_count = (samples.len() + frame_len - 1) / frame_len;
    let mut frame_energy = vec![0f64; frame_count];
    let mut peak = 0f64;
    for (index, sample) in samples.iter().enumerate() {
        let value = *sample as f64;
        frame_energy[index / frame_len] += value * value;
        let magnitude = value.abs();
        if magnitude > peak {
            peak = magnitude;
        }
    }
    let max_energy = frame_energy
        .iter()
        .copied()
        .fold(0.0f64, |acc, value| acc.max(value));
    let threshold = max_energy * 0.01;
    let mut active_sq = 0f64;
    let mut active_samples = 0usize;
    for (index, energy) in frame_energy.iter().enumerate() {
        if *energy >= threshold && *energy > 1e-9 {
            let start = index * frame_len;
            let end = samples.len().min(start + frame_len);
            active_sq += *energy;
            active_samples += end - start;
        }
    }
    let rms = if active_samples > 0 {
        (active_sq / active_samples as f64).sqrt()
    } else {
        0.0
    };
    let mut gain = if rms > 1e-4 {
        ((0.11 / rms).clamp(0.2, 6.0)) as f32
    } else {
        1.0f32
    };
    if peak > 1e-5 && peak * gain as f64 > 0.97 {
        gain = (0.97 / peak) as f32;
    }
    let fade = (sample_rate as usize / 200).min(samples.len() / 4);
    let data_len = samples.len().saturating_mul(2);
    let mut buffer = Vec::with_capacity(44 + data_len);
    buffer.extend_from_slice(b"RIFF");
    buffer.extend_from_slice(&((36 + data_len) as u32).to_le_bytes());
    buffer.extend_from_slice(b"WAVE");
    buffer.extend_from_slice(b"fmt ");
    buffer.extend_from_slice(&16u32.to_le_bytes());
    buffer.extend_from_slice(&1u16.to_le_bytes());
    buffer.extend_from_slice(&1u16.to_le_bytes());
    buffer.extend_from_slice(&sample_rate.to_le_bytes());
    buffer.extend_from_slice(&(sample_rate.saturating_mul(2)).to_le_bytes());
    buffer.extend_from_slice(&2u16.to_le_bytes());
    buffer.extend_from_slice(&16u16.to_le_bytes());
    buffer.extend_from_slice(b"data");
    buffer.extend_from_slice(&(data_len as u32).to_le_bytes());
    for (index, sample) in samples.iter().enumerate() {
        let mut value = *sample * gain;
        if fade > 0 {
            if index < fade {
                value *= index as f32 / fade as f32;
            } else if index >= samples.len() - fade {
                value *= (samples.len() - 1 - index) as f32 / fade as f32;
            }
        }
        let pcm = (value.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        buffer.extend_from_slice(&pcm.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(buffer)
}

pub fn synthesize(app: &AppHandle, text: &str, sid: i64) -> Result<Value, String> {
    let sid = normalize_sid(sid);
    let text = text.trim();
    if text.is_empty() {
        return Ok(json!({ "wav": "", "sampleRate": 0 }));
    }
    let base = models_base(app)?;
    if !invalid_files(&base, false).is_empty() {
        return Err("neural-model-missing".into());
    }
    let mut guard = ENGINE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    if guard.is_none() {
        let loaded = KokoroEngine::load(&base)?;
        *guard = Some(loaded);
    }
    let engine = guard.as_ref().ok_or_else(|| "neural-load-failed".to_string())?;
    let prepared = normalize_text(text, &engine.lexicon);
    let generation = GenerationConfig {
        sid: VOICES[sid as usize].speaker_id,
        speed: 1.0,
        silence_scale: 0.2,
        ..Default::default()
    };
    let audio = engine
        .tts
        .generate_with_config(&prepared, &generation, None::<fn(&[f32], f32) -> bool>)
        .ok_or_else(|| "neural-synth-failed".to_string())?;
    let samples = audio.samples();
    let sample_rate = audio.sample_rate().max(0) as u32;
    if samples.is_empty() {
        return Ok(json!({ "wav": "", "sampleRate": sample_rate }));
    }
    let wav = encode_wav_base64(samples, sample_rate);
    Ok(json!({ "wav": wav, "sampleRate": sample_rate }))
}
