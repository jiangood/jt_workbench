//! Windows 客户端内置 MOSS 离线听书音频生成（纯 Rust ONNX Runtime）：
//! - 使用官方 MOSS-TTS-Nano-100M INT8 ONNX 模型，应用内按需下载并校验 SHA-256
//! - 内置 MOSS-TTS-Nano 推理引擎、SentencePiece 分词、EPUB/PDF 解析与分章音频合成
//! - 生成完成后直接通过现有百度网盘模块上传到 `.db/书籍/audio/<书名>/`

use crate::store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
#[cfg(target_os = "windows")]
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
mod books;
#[cfg(target_os = "windows")]
mod engine;
#[cfg(target_os = "windows")]
mod generate;
#[cfg(target_os = "windows")]
mod model;
#[cfg(target_os = "windows")]
mod tokenizer;

pub(crate) const CANCELLED_MSG: &str = "__jt_moss_cancelled__";
const MAX_LOGS: usize = 120;

pub struct VoiceOption {
    pub id: &'static str,
    pub label: &'static str,
    pub group: &'static str,
}

/// 18 个内置音色（顺序与模型 manifest 保持一致）。
pub const VOICES: [VoiceOption; 18] = [
    VoiceOption { id: "Junhao", label: "CN 欢迎关注模思智能", group: "中文男声" },
    VoiceOption { id: "Zhiming", label: "CN 京味胡同闲聊", group: "中文男声" },
    VoiceOption { id: "Weiguo", label: "CN 说书", group: "中文男声" },
    VoiceOption { id: "Xiaoyu", label: "CN 明星", group: "中文女声" },
    VoiceOption { id: "Yuewen", label: "CN 机车", group: "中文女声" },
    VoiceOption { id: "Lingyu", label: "CN 深夜电台", group: "中文女声" },
    VoiceOption { id: "Trump", label: "EN Trump", group: "英文男声" },
    VoiceOption { id: "Ava", label: "EN The Bitter Lesson", group: "英文女声" },
    VoiceOption { id: "Bella", label: "EN A Gentle Reminder", group: "英文女声" },
    VoiceOption { id: "Adam", label: "EN English News", group: "英文男声" },
    VoiceOption { id: "Nathan", label: "EN The Quiet Motion of the World", group: "英文男声" },
    VoiceOption { id: "Soyo", label: "JP Soyo", group: "日文女声" },
    VoiceOption { id: "Saki", label: "JP Saki", group: "日文女声" },
    VoiceOption { id: "Mortis", label: "JP Mortis", group: "日文女声" },
    VoiceOption { id: "Umiri", label: "JP Umiri", group: "日文女声" },
    VoiceOption { id: "Mei", label: "JP Togawa", group: "日文女声" },
    VoiceOption { id: "Anon", label: "JP Anon", group: "日文女声" },
    VoiceOption { id: "Arisa", label: "JP Arisa", group: "日文女声" },
];

const DEFAULT_VOICE_ID: &str = "Weiguo";

fn voice_or_default(voice_id: &str) -> &'static VoiceOption {
    let trimmed = voice_id.trim();
    if trimmed.is_empty() {
        return default_voice();
    }
    VOICES
        .iter()
        .find(|voice| voice.id.eq_ignore_ascii_case(trimmed))
        .unwrap_or_else(default_voice)
}

fn default_voice() -> &'static VoiceOption {
    VOICES
        .iter()
        .find(|voice| voice.id == DEFAULT_VOICE_ID)
        .unwrap_or(&VOICES[0])
}

fn voices_json() -> Value {
    Value::Array(
        VOICES
            .iter()
            .map(|voice| {
                json!({
                    "id": voice.id,
                    "label": voice.label,
                    "group": voice.group,
                })
            })
            .collect(),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MossConfig {
    pub voice_id: String,
    pub voice_label: String,
    pub speed: f64,
    pub audio_format: String,
    pub resume: bool,
    pub upload: bool,
    pub max_chars: u32,
}

impl Default for MossConfig {
    fn default() -> Self {
        let voice = default_voice();
        Self {
            voice_id: voice.id.to_string(),
            voice_label: voice.label.to_string(),
            speed: 1.0,
            audio_format: "wav".into(),
            resume: true,
            upload: true,
            max_chars: 80,
        }
    }
}

impl MossConfig {
    pub(crate) fn normalized(mut self) -> Self {
        let voice = voice_or_default(&self.voice_id);
        self.voice_id = voice.id.to_string();
        self.voice_label = voice.label.to_string();
        if !self.speed.is_finite() {
            self.speed = 1.0;
        }
        self.speed = self.speed.clamp(0.5, 2.0);
        self.audio_format = self.audio_format.trim().to_ascii_lowercase();
        if self.audio_format != "mp3" {
            self.audio_format = "wav".into();
        }
        if self.max_chars == 0 {
            self.max_chars = 80;
        }
        self.max_chars = self.max_chars.clamp(20, 300);
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MossGeneratePayload {
    pub book_id: String,
    pub path: String,
    pub version: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(flatten)]
    pub options: MossConfig,
}

struct MossState {
    active: bool,
    task_id: u64,
    kind: String,
    phase: String,
    percent: Option<f64>,
    message: String,
    logs: VecDeque<String>,
    error: String,
    result: Value,
    started_at: u64,
    updated_at: u64,
    cancel: Arc<AtomicBool>,
    last_emit: Option<Instant>,
}

impl MossState {
    fn new() -> Self {
        Self {
            active: false,
            task_id: 0,
            kind: String::new(),
            phase: "idle".into(),
            percent: None,
            message: String::new(),
            logs: VecDeque::new(),
            error: String::new(),
            result: Value::Null,
            started_at: 0,
            updated_at: 0,
            cancel: Arc::new(AtomicBool::new(false)),
            last_emit: None,
        }
    }
}

fn state() -> &'static Mutex<MossState> {
    static STATE: OnceLock<Mutex<MossState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(MossState::new()))
}

fn lock_state() -> std::sync::MutexGuard<'static, MossState> {
    state().lock().unwrap_or_else(|err| err.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn snapshot_from(st: &MossState) -> Value {
    json!({
        "taskId": st.task_id,
        "active": st.active,
        "kind": st.kind,
        "phase": st.phase,
        "percent": st.percent,
        "message": st.message,
        "logs": st.logs.iter().cloned().collect::<Vec<_>>(),
        "error": st.error,
        "result": st.result,
        "startedAt": st.started_at,
        "updatedAt": st.updated_at,
    })
}

fn current_task_snapshot() -> Value {
    let st = lock_state();
    snapshot_from(&st)
}

fn emit_snapshot(app: &AppHandle, force: bool) {
    let snapshot = {
        let mut st = lock_state();
        let now = Instant::now();
        if !force {
            if let Some(last) = st.last_emit {
                if now.duration_since(last) < Duration::from_millis(140) {
                    return;
                }
            }
        }
        st.last_emit = Some(now);
        snapshot_from(&st)
    };
    let _ = app.emit("moss-task-progress", snapshot);
}

fn start_job(app: &AppHandle, kind: &str, message: &str) -> Result<Arc<AtomicBool>, String> {
    let (cancel, snapshot) = {
        let mut st = lock_state();
        if st.active {
            return Err("已有 MOSS 任务正在运行，请等待完成或先取消".into());
        }
        let now = now_ms();
        st.active = true;
        st.task_id = now;
        st.kind = kind.to_string();
        st.phase = "starting".into();
        st.percent = Some(0.0);
        st.message = message.to_string();
        st.logs.clear();
        st.error.clear();
        st.result = Value::Null;
        st.started_at = now;
        st.updated_at = now;
        st.last_emit = None;
        st.cancel.store(false, Ordering::SeqCst);
        let cancel = st.cancel.clone();
        (cancel, snapshot_from(&st))
    };
    let _ = app.emit("moss-task-progress", snapshot);
    Ok(cancel)
}

fn update_task(app: &AppHandle, phase: &str, percent: Option<f64>, message: &str) {
    {
        let mut st = lock_state();
        if !st.active {
            return;
        }
        st.phase = phase.to_string();
        if let Some(value) = percent {
            if value.is_finite() {
                let clamped = value.clamp(0.0, 100.0);
                st.percent = Some(match st.percent {
                    Some(old) => old.max(clamped),
                    None => clamped,
                });
            }
        }
        if !message.trim().is_empty() {
            st.message = message.trim().to_string();
        }
        st.updated_at = now_ms();
    }
    emit_snapshot(app, false);
}

fn append_log(app: &AppHandle, line: &str) {
    let clean = truncate_chars(normalize_log_line(line).as_str(), 500);
    if clean.is_empty() {
        return;
    }
    {
        let mut st = lock_state();
        if !st.active {
            return;
        }
        st.logs.push_back(clean);
        while st.logs.len() > MAX_LOGS {
            st.logs.pop_front();
        }
        st.updated_at = now_ms();
    }
    emit_snapshot(app, false);
}

fn finish_success(app: &AppHandle, result: Value, message: &str) {
    let snapshot = {
        let mut st = lock_state();
        st.active = false;
        st.phase = "done".into();
        st.percent = Some(100.0);
        st.message = message.to_string();
        st.error.clear();
        st.result = result;
        st.updated_at = now_ms();
        snapshot_from(&st)
    };
    let _ = app.emit("moss-task-progress", snapshot);
}

fn fail_task(app: &AppHandle, message: &str) {
    let text = truncate_chars(message.trim(), 800);
    let snapshot = {
        let mut st = lock_state();
        st.active = false;
        st.phase = "error".into();
        st.message = text.clone();
        st.error = text;
        st.updated_at = now_ms();
        snapshot_from(&st)
    };
    let _ = app.emit("moss-task-progress", snapshot);
}

fn finish_cancelled(app: &AppHandle) {
    let snapshot = {
        let mut st = lock_state();
        st.active = false;
        st.phase = "cancelled".into();
        st.message = "已取消".into();
        st.error.clear();
        st.result = Value::Null;
        st.updated_at = now_ms();
        snapshot_from(&st)
    };
    let _ = app.emit("moss-task-progress", snapshot);
}

fn is_cancelled(cancel: &AtomicBool) -> bool {
    cancel.load(Ordering::SeqCst)
}

fn ensure_supported() -> Result<(), String> {
    if cfg!(target_os = "windows") {
        Ok(())
    } else {
        Err("MOSS 离线音频生成仅支持 Windows 客户端".into())
    }
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(&next) = chars.peek() {
                    chars.next();
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn normalize_log_line(input: &str) -> String {
    let stripped = strip_ansi(input);
    let last = stripped
        .split('\r')
        .filter(|part| !part.trim().is_empty())
        .last()
        .unwrap_or("");
    last.trim().to_string()
}

fn truncate_chars(input: &str, max: usize) -> String {
    if input.chars().count() <= max {
        return input.to_string();
    }
    let mut out: String = input.chars().take(max).collect();
    out.push('…');
    out
}

fn moss_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = store::app_data_dir(app)?.join("moss");
    fs::create_dir_all(&dir).map_err(|e| format!("创建 MOSS 数据目录失败：{e}"))?;
    Ok(dir)
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = moss_root(app)?;
    Ok(dir.join("config.json"))
}

fn load_config(app: &AppHandle) -> Result<MossConfig, String> {
    let path = config_path(app)?;
    if !path.is_file() {
        return Ok(MossConfig::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取 MOSS 配置失败：{e}"))?;
    let cfg: MossConfig = serde_json::from_str(&raw)
        .map_err(|e| format!("MOSS 配置文件格式无效：{e}"))?;
    Ok(cfg.normalized())
}

fn save_config(app: &AppHandle, config: &MossConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let raw = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    store::write_private(&path, &raw)
}

#[cfg(target_os = "windows")]
fn runtime_json(app: &AppHandle) -> Value {
    match model::resolve_runtime_dll(app) {
        Some(path) => json!({
            "available": true,
            "path": path.to_string_lossy(),
            "message": "ONNX Runtime 运行库已就绪",
        }),
        None => json!({
            "available": false,
            "path": "",
            "message": "缺少 ONNX Runtime 运行库（onnxruntime.dll），请重新安装 Windows 客户端",
        }),
    }
}

fn status_inner(app: &AppHandle) -> Result<Value, String> {
    let supported = cfg!(target_os = "windows");
    let config = load_config(app)?;
    let task = current_task_snapshot();
    if !supported {
        return Ok(json!({
            "platformSupported": false,
            "config": config,
            "task": task,
            "voices": voices_json(),
            "model": Value::Null,
            "runtime": Value::Null,
        }));
    }
    #[cfg(target_os = "windows")]
    {
        let base = model::models_base(app)?;
        let model_summary = model::summary(&base, true);
        Ok(json!({
            "platformSupported": true,
            "config": config,
            "task": task,
            "voices": voices_json(),
            "model": model_summary,
            "runtime": runtime_json(app),
        }))
    }
    #[cfg(not(target_os = "windows"))]
    {
        unreachable!()
    }
}

#[cfg(target_os = "windows")]
fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| format!("读取生成目录失败：{e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let meta = entry.metadata().map_err(|e| format!("读取文件信息失败：{e}"))?;
        if meta.is_dir() {
            collect_files(&path, out)?;
        } else if meta.is_file() {
            if path
                .file_name()
                .map(|name| name.to_string_lossy().ends_with(".tmp"))
                .unwrap_or(false)
            {
                continue;
            }
            out.push(path);
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn ensure_models_with_progress(
    app: &AppHandle,
    cancel: &AtomicBool,
    start_percent: f64,
    span_percent: f64,
    prefix: &str,
    log_downloads: bool,
    progress: &mut dyn FnMut(&str, Option<f64>, &str),
    log: &mut dyn FnMut(&str),
) -> Result<(), String> {
    let base = model::models_base(app)?;
    let mut last_rel = String::new();
    model::ensure_models(&base, cancel, |done, total, index, count, rel| {
        if rel != last_rel {
            last_rel = rel.to_string();
            if log_downloads {
                (*log)(&format!("模型文件（{index}/{count}）：{rel}"));
            }
        }
        let pct = if total > 0 {
            start_percent + span_percent * (done.min(total) as f64 / total as f64)
        } else {
            start_percent
        };
        (*progress)(
            "model",
            Some(pct),
            &format!("{prefix} {index}/{count}：{rel}"),
        );
    })?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn install_models_inner(app: &AppHandle, cancel: &AtomicBool) -> Result<Value, String> {
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let base = model::models_base(app)?;
    let dll = model::resolve_runtime_dll(app);
    let mut progress = |phase: &str, percent: Option<f64>, message: &str| {
        update_task(app, phase, percent, message);
    };
    let mut log = |line: &str| append_log(app, line);
    progress("model", Some(1.0), "正在校验离线语音模型…");
    log(&format!(
        "离线模型目录：{}（共约 {:.0} MB）",
        base.display(),
        model::total_bytes() as f64 / 1_048_576.0
    ));
    ensure_models_with_progress(
        app,
        cancel,
        2.0,
        94.0,
        "正在准备离线模型",
        true,
        &mut progress,
        &mut log,
    )?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let dll = match dll {
        Some(path) if path.is_file() => path,
        _ => {
            return Err(
                "缺少 ONNX Runtime 运行库（onnxruntime.dll），请重新安装 Windows 客户端".into(),
            )
        }
    };
    progress("ready", Some(99.0), "离线语音模型与运行库已就绪");
    log(&format!("ONNX Runtime：{}", dll.display()));
    log("离线语音模型校验完成，可以开始生成听书音频");
    Ok(json!({
        "model": model::summary(&base, false),
        "runtime": runtime_json(app),
    }))
}

#[cfg(target_os = "windows")]
fn generate_core(
    app: &AppHandle,
    req: &MossGeneratePayload,
    config: &MossConfig,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(&str, Option<f64>, &str),
    log: &mut dyn FnMut(&str),
) -> Result<Value, String> {
    use crate::baidu;
    use crate::book;
    use std::time::Instant as StdInstant;

    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let started = StdInstant::now();
    (*progress)("preparing", Some(2.0), "正在准备书籍文件…");
    (*log)("正在读取书籍文件…");
    let (cached_path, detected_format) = tauri::async_runtime::block_on(
        book::ensure_book_file_for_moss(
            app,
            &req.book_id,
            &req.path,
            &req.version,
            req.format.clone(),
        ),
    )?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let book_filename = req
        .path
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if book_filename.is_empty() {
        return Err("无法读取书籍文件名".into());
    }
    let book_size = fs::metadata(&cached_path)
        .map_err(|e| format!("读取书籍文件信息失败：{e}"))?
        .len();
    let book_sha = model::sha256_file(&cached_path)?;
    (*log)(&format!(
        "书籍：{book_filename}（{}，{:.1} KB）",
        detected_format.to_ascii_uppercase(),
        book_size as f64 / 1024.0
    ));

    let runtime_dll = model::resolve_runtime_dll(app).ok_or_else(|| {
        "缺少 ONNX Runtime 运行库（onnxruntime.dll），请重新安装 Windows 客户端".to_string()
    })?;
    (*progress)("model", Some(3.0), "正在校验离线语音模型…");
    (*log)("正在校验 MOSS-TTS-Nano ONNX 离线模型…");
    ensure_models_with_progress(
        app,
        cancel,
        3.0,
        14.0,
        "正在准备离线模型",
        true,
        progress,
        log,
    )?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let model_base = model::models_base(app)?;

    (*progress)("parse", Some(18.0), "正在解析书籍章节与句子…");
    (*log)("正在解析书籍章节与句子…");
    let chapters = books::load_chapters(&cached_path, config.max_chars)?;
    let total_chunks: usize = chapters
        .iter()
        .map(|chapter| {
            chapter
                .chunks
                .iter()
                .filter(|chunk| !chunk.text.trim().is_empty())
                .count()
        })
        .sum();
    (*log)(&format!(
        "已解析 {} 章，共 {} 句",
        chapters.len(),
        total_chunks
    ));

    let out_root = moss_root(app)?.join("out");
    fs::create_dir_all(&out_root).map_err(|e| format!("创建 MOSS 输出目录失败：{e}"))?;
    let book_meta = generate::BookMeta {
        filename: book_filename.clone(),
        size: book_size,
        sha256: book_sha,
        version: req.version.clone(),
    };
    let options = generate::GenerateOptions {
        voice_id: config.voice_id.clone(),
        voice_label: config.voice_label.clone(),
        speed: config.speed,
        audio_format: config.audio_format.clone(),
        resume: config.resume,
    };
    let outcome = generate::generate_book(
        &chapters,
        &book_meta,
        &options,
        &model_base,
        &runtime_dll,
        &out_root,
        cancel,
        &mut |phase, percent, message| {
            (*progress)(phase, Some(percent), message);
        },
        &mut |line| {
            (*log)(line);
        },
    )?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let book_out_dir = outcome.out_dir.clone();
    let manifest_path = outcome.manifest_path.clone();
    if !manifest_path.is_file() {
        return Err("MOSS 未生成 manifest.json".into());
    }
    let local_files = {
        let mut collected = Vec::new();
        collect_files(&book_out_dir, &mut collected)?;
        collected
    };
    let local_bytes: u64 = local_files
        .iter()
        .filter_map(|path| fs::metadata(path).ok().map(|meta| meta.len()))
        .sum();
    let elapsed = started.elapsed().as_secs_f64();
    (*log)(&format!(
        "音频生成完成：{} 章 / {} 句，输出 {} 个文件（{:.1} MB），耗时 {:.0} 秒",
        outcome.chapters,
        outcome.chunks,
        local_files.len(),
        local_bytes as f64 / 1_048_576.0,
        elapsed
    ));
    if !config.upload {
        (*progress)("generated", Some(96.0), "音频已生成到本地（未上传百度网盘）");
        let result = json!({
            "bookId": req.book_id,
            "bookPath": req.path,
            "bookTitle": req.title,
            "bookFilename": book_filename,
            "uploaded": false,
            "remoteDir": "",
            "localDir": book_out_dir.to_string_lossy(),
            "model": model::MODEL_ID,
            "voiceId": config.voice_id,
            "voiceLabel": config.voice_label,
            "speed": config.speed,
            "audioFormat": config.audio_format,
            "files": local_files.len(),
            "bytes": local_bytes,
        });
        return Ok(result);
    }
    (*progress)("upload", Some(94.0), "正在上传到百度网盘…");
    let cfg = baidu::ensure_config(app, false)?;
    let mut files = local_files;
    if files.is_empty() {
        return Err("没有可上传的 MOSS 音频文件".into());
    }
    files.sort_by_key(|path| {
        let rel = path
            .strip_prefix(&book_out_dir)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let is_manifest = rel == "manifest.json";
        (if is_manifest { 1 } else { 0 }, rel)
    });
    let total_bytes: u64 = files
        .iter()
        .filter_map(|path| fs::metadata(path).ok().map(|meta| meta.len()))
        .sum();
    let total_files = files.len();
    let remote_root = format!(".db/书籍/audio/{}", book_filename);
    let mut uploaded_bytes: u64 = 0;
    let mut uploaded_files = 0usize;
    for file in &files {
        if is_cancelled(cancel) {
            return Err(CANCELLED_MSG.into());
        }
        let rel = file
            .strip_prefix(&book_out_dir)
            .map_err(|e| format!("计算上传路径失败：{e}"))?;
        let rel_slash = rel.to_string_lossy().replace('\\', "/");
        let remote_rel = format!("{remote_root}/{rel_slash}");
        let file_size = fs::metadata(file).map(|meta| meta.len()).unwrap_or(0);
        let base_uploaded = uploaded_bytes;
        let name_for_progress = rel_slash.clone();
        let result = tauri::async_runtime::block_on(baidu::save_file_remote_with_progress(
            app,
            &cfg,
            &remote_rel,
            file,
            |received, _total| {
                if is_cancelled(cancel) {
                    return false;
                }
                let done = base_uploaded.saturating_add(received);
                let pct = if total_bytes > 0 {
                    94.0 + 5.0 * ((done.min(total_bytes) as f64) / (total_bytes as f64))
                } else {
                    97.0
                };
                (*progress)(
                    "upload",
                    Some(pct),
                    &format!(
                        "正在上传到百度网盘：{}（{}/{}）",
                        name_for_progress,
                        uploaded_files + 1,
                        total_files
                    ),
                );
                true
            },
        ));
        if let Err(err) = result {
            if is_cancelled(cancel) {
                return Err(CANCELLED_MSG.into());
            }
            return Err(format!("上传 {rel_slash} 到百度网盘失败：{err}"));
        }
        uploaded_bytes = uploaded_bytes.saturating_add(file_size);
        uploaded_files += 1;
        let pct = if total_bytes > 0 {
            94.0 + 5.0 * ((uploaded_bytes.min(total_bytes) as f64) / (total_bytes as f64))
        } else {
            97.0
        };
        (*progress)(
            "upload",
            Some(pct),
            &format!("已上传 {uploaded_files}/{total_files} 个文件"),
        );
    }
    (*log)(&format!(
        "已上传 {uploaded_files} 个文件到百度网盘：{remote_root}"
    ));
    let result = json!({
        "bookId": req.book_id,
        "bookPath": req.path,
        "bookTitle": req.title,
        "bookFilename": book_filename,
        "uploaded": true,
        "remoteDir": remote_root,
        "localDir": book_out_dir.to_string_lossy(),
        "model": model::MODEL_ID,
        "voiceId": config.voice_id,
        "voiceLabel": config.voice_label,
        "speed": config.speed,
        "audioFormat": config.audio_format,
        "files": uploaded_files,
        "bytes": uploaded_bytes,
    });
    Ok(result)
}

/// 供任务中心复用的生成入口：不依赖 MOSS 弹窗的全局任务状态与事件。
#[cfg(target_os = "windows")]
pub(crate) fn run_generate_task(
    app: &AppHandle,
    payload: &MossGeneratePayload,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(&str, Option<f64>, &str),
    log: &mut dyn FnMut(&str),
) -> Result<Value, String> {
    let config = payload.options.clone().normalized();
    generate_core(app, payload, &config, cancel, progress, log)
}

#[cfg(target_os = "windows")]
pub(crate) fn generate_result_message(result: &Value) -> String {
    let files = result.get("files").and_then(Value::as_u64).unwrap_or(0);
    let uploaded = result
        .get("uploaded")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if uploaded {
        format!("MOSS 音频已生成并上传到百度网盘（{files} 个文件）")
    } else {
        format!("MOSS 音频已生成到本地（{files} 个文件，未上传）")
    }
}

#[cfg(target_os = "windows")]
fn run_generation_job(app: AppHandle, payload: MossGeneratePayload, cancel: Arc<AtomicBool>) {
    let result = {
        let mut progress = |phase: &str, percent: Option<f64>, message: &str| {
            update_task(&app, phase, percent, message);
        };
        let mut log = |line: &str| append_log(&app, line);
        run_generate_task(&app, &payload, &cancel, &mut progress, &mut log)
    };
    match result {
        Ok(value) => {
            let message = generate_result_message(&value);
            finish_success(&app, value, &message);
        }
        Err(err) => {
            if is_cancelled(&cancel) || err == CANCELLED_MSG {
                finish_cancelled(&app);
            } else {
                fail_task(&app, &err);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn run_install_job(app: AppHandle, cancel: Arc<AtomicBool>) {
    match install_models_inner(&app, &cancel) {
        Ok(result) => finish_success(&app, result, "离线语音模型与运行库已就绪"),
        Err(err) => {
            if is_cancelled(&cancel) || err == CANCELLED_MSG {
                finish_cancelled(&app);
            } else {
                fail_task(&app, &err);
            }
        }
    }
}

#[tauri::command]
pub fn moss_config_get(app: AppHandle) -> Result<Value, String> {
    let config = load_config(&app)?;
    serde_json::to_value(config).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn moss_config_save(app: AppHandle, payload: MossConfig) -> Result<Value, String> {
    let config = payload.normalized();
    save_config(&app, &config)?;
    serde_json::to_value(config).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn moss_status(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || status_inner(&app))
        .await
        .map_err(|e| format!("读取 MOSS 运行环境失败：{e}"))?
}

#[tauri::command]
pub fn moss_task_status() -> Value {
    current_task_snapshot()
}

#[tauri::command]
pub async fn moss_install_runtime(app: AppHandle) -> Result<Value, String> {
    ensure_supported()?;
    let cancel = start_job(&app, "runtime", "准备离线语音模型…")?;
    #[cfg(target_os = "windows")]
    {
        let worker_app = app.clone();
        std::thread::spawn(move || {
            run_install_job(worker_app, cancel);
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cancel;
    }
    Ok(current_task_snapshot())
}

#[tauri::command]
pub async fn moss_start_generate(
    app: AppHandle,
    payload: MossGeneratePayload,
) -> Result<Value, String> {
    ensure_supported()?;
    if payload.book_id.trim().is_empty()
        || payload.path.trim().is_empty()
        || payload.version.trim().is_empty()
    {
        return Err("书籍信息不完整，请刷新书架后重试".into());
    }
    let config = payload.options.clone().normalized();
    let mut cleaned = payload;
    cleaned.options = config;
    let cancel = start_job(&app, "generate", "准备生成 MOSS 听书音频…")?;
    #[cfg(target_os = "windows")]
    {
        let worker_app = app.clone();
        std::thread::spawn(move || {
            run_generation_job(worker_app, cleaned, cancel);
        });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (cleaned, cancel);
    }
    Ok(current_task_snapshot())
}

#[tauri::command]
pub fn moss_cancel(app: AppHandle) -> Result<Value, String> {
    {
        let mut st = lock_state();
        if !st.active {
            return Ok(snapshot_from(&st));
        }
        st.cancel.store(true, Ordering::SeqCst);
        st.message = "正在取消…".into();
        st.updated_at = now_ms();
    }
    emit_snapshot(&app, true);
    Ok(current_task_snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voices_keep_eighteen_with_weiguo_default() {
        assert_eq!(VOICES.len(), 18);
        assert_eq!(default_voice().id, "Weiguo");
        assert_eq!(
            voice_or_default("unknown-voice").id,
            "Weiguo"
        );
        assert_eq!(voice_or_default("ava").id, "Ava");
        assert_eq!(voice_or_default("ava").label, "EN The Bitter Lesson");
    }

    #[test]
    fn config_normalizes_known_fields_and_ignores_legacy() {
        let raw = json!({
            "model": "OpenMOSS-Team/MOSS-TTS-Local-Transformer",
            "referenceAudio": "D:/voice.wav",
            "voiceId": "Ava",
            "voiceLabel": "自定义名称",
            "speed": 9.0,
            "audioFormat": "MP3",
            "loadIn4Bit": true,
            "offload": true,
            "upload": false,
            "maxChars": 5,
            "apiUrl": "http://127.0.0.1:8080/v1/audio/speech",
            "pythonPath": "C:/Python/python.exe"
        });
        let cfg: MossConfig = serde_json::from_value(raw).expect("legacy config should parse");
        let cfg = cfg.normalized();
        assert_eq!(cfg.voice_id, "Ava");
        assert_eq!(cfg.voice_label, "EN The Bitter Lesson");
        assert!((cfg.speed - 2.0).abs() < 1e-9);
        assert_eq!(cfg.audio_format, "mp3");
        assert_eq!(cfg.max_chars, 20);
        assert!(cfg.resume);
        assert!(!cfg.upload);
        assert_eq!(MossConfig::default().voice_id, "Weiguo");
        assert_eq!(MossConfig::default().audio_format, "wav");
        assert_eq!(MossConfig::default().max_chars, 80);
    }

    #[test]
    fn log_lines_strip_ansi_and_cr() {
        let line = "\u{1b}[32mCollecting\u{1b}[0m torch\rDownloading torch 10%\r";
        assert_eq!(normalize_log_line(line), "Downloading torch 10%");
    }
}
