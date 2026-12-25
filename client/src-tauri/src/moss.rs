//! Windows 客户端内置 MOSS 离线听书音频生成：
//! - 应用内管理 Python 运行环境（优先本机 Python 创建隔离 venv；没有 Python 时自动下载内置运行时）
//! - 自动安装 MOSS 依赖（PyTorch / torchaudio / transformers / pypdf 等），日志与进度通过事件回传前端
//! - 内置调用 `tools/book-audio/generate.py` 解析书籍并合成 manifest + 分章音频
//! - 生成完成后直接通过现有百度网盘模块上传到 `.db/书籍/audio/<书名>/`

use crate::baidu;
use crate::book;
use crate::store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const GENERATE_SCRIPT: &str = include_str!("../../../tools/book-audio/generate.py");
const CANCELLED_MSG: &str = "__jt_moss_cancelled__";
const MAX_LOGS: usize = 120;
const TORCH_INDEX_CU128: &str = "https://download.pytorch.org/whl/cu128";
const TORCH_INDEX_CU126: &str = "https://download.pytorch.org/whl/cu126";
const PROBE_CODE: &str = r#"
import json, sys, importlib.util, importlib.metadata
res = {"pythonVersion": "%d.%d.%d" % sys.version_info[:3]}
def pkg_version(name):
    try:
        if importlib.util.find_spec(name) is None:
            return None
        try:
            return importlib.metadata.version(name)
        except Exception:
            return "installed"
    except Exception as exc:
        return "error:" + str(exc)[:160]
for name in ("torch", "torchaudio", "transformers", "numpy", "pypdf", "accelerate", "bitsandbytes"):
    res[name] = pkg_version(name)
if isinstance(res.get("torch"), str) and not res["torch"].startswith("error:"):
    try:
        import torch
        res["cudaAvailable"] = bool(torch.cuda.is_available())
        res["cudaVersion"] = torch.version.cuda or ""
        if torch.cuda.is_available():
            res["gpuName"] = torch.cuda.get_device_name(0)
            res["gpuMemoryMb"] = int(torch.cuda.get_device_properties(0).total_memory / 1048576)
            major, minor = torch.cuda.get_device_capability(0)
            res["gpuComputeCap"] = "%d.%d" % (major, minor)
            try:
                archs = list(torch.cuda.get_arch_list())
            except Exception:
                archs = []
            arch = "sm_%d%d" % (major, minor)
            supported = (not archs) or (arch in archs)
            res["torchArchSupported"] = bool(supported)
            if supported:
                try:
                    t = torch.ones((4, 4), device="cuda", dtype=torch.float16)
                    (t @ t).sum().item()
                    torch.cuda.synchronize()
                    res["cudaKernelOk"] = True
                except Exception as exc:
                    res["cudaKernelOk"] = False
                    res["cudaKernelError"] = str(exc)[:160]
            else:
                res["cudaKernelOk"] = False
    except Exception as exc:
        res["cudaError"] = str(exc)[:200]
print("__JT_MOSS_PROBE__" + json.dumps(res))
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MossConfig {
    pub model: String,
    pub reference_audio: String,
    pub voice_id: String,
    pub voice_label: String,
    pub speed: f64,
    pub audio_format: String,
    pub device: String,
    pub dtype: String,
    pub load_in_4bit: bool,
    pub offload: bool,
    pub resume: bool,
    pub upload: bool,
    pub max_chars: u32,
    pub seed: i64,
    pub api_url: String,
    pub api_voice: String,
    pub api_key: String,
    pub hf_endpoint: String,
    pub pip_index: String,
    pub torch_index: String,
    pub python_path: String,
}

impl Default for MossConfig {
    fn default() -> Self {
        Self {
            model: "OpenMOSS-Team/MOSS-TTS-Local-Transformer".into(),
            reference_audio: String::new(),
            voice_id: "moss-default".into(),
            voice_label: "MOSS 本地音色".into(),
            speed: 1.0,
            audio_format: "wav".into(),
            device: "auto".into(),
            dtype: "auto".into(),
            load_in_4bit: true,
            offload: true,
            resume: true,
            upload: true,
            max_chars: 80,
            seed: 2026,
            api_url: String::new(),
            api_voice: String::new(),
            api_key: String::new(),
            hf_endpoint: "https://hf-mirror.com".into(),
            pip_index: "https://pypi.tuna.tsinghua.edu.cn/simple".into(),
            torch_index: String::new(),
            python_path: String::new(),
        }
    }
}

impl MossConfig {
    fn normalized(mut self) -> Self {
        let defaults = Self::default();
        self.model = self.model.trim().to_string();
        if self.model.is_empty() {
            self.model = defaults.model;
        }
        self.reference_audio = self.reference_audio.trim().to_string();
        self.voice_label = self.voice_label.trim().to_string();
        if self.voice_label.is_empty() {
            self.voice_label = defaults.voice_label;
        }
        self.voice_id = self.voice_id.trim().to_string();
        if self.voice_id.is_empty() {
            self.voice_id = if self.reference_audio.is_empty() {
                "moss-default".into()
            } else {
                Path::new(&self.reference_audio)
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "moss-default".into())
            };
        }
        if !self.speed.is_finite() {
            self.speed = 1.0;
        }
        self.speed = self.speed.clamp(0.5, 2.0);
        self.audio_format = self.audio_format.trim().to_ascii_lowercase();
        if self.audio_format != "mp3" {
            self.audio_format = "wav".into();
        }
        self.device = self.device.trim().to_ascii_lowercase();
        if !matches!(self.device.as_str(), "auto" | "cuda" | "cpu") {
            self.device = "auto".into();
        }
        self.dtype = self.dtype.trim().to_ascii_lowercase();
        if !matches!(self.dtype.as_str(), "auto" | "float16" | "bfloat16" | "float32") {
            self.dtype = "auto".into();
        }
        self.max_chars = self.max_chars.clamp(20, 300);
        self.api_url = self.api_url.trim().to_string();
        self.api_voice = self.api_voice.trim().to_string();
        self.api_key = self.api_key.trim().to_string();
        self.hf_endpoint = self.hf_endpoint.trim().trim_end_matches('/').to_string();
        self.pip_index = self.pip_index.trim().to_string();
        self.torch_index = self.torch_index.trim().trim_end_matches('/').to_string();
        // 旧版本默认写入的 cu128 源：清空为自动选择，避免 Pascal 等老显卡安装不兼容的 CUDA 12.8 构建。
        if self.torch_index == TORCH_INDEX_CU128 {
            self.torch_index.clear();
        }
        self.python_path = self.python_path.trim().trim_matches('"').to_string();
        self
    }
}

#[derive(Debug, Clone, Deserialize)]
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

#[derive(Debug, Clone)]
struct PythonInterp {
    program: String,
    version: String,
    kind: String,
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
    pid: Option<u32>,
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
            pid: None,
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
        st.pid = None;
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
        st.pid = None;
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
        st.pid = None;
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
        st.pid = None;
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

fn command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn kill_process_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        let _ = command("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = command("kill")
            .args(["-9", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn apply_envs(cmd: &mut Command, envs: &[(String, String)]) {
    for (key, value) in envs {
        cmd.env(key, value);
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

fn runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = moss_root(app)?.join("runtime");
    fs::create_dir_all(&dir).map_err(|e| format!("创建 MOSS 运行环境目录失败：{e}"))?;
    Ok(dir)
}

fn scripts_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(moss_root(app)?.join("scripts"))
}

fn ensure_scripts(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = scripts_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建 MOSS 脚本目录失败：{e}"))?;
    let script = dir.join("generate.py");
    let need_write = match fs::read_to_string(&script) {
        Ok(existing) => existing != GENERATE_SCRIPT,
        Err(_) => true,
    };
    if need_write {
        fs::write(&script, GENERATE_SCRIPT.as_bytes())
            .map_err(|e| format!("写入 MOSS 生成脚本失败：{e}"))?;
    }
    Ok(dir)
}

fn venv_python_path(runtime: &Path) -> PathBuf {
    if cfg!(target_os = "windows") {
        runtime.join("venv").join("Scripts").join("python.exe")
    } else {
        runtime.join("venv").join("bin").join("python")
    }
}

fn embedded_python_path(runtime: &Path) -> PathBuf {
    if cfg!(target_os = "windows") {
        runtime.join("python").join("python.exe")
    } else {
        runtime.join("python").join("bin").join("python3")
    }
}

fn validate_python(program: &str, prefix: &[String]) -> Option<PythonInterp> {
    let mut cmd = command(program);
    for arg in prefix {
        cmd.arg(arg);
    }
    cmd.args([
        "-c",
        "import sys; print(sys.executable); print('%d.%d.%d' % sys.version_info[:3])",
    ]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines = text.lines();
    let executable = lines.next().unwrap_or("").trim();
    let version = lines.next().unwrap_or("").trim();
    let mut parts = version.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    if (major, minor) < (3, 10) || executable.is_empty() {
        return None;
    }
    Some(PythonInterp {
        program: executable.to_string(),
        version: version.to_string(),
        kind: "system".into(),
    })
}

fn validate_python_path(path: &Path, kind: &str) -> Option<PythonInterp> {
    if !path.is_file() {
        return None;
    }
    let mut interp = validate_python(&path.to_string_lossy(), &[])?;
    interp.kind = kind.to_string();
    Some(interp)
}

fn find_base_python(config: &MossConfig) -> Option<PythonInterp> {
    let mut candidates: Vec<(String, Vec<String>)> = Vec::new();
    for raw in [
        std::env::var("JT_MOSS_PYTHON").unwrap_or_default(),
        config.python_path.clone(),
    ] {
        let value = raw.trim().trim_matches('"').to_string();
        if !value.is_empty() {
            candidates.push((value, Vec::new()));
        }
    }
    candidates.push(("py".into(), vec!["-3".into()]));
    candidates.push(("python".into(), Vec::new()));
    candidates.push(("python3".into(), Vec::new()));
    for (program, prefix) in candidates {
        if let Some(interp) = validate_python(&program, &prefix) {
            return Some(interp);
        }
    }
    None
}

fn runtime_interpreter(app: &AppHandle, _config: &MossConfig) -> Result<Option<PythonInterp>, String> {
    let runtime = runtime_dir(app)?;
    let venv = venv_python_path(&runtime);
    if venv.is_file() {
        if let Some(interp) = validate_python_path(&venv, "venv") {
            return Ok(Some(interp));
        }
    }
    let embedded = embedded_python_path(&runtime);
    if embedded.is_file() {
        if let Some(interp) = validate_python_path(&embedded, "embedded") {
            return Ok(Some(interp));
        }
    }
    Ok(None)
}

fn query_nvidia_smi(fields: &str) -> Option<String> {
    let query = format!("--query-gpu={fields}");
    let mut cmd = command("nvidia-smi");
    cmd.args([query.as_str(), "--format=csv,noheader,nounits"]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().to_string())
}

fn gpu_info() -> Value {
    let line = query_nvidia_smi("name,memory.total,driver_version,compute_cap")
        .or_else(|| query_nvidia_smi("name,memory.total,driver_version"))
        .unwrap_or_default();
    if line.is_empty() {
        return json!({
            "hasNvidia": false,
            "name": "",
            "memoryMb": 0,
            "driver": "",
            "computeCap": 0.0,
        });
    }
    let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
    let name = parts.first().copied().unwrap_or("").to_string();
    let memory = parts
        .get(1)
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let driver = parts.get(2).copied().unwrap_or("").to_string();
    let compute_cap = parts
        .get(3)
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.0);
    json!({
        "hasNvidia": !name.is_empty(),
        "name": name,
        "memoryMb": memory,
        "driver": driver,
        "computeCap": compute_cap,
    })
}

fn python_envs(app: &AppHandle, config: &MossConfig) -> Result<Vec<(String, String)>, String> {
    let root = moss_root(app)?;
    let hf_home = root.join("hf-home");
    let mut envs: Vec<(String, String)> = vec![
        ("PYTHONIOENCODING".into(), "utf-8".into()),
        ("PYTHONUTF8".into(), "1".into()),
        ("PYTHONUNBUFFERED".into(), "1".into()),
        ("PIP_DISABLE_PIP_VERSION_CHECK".into(), "1".into()),
        ("HF_HOME".into(), hf_home.to_string_lossy().to_string()),
        ("HF_HUB_DISABLE_SYMLINKS_WARNING".into(), "1".into()),
        ("HF_HUB_DISABLE_TELEMETRY".into(), "1".into()),
        ("TOKENIZERS_PARALLELISM".into(), "false".into()),
        ("TRANSFORMERS_NO_ADVISORY_WARNINGS".into(), "1".into()),
    ];
    if !config.hf_endpoint.trim().is_empty() {
        envs.push(("HF_ENDPOINT".into(), config.hf_endpoint.trim().to_string()));
    }
    if !config.api_key.trim().is_empty() {
        envs.push(("MOSS_TTS_API_KEY".into(), config.api_key.trim().to_string()));
    }
    Ok(envs)
}

fn pump_reader<R: Read>(reader: R, tx: mpsc::Sender<String>) {
    let mut reader = BufReader::new(reader);
    let mut buffer = Vec::new();
    loop {
        let available = match reader.fill_buf() {
            Ok(chunk) => chunk,
            Err(_) => break,
        };
        if available.is_empty() {
            break;
        }
        if let Some(pos) = available
            .iter()
            .position(|byte| *byte == b'\n' || *byte == b'\r')
        {
            buffer.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            let text = String::from_utf8_lossy(&buffer).to_string();
            buffer.clear();
            if !text.trim().is_empty() && tx.send(text).is_err() {
                break;
            }
        } else {
            let len = available.len();
            buffer.extend_from_slice(available);
            reader.consume(len);
        }
    }
    if !buffer.is_empty() {
        let text = String::from_utf8_lossy(&buffer).to_string();
        let _ = tx.send(text);
    }
}

fn run_streaming<F>(
    _app: &AppHandle,
    program: &str,
    args: &[String],
    envs: &[(String, String)],
    cwd: Option<&Path>,
    mut on_line: F,
) -> Result<i32, String>
where
    F: FnMut(String),
{
    let mut cmd = command(program);
    cmd.args(args);
    apply_envs(&mut cmd, envs);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 {program}：{e}"))?;
    let pid = child.id();
    {
        let mut st = lock_state();
        st.pid = Some(pid);
        st.updated_at = now_ms();
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, rx) = mpsc::channel::<String>();
    if let Some(out) = stdout {
        let tx_out = tx.clone();
        std::thread::spawn(move || pump_reader(out, tx_out));
    }
    if let Some(err) = stderr {
        let tx_err = tx.clone();
        std::thread::spawn(move || pump_reader(err, tx_err));
    }
    drop(tx);
    for line in rx {
        on_line(line);
    }
    let status = child.wait().map_err(|e| format!("等待进程结束失败：{e}"))?;
    {
        let mut st = lock_state();
        if st.pid == Some(pid) {
            st.pid = None;
        }
        st.updated_at = now_ms();
    }
    Ok(status.code().unwrap_or(-1))
}

fn run_command(
    app: &AppHandle,
    program: &str,
    args: &[String],
    envs: &[(String, String)],
    cwd: Option<&Path>,
    phase: &str,
) -> Result<i32, String> {
    run_streaming(app, program, args, envs, cwd, |line| {
        let clean = normalize_log_line(&line);
        if clean.is_empty() {
            return;
        }
        append_log(app, &clean);
        if clean.starts_with("Collecting ")
            || clean.starts_with("Downloading ")
            || clean.starts_with("Installing ")
            || clean.starts_with("Successfully installed")
            || clean.starts_with("Using cached ")
        {
            update_task(app, phase, None, &truncate_chars(&clean, 150));
        }
    })
}

fn probe_env(app: &AppHandle, interp: &PythonInterp, config: &MossConfig) -> Value {
    let envs = python_envs(app, config).unwrap_or_default();
    let mut cmd = command(&interp.program);
    cmd.args(["-c", PROBE_CODE]);
    apply_envs(&mut cmd, &envs);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = match cmd.output() {
        Ok(out) => out,
        Err(err) => return json!({"error": format!("读取 Python 环境失败：{err}")}),
    };
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        if let Some(rest) = line.trim().strip_prefix("__JT_MOSS_PROBE__") {
            if let Ok(value) = serde_json::from_str::<Value>(rest.trim()) {
                return value;
            }
        }
    }
    json!({"error": "无法解析 Python 环境信息"})
}

fn package_ok(probe: &Value, name: &str) -> bool {
    probe
        .get(name)
        .and_then(Value::as_str)
        .map(|value| {
            let trimmed = value.trim();
            !trimmed.is_empty() && !trimmed.starts_with("error:")
        })
        .unwrap_or(false)
}

fn probe_str(probe: &Value, name: &str) -> String {
    probe
        .get(name)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn missing_packages(probe: &Value, config: &MossConfig) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    if config.api_url.trim().is_empty() {
        for name in ["torch", "torchaudio", "transformers"] {
            if !package_ok(probe, name) {
                missing.push(name.to_string());
            }
        }
    }
    for name in ["numpy", "pypdf"] {
        if !package_ok(probe, name) {
            missing.push(name.to_string());
        }
    }
    if config.api_url.trim().is_empty() && (config.offload || config.load_in_4bit) {
        if !package_ok(probe, "accelerate") {
            missing.push("accelerate".into());
        }
    }
    if config.api_url.trim().is_empty() && config.load_in_4bit && !package_ok(probe, "bitsandbytes") {
        missing.push("bitsandbytes".into());
    }
    missing
}

fn gpu_has_nvidia(gpu: &Value) -> bool {
    gpu.get("hasNvidia").and_then(Value::as_bool).unwrap_or(false)
}

fn gpu_compute_cap(gpu: &Value) -> f64 {
    gpu.get("computeCap").and_then(Value::as_f64).unwrap_or(0.0)
}

fn torch_cuda_incompatible(probe: &Value) -> bool {
    if !package_ok(probe, "torch") {
        return false;
    }
    if probe_str(probe, "cudaVersion").trim().is_empty() {
        return true;
    }
    match probe.get("cudaAvailable").and_then(Value::as_bool) {
        Some(true) => probe.get("cudaKernelOk").and_then(Value::as_bool) == Some(false),
        Some(false) => false,
        None => probe
            .get("cudaError")
            .and_then(Value::as_str)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false),
    }
}

fn select_torch_index(configured: &str, gpu: &Value) -> String {
    let value = configured.trim().trim_end_matches('/');
    // 兼容旧版本默认保存的 cu128：视为“自动选择”，避免 Pascal 显卡安装不兼容的 CUDA 12.8 构建。
    let is_legacy_default = value == TORCH_INDEX_CU128;
    if !value.is_empty() && !is_legacy_default {
        return value.to_string();
    }
    if !gpu_has_nvidia(gpu) {
        return String::new();
    }
    let cap = gpu_compute_cap(gpu);
    if cap < 7.0 {
        // 算力 < 7.0（Pascal/Volta 之前，如 GTX 10 系列）或无法读取算力时，选择支持 sm_50+ 的 CUDA 12.6。
        TORCH_INDEX_CU126.into()
    } else {
        TORCH_INDEX_CU128.into()
    }
}

fn pick_torch_index(config: &MossConfig, gpu: &Value) -> String {
    select_torch_index(&config.torch_index, gpu)
}

fn download_file(url: &str, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建下载目录失败：{e}"))?;
    }
    let dest_str = dest.to_string_lossy().to_string();
    let result = command("curl.exe")
        .args([
            "-L",
            "--fail",
            "--retry",
            "2",
            "--connect-timeout",
            "20",
            "-o",
            &dest_str,
            url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if let Ok(status) = result {
        if status.success() && dest.is_file() && fs::metadata(dest).map(|m| m.len() > 0).unwrap_or(false) {
            return Ok(());
        }
    }
    let url_escaped = url.replace('\'', "''");
    let dest_escaped = dest_str.replace('\'', "''");
    let script = format!(
        "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri '{url_escaped}' -OutFile '{dest_escaped}'"
    );
    let output = command("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| format!("启动下载程序失败：{e}"))?;
    if output.status.success() && dest.is_file() && fs::metadata(dest).map(|m| m.len() > 0).unwrap_or(false) {
        Ok(())
    } else {
        Err(format!("下载失败：{url}"))
    }
}

fn extract_zip(zip_path: &Path, dest_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dest_dir).map_err(|e| format!("创建解压目录失败：{e}"))?;
    let zip_str = zip_path.to_string_lossy().to_string();
    let dir_str = dest_dir.to_string_lossy().to_string();
    let tar = command("tar.exe")
        .args(["-xf", &zip_str, "-C", &dir_str])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if let Ok(status) = tar {
        if status.success() {
            return Ok(());
        }
    }
    let zip_escaped = zip_str.replace('\'', "''");
    let dir_escaped = dir_str.replace('\'', "''");
    let script = format!(
        "Expand-Archive -LiteralPath '{zip_escaped}' -DestinationPath '{dir_escaped}' -Force"
    );
    let output = command("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| format!("启动解压程序失败：{e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err("解压 Python 运行时失败".into())
    }
}

fn create_venv(
    app: &AppHandle,
    base: &PythonInterp,
    base_percent: f64,
    span: f64,
    cancel: &AtomicBool,
) -> Result<PythonInterp, String> {
    let runtime = runtime_dir(app)?;
    let venv_dir = runtime.join("venv");
    if venv_dir.exists() {
        let _ = fs::remove_dir_all(&venv_dir);
    }
    update_task(
        app,
        "python",
        Some(base_percent),
        &format!("正在创建隔离 Python 环境（Python {}）…", base.version),
    );
    let args: Vec<String> = vec![
        "-m".into(),
        "venv".into(),
        venv_dir.to_string_lossy().to_string(),
    ];
    let code = run_command(app, &base.program, &args, &[], None, "python")?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    if code != 0 {
        return Err(format!("创建 Python 虚拟环境失败（退出码 {code}），请查看运行日志"));
    }
    let py_path = venv_python_path(&runtime);
    let interp = validate_python_path(&py_path, "venv")
        .ok_or_else(|| "创建虚拟环境后未找到可用的 Python".to_string())?;
    update_task(
        app,
        "python",
        Some(base_percent + span * 0.8),
        "Python 运行环境已创建",
    );
    Ok(interp)
}

fn download_embedded_python(
    app: &AppHandle,
    base_percent: f64,
    span: f64,
    cancel: &AtomicBool,
) -> Result<PythonInterp, String> {
    let runtime = runtime_dir(app)?;
    let py_dir = runtime.join("python");
    if py_dir.exists() {
        let _ = fs::remove_dir_all(&py_dir);
    }
    fs::create_dir_all(&py_dir).map_err(|e| format!("创建内置 Python 目录失败：{e}"))?;
    let zip_path = runtime.join("python-embed.zip");
    update_task(app, "python", Some(base_percent), "正在下载内置 Python 运行时…");
    let urls = [
        "https://mirrors.huaweicloud.com/python/3.11.9/python-3.11.9-embed-amd64.zip",
        "https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip",
    ];
    let mut downloaded = false;
    let mut last_err = String::new();
    for url in urls {
        if is_cancelled(cancel) {
            return Err(CANCELLED_MSG.into());
        }
        match download_file(url, &zip_path) {
            Ok(()) => {
                let size = fs::metadata(&zip_path).map(|m| m.len()).unwrap_or(0);
                if size > 1_000_000 {
                    downloaded = true;
                    break;
                }
                last_err = format!("下载文件过小（{size} 字节）");
            }
            Err(err) => last_err = err,
        }
    }
    if !downloaded {
        return Err(format!("下载内置 Python 运行时失败：{last_err}"));
    }
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    update_task(
        app,
        "python",
        Some(base_percent + span * 0.25),
        "正在解压内置 Python 运行时…",
    );
    extract_zip(&zip_path, &py_dir)?;
    let _ = fs::remove_file(&zip_path);
    // 启用 site-packages 与 import site
    if let Ok(entries) = fs::read_dir(&py_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with("._pth") {
                let raw = fs::read_to_string(&path).unwrap_or_default();
                let mut lines: Vec<String> = raw
                    .lines()
                    .map(|line| {
                        if line.trim() == "#import site" {
                            "import site".to_string()
                        } else {
                            line.to_string()
                        }
                    })
                    .collect();
                if !lines.iter().any(|line| line.trim().eq_ignore_ascii_case("Lib\\site-packages")) {
                    lines.push("Lib\\site-packages".into());
                }
                let content = format!("{}\r\n", lines.join("\r\n"));
                let _ = fs::write(&path, content.as_bytes());
            }
        }
    }
    let py_exe = embedded_python_path(&runtime);
    if !py_exe.is_file() {
        return Err("解压内置 Python 后未找到 python.exe".into());
    }
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    update_task(
        app,
        "python",
        Some(base_percent + span * 0.5),
        "正在安装 pip…",
    );
    let get_pip = py_dir.join("get-pip.py");
    let mut pip_downloaded = false;
    for url in [
        "https://bootstrap.pypa.io/get-pip.py",
    ] {
        if download_file(url, &get_pip).is_ok() {
            pip_downloaded = true;
            break;
        }
    }
    if !pip_downloaded {
        return Err("下载 get-pip.py 失败".into());
    }
    let envs = vec![
        ("PYTHONIOENCODING".to_string(), "utf-8".to_string()),
        ("PYTHONUTF8".to_string(), "1".to_string()),
    ];
    let args = vec![
        get_pip.to_string_lossy().to_string(),
        "--no-warn-script-location".into(),
    ];
    let code = run_command(app, &py_exe.to_string_lossy(), &args, &envs, None, "python")?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    if code != 0 {
        return Err(format!("安装 pip 失败（退出码 {code}）"));
    }
    let _ = fs::remove_file(&get_pip);
    let interp = validate_python_path(&py_exe, "embedded")
        .ok_or_else(|| "内置 Python 运行时不可用".to_string())?;
    Ok(interp)
}

fn ensure_runtime_ready(
    app: &AppHandle,
    config: &MossConfig,
    base_percent: f64,
    span: f64,
    cancel: &AtomicBool,
) -> Result<(PythonInterp, Value), String> {
    let report = |pct: f64, phase: &str, msg: &str| {
        if is_cancelled(cancel) {
            return;
        }
        let overall = base_percent + span * (pct.clamp(0.0, 100.0) / 100.0);
        update_task(app, phase, Some(overall), msg);
    };
    report(1.0, "python", "检查 MOSS Python 运行环境…");
    let _ = ensure_scripts(app)?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let interp = match runtime_interpreter(app, config)? {
        Some(interp) => interp,
        None => match find_base_python(config) {
            Some(base) => {
                report(
                    5.0,
                    "python",
                    &format!("正在创建隔离 Python 环境（Python {}）…", base.version),
                );
                let interp = create_venv(app, &base, base_percent + span * 0.05, span * 0.15, cancel)?;
                interp
            }
            None => {
                report(5.0, "python", "未找到本机 Python，将自动下载内置 Python 运行时…");
                download_embedded_python(app, base_percent + span * 0.05, span * 0.15, cancel)?
            }
        },
    };
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let envs = python_envs(app, config)?;
    report(22.0, "check", "检查 MOSS Python 依赖…");
    let gpu = gpu_info();
    let wants_cuda = config.device != "cpu" && gpu_has_nvidia(&gpu);
    let mut probe = probe_env(app, &interp, config);

    if config.api_url.trim().is_empty() {
        let torch_missing = !package_ok(&probe, "torch") || !package_ok(&probe, "torchaudio");
        let torch_incompatible = package_ok(&probe, "torch")
            && wants_cuda
            && torch_cuda_incompatible(&probe);
        let reinstall_torch = torch_incompatible;
        if torch_missing || reinstall_torch {
            let torch_index = pick_torch_index(config, &gpu);
            if reinstall_torch {
                report(26.0, "install", "检测到当前 PyTorch 与显卡不兼容，正在重新安装适配的 CUDA 版本（首次需下载数 GB）…");
            } else {
                report(26.0, "install", "正在安装 PyTorch / torchaudio（首次需下载数 GB，请保持网络畅通）…");
            }
            let mut args: Vec<String> = vec![
                "-m".into(),
                "pip".into(),
                "install".into(),
                "--disable-pip-version-check".into(),
                "--no-input".into(),
                "--prefer-binary".into(),
            ];
            if reinstall_torch {
                args.push("--force-reinstall".into());
                args.push("--no-deps".into());
            }
            if !torch_index.is_empty() {
                args.push("--index-url".into());
                args.push(torch_index);
                if !config.pip_index.is_empty() {
                    args.push("--extra-index-url".into());
                    args.push(config.pip_index.clone());
                }
            } else if !config.pip_index.is_empty() {
                args.push("-i".into());
                args.push(config.pip_index.clone());
            }
            args.push("torch==2.9.1".into());
            args.push("torchaudio==2.9.1".into());
            let code = run_command(app, &interp.program, &args, &envs, None, "install")?;
            if is_cancelled(cancel) {
                return Err(CANCELLED_MSG.into());
            }
            if code != 0 {
                return Err(format!("PyTorch 安装失败（退出码 {code}），请查看运行日志"));
            }
            report(58.0, "install", "PyTorch 安装完成，继续检查依赖…");
            probe = probe_env(app, &interp, config);
        }
    }

    let mut specs: Vec<String> = Vec::new();
    if config.api_url.trim().is_empty() {
        if !package_ok(&probe, "transformers") || !probe_str(&probe, "transformers").starts_with("5.") {
            specs.push("transformers==5.0.0".into());
        }
    }
    if !package_ok(&probe, "numpy") {
        specs.push("numpy".into());
    }
    if !package_ok(&probe, "pypdf") {
        specs.push("pypdf".into());
    }
    if config.api_url.trim().is_empty() && (config.offload || config.load_in_4bit) && !package_ok(&probe, "accelerate") {
        specs.push("accelerate".into());
    }
    if !specs.is_empty() {
        report(62.0, "install", &format!("正在安装 MOSS 依赖：{}…", specs.join(" ")));
        let mut args: Vec<String> = vec![
            "-m".into(),
            "pip".into(),
            "install".into(),
            "--disable-pip-version-check".into(),
            "--no-input".into(),
            "--prefer-binary".into(),
        ];
        if !config.pip_index.is_empty() {
            args.push("-i".into());
            args.push(config.pip_index.clone());
        }
        args.extend(specs);
        let code = run_command(app, &interp.program, &args, &envs, None, "install")?;
        if is_cancelled(cancel) {
            return Err(CANCELLED_MSG.into());
        }
        if code != 0 {
            return Err(format!("MOSS 依赖安装失败（退出码 {code}），请查看运行日志"));
        }
        report(84.0, "install", "依赖安装完成，校验运行环境…");
        probe = probe_env(app, &interp, config);
    }

    if config.api_url.trim().is_empty() && config.load_in_4bit && !package_ok(&probe, "bitsandbytes") {
        report(88.0, "install", "正在安装 4bit 量化依赖 bitsandbytes…");
        let mut args: Vec<String> = vec![
            "-m".into(),
            "pip".into(),
            "install".into(),
            "--disable-pip-version-check".into(),
            "--no-input".into(),
            "--prefer-binary".into(),
        ];
        if !config.pip_index.is_empty() {
            args.push("-i".into());
            args.push(config.pip_index.clone());
        }
        args.push("bitsandbytes".into());
        let code = run_command(app, &interp.program, &args, &envs, None, "install")?;
        if is_cancelled(cancel) {
            return Err(CANCELLED_MSG.into());
        }
        if code != 0 {
            append_log(app, "[warn] bitsandbytes 安装失败，可关闭 4bit 量化后重试");
        }
        probe = probe_env(app, &interp, config);
    }

    let missing = missing_packages(&probe, config);
    if !missing.is_empty() {
        if config.load_in_4bit && missing.iter().any(|name| name == "bitsandbytes") {
            return Err("bitsandbytes 安装失败，无法启用 4bit 量化；请关闭“4bit 量化”或检查网络后重试".into());
        }
        return Err(format!("运行环境仍缺少依赖：{}", missing.join("、")));
    }
    if config.api_url.trim().is_empty() && wants_cuda && torch_cuda_incompatible(&probe) {
        let cuda_version = probe_str(&probe, "cudaVersion");
        let cap = gpu_compute_cap(&gpu);
        let cap_text = if cap > 0.0 { format!("{cap:.1}") } else { "未知".into() };
        return Err(format!(
            "当前 PyTorch（CUDA {}）与显卡算力 {} 不兼容，重新安装后仍无法运行 CUDA 内核；请检查高级设置中的 PyTorch 安装源或更新显卡驱动",
            if cuda_version.is_empty() { "未知" } else { cuda_version.as_str() },
            cap_text
        ));
    }
    report(99.0, "ready", "MOSS 运行环境已就绪");
    Ok((interp, probe))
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

fn runtime_summary(
    interp: &PythonInterp,
    probe: &Value,
    config: &MossConfig,
) -> Value {
    let missing = missing_packages(probe, config);
    let gpu = gpu_info();
    let cuda_incompatible = config.api_url.trim().is_empty()
        && config.device != "cpu"
        && gpu_has_nvidia(&gpu)
        && torch_cuda_incompatible(probe);
    let ready = missing.is_empty() && !cuda_incompatible;
    let message = if ready {
        "运行环境已就绪".to_string()
    } else if cuda_incompatible {
        let cap = gpu_compute_cap(&gpu);
        format!(
            "当前 PyTorch CUDA {}构建与显卡算力 {} 不兼容；点击“重新校验/修复运行环境”或直接生成会自动重装适配版本",
            {
                let version = probe_str(probe, "cudaVersion");
                if version.trim().is_empty() { String::new() } else { format!("{} ", version.trim()) }
            },
            if cap > 0.0 { format!("{cap:.1}") } else { "未知".into() }
        )
    } else {
        format!("缺少依赖：{}", missing.join("、"))
    };
    json!({
        "installed": true,
        "ready": ready,
        "missing": missing,
        "cudaIncompatible": cuda_incompatible,
        "message": message,
        "interpreter": {
            "program": interp.program,
            "version": interp.version,
            "kind": interp.kind,
        },
        "probe": probe,
    })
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
            "runtime": Value::Null,
        }));
    }
    let root = moss_root(app)?;
    let runtime_path = runtime_dir(app)?;
    let scripts_path = scripts_dir(app)?;
    let gpu = gpu_info();
    let runtime_py = runtime_interpreter(app, &config)?;
    let base_py = if runtime_py.is_none() {
        find_base_python(&config)
    } else {
        None
    };
    let runtime = match &runtime_py {
        Some(interp) => {
            let probe = probe_env(app, interp, &config);
            let mut summary = runtime_summary(interp, &probe, &config);
            if let Some(obj) = summary.as_object_mut() {
                obj.insert(
                    "needsDownloadPython".into(),
                    Value::Bool(false),
                );
            }
            summary
        }
        None => {
            let missing = missing_packages(&Value::Null, &config);
            json!({
                "installed": false,
                "ready": false,
                "missing": missing,
                "cudaIncompatible": false,
                "message": "尚未准备 MOSS 运行环境（点击“准备运行环境”或直接生成时会自动安装依赖）",
                "interpreter": Value::Null,
                "probe": Value::Null,
                "needsDownloadPython": base_py.is_none(),
            })
        }
    };
    Ok(json!({
        "platformSupported": true,
        "config": config,
        "task": task,
        "runtime": {
            "rootDir": root.to_string_lossy(),
            "runtimeDir": runtime_path.to_string_lossy(),
            "scriptsDir": scripts_path.to_string_lossy(),
            "gpu": gpu,
            "basePython": base_py.as_ref().map(|item| json!({
                "program": item.program,
                "version": item.version,
            })),
            "installed": runtime.get("installed").and_then(Value::as_bool).unwrap_or(false),
            "ready": runtime.get("ready").and_then(Value::as_bool).unwrap_or(false),
            "missing": runtime.get("missing").cloned().unwrap_or_else(|| json!([])),
            "cudaIncompatible": runtime.get("cudaIncompatible").and_then(Value::as_bool).unwrap_or(false),
            "message": runtime.get("message").cloned().unwrap_or_else(|| json!("")),
            "interpreter": runtime.get("interpreter").cloned().unwrap_or(Value::Null),
            "probe": runtime.get("probe").cloned().unwrap_or(Value::Null),
            "needsDownloadPython": runtime.get("needsDownloadPython").and_then(Value::as_bool).unwrap_or(false),
        }
    }))
}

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

fn handle_generator_line(app: &AppHandle, raw: &str) {
    let stripped = strip_ansi(raw);
    let clean = stripped
        .split('\r')
        .filter(|part| !part.trim().is_empty())
        .last()
        .unwrap_or("")
        .trim()
        .to_string();
    if clean.is_empty() {
        return;
    }
    if let Some(rest) = clean.strip_prefix("[jt-progress]") {
        if let Ok(value) = serde_json::from_str::<Value>(rest.trim()) {
            let phase = value
                .get("phase")
                .and_then(Value::as_str)
                .unwrap_or("synth");
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("");
            let percent = value.get("percent").and_then(Value::as_f64);
            let overall = percent.map(|p| 20.0 + p.clamp(0.0, 100.0) * 0.65);
            update_task(app, phase, overall, message);
        }
        return;
    }
    append_log(app, &clean);
    if clean.contains("it/s")
        || clean.contains("B/s")
        || clean.contains("Downloading")
        || clean.contains("Fetching")
    {
        let phase = {
            let st = lock_state();
            st.phase.clone()
        };
        if phase == "model" || phase == "install" {
            update_task(
                app,
                &phase,
                None,
                &format!("正在加载 MOSS 模型：{}", truncate_chars(&clean, 140)),
            );
        }
    }
}

fn generate_inner(
    app: &AppHandle,
    req: &MossGeneratePayload,
    config: &MossConfig,
    cancel: &AtomicBool,
) -> Result<(), String> {
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    update_task(app, "preparing", Some(2.0), "正在准备书籍文件…");
    let (cached_path, _fmt) = tauri::async_runtime::block_on(book::ensure_book_file_for_moss(
        app,
        &req.book_id,
        &req.path,
        &req.version,
        req.format.clone(),
    ))?;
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
    if !config.reference_audio.is_empty() {
        let reference = PathBuf::from(&config.reference_audio);
        if !reference.is_file() {
            return Err(format!("参考音色音频不存在：{}", config.reference_audio));
        }
    }
    let (interp, _probe) = ensure_runtime_ready(app, config, 3.0, 17.0, cancel)?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    let root = moss_root(app)?;
    let scripts = ensure_scripts(app)?;
    let script = scripts.join("generate.py");
    let out_root = root.join("out");
    fs::create_dir_all(&out_root).map_err(|e| format!("创建 MOSS 输出目录失败：{e}"))?;
    let envs = python_envs(app, config)?;
    let mut args: Vec<String> = vec![
        script.to_string_lossy().to_string(),
        "--book".into(),
        cached_path.to_string_lossy().to_string(),
        "--book-name".into(),
        book_filename.clone(),
        "--out".into(),
        out_root.to_string_lossy().to_string(),
        "--model".into(),
        config.model.clone(),
        "--device".into(),
        config.device.clone(),
        "--dtype".into(),
        config.dtype.clone(),
        "--voice-id".into(),
        config.voice_id.clone(),
        "--voice-label".into(),
        config.voice_label.clone(),
        "--speed".into(),
        format!("{:.3}", config.speed),
        "--format".into(),
        config.audio_format.clone(),
        "--max-chars".into(),
        config.max_chars.to_string(),
        "--seed".into(),
        config.seed.to_string(),
        "--book-version".into(),
        req.version.clone(),
        "--progress".into(),
    ];
    if !config.reference_audio.is_empty() {
        args.push("--reference-audio".into());
        args.push(config.reference_audio.clone());
    }
    if config.load_in_4bit {
        args.push("--load-in-4bit".into());
    }
    if config.offload {
        args.push("--offload".into());
    }
    if config.resume {
        args.push("--resume".into());
    }
    if !config.api_url.is_empty() {
        args.push("--api-url".into());
        args.push(config.api_url.clone());
    }
    if !config.api_voice.is_empty() {
        args.push("--api-voice".into());
        args.push(config.api_voice.clone());
    }
    update_task(app, "synth", Some(20.0), "正在启动 MOSS 语音合成…");
    let code = run_streaming(app, &interp.program, &args, &envs, None, |line| {
        handle_generator_line(app, &line);
    })?;
    if is_cancelled(cancel) {
        return Err(CANCELLED_MSG.into());
    }
    if code != 0 {
        return Err(format!("MOSS 音频生成失败（退出码 {code}），请查看运行日志"));
    }
    let book_out_dir = out_root.join(&book_filename);
    let manifest_path = book_out_dir.join("manifest.json");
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
    if !config.upload {
        update_task(app, "generated", Some(95.0), "音频已生成到本地（未上传百度网盘）");
        let result = json!({
            "bookId": req.book_id,
            "bookPath": req.path,
            "bookTitle": req.title,
            "bookFilename": book_filename,
            "uploaded": false,
            "remoteDir": "",
            "localDir": book_out_dir.to_string_lossy(),
            "model": config.model,
            "voiceId": config.voice_id,
            "voiceLabel": config.voice_label,
            "speed": config.speed,
            "audioFormat": config.audio_format,
            "files": local_files.len(),
            "bytes": local_bytes,
        });
        finish_success(
            app,
            result,
            &format!("MOSS 音频已生成到本地（{} 个文件，未上传）", local_files.len()),
        );
        return Ok(());
    }
    update_task(app, "upload", Some(86.0), "正在上传到百度网盘…");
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
                    86.0 + 12.0 * ((done.min(total_bytes) as f64) / (total_bytes as f64))
                } else {
                    92.0
                };
                update_task(
                    app,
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
            86.0 + 12.0 * ((uploaded_bytes.min(total_bytes) as f64) / (total_bytes as f64))
        } else {
            92.0
        };
        update_task(
            app,
            "upload",
            Some(pct),
            &format!("已上传 {uploaded_files}/{total_files} 个文件"),
        );
    }
    let result = json!({
        "bookId": req.book_id,
        "bookPath": req.path,
        "bookTitle": req.title,
        "bookFilename": book_filename,
        "uploaded": true,
        "remoteDir": remote_root,
        "localDir": book_out_dir.to_string_lossy(),
        "model": config.model,
        "voiceId": config.voice_id,
        "voiceLabel": config.voice_label,
        "speed": config.speed,
        "audioFormat": config.audio_format,
        "files": uploaded_files,
        "bytes": uploaded_bytes,
    });
    finish_success(
        app,
        result,
        &format!("MOSS 音频已生成并上传到百度网盘（{uploaded_files} 个文件）"),
    );
    Ok(())
}

fn run_generation_job(app: AppHandle, payload: MossGeneratePayload, cancel: Arc<AtomicBool>) {
    let config = payload.options.clone().normalized();
    if let Err(err) = generate_inner(&app, &payload, &config, &cancel) {
        if is_cancelled(&cancel) || err == CANCELLED_MSG {
            finish_cancelled(&app);
        } else {
            fail_task(&app, &err);
        }
    }
}

fn run_install_job(app: AppHandle, config: MossConfig, cancel: Arc<AtomicBool>) {
    let result = ensure_runtime_ready(&app, &config, 0.0, 98.0, &cancel);
    match result {
        Ok((interp, probe)) => {
            let summary = runtime_summary(&interp, &probe, &config);
            finish_success(&app, json!({"runtime": summary}), "MOSS 运行环境已就绪");
        }
        Err(err) if is_cancelled(&cancel) || err == CANCELLED_MSG => finish_cancelled(&app),
        Err(err) => fail_task(&app, &err),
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
    let config = load_config(&app)?;
    let cancel = start_job(&app, "runtime", "准备 MOSS 运行环境…")?;
    let worker_app = app.clone();
    std::thread::spawn(move || {
        run_install_job(worker_app, config, cancel);
    });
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
    let worker_app = app.clone();
    std::thread::spawn(move || {
        run_generation_job(worker_app, cleaned, cancel);
    });
    Ok(current_task_snapshot())
}

#[tauri::command]
pub fn moss_cancel(app: AppHandle) -> Result<Value, String> {
    let pid = {
        let mut st = lock_state();
        if !st.active {
            return Ok(snapshot_from(&st));
        }
        st.cancel.store(true, Ordering::SeqCst);
        st.message = "正在取消…".into();
        st.updated_at = now_ms();
        st.pid
    };
    if let Some(pid) = pid {
        kill_process_tree(pid);
    }
    emit_snapshot(&app, true);
    Ok(current_task_snapshot())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_normalizes_defaults_and_fields() {
        let cfg = MossConfig {
            model: "  ".into(),
            voice_label: "".into(),
            speed: 9.0,
            audio_format: "MP3".into(),
            max_chars: 5,
            torch_index: format!("{TORCH_INDEX_CU128}/"),
            ..MossConfig::default()
        }
        .normalized();
        assert_eq!(cfg.model, "OpenMOSS-Team/MOSS-TTS-Local-Transformer");
        assert_eq!(cfg.voice_label, "MOSS 本地音色");
        assert!((cfg.speed - 2.0).abs() < 1e-9);
        assert_eq!(cfg.audio_format, "mp3");
        assert_eq!(cfg.max_chars, 20);
        assert!(cfg.torch_index.is_empty(), "旧版默认 cu128 配置应迁移为自动选择");
    }

    #[test]
    fn missing_packages_respects_api_mode() {
        let probe = json!({"numpy": "2.2.6", "pypdf": "5.0.0"});
        let mut cfg = MossConfig::default();
        cfg.api_url = "http://127.0.0.1:8080/v1/audio/speech".into();
        assert!(missing_packages(&probe, &cfg).is_empty());
        cfg.api_url.clear();
        let missing = missing_packages(&probe, &cfg);
        assert!(missing.iter().any(|name| name == "torch"));
        assert!(missing.iter().any(|name| name == "torchaudio"));
        assert!(missing.iter().any(|name| name == "transformers"));
    }

    #[test]
    fn log_lines_strip_ansi_and_cr() {
        let line = "\u{1b}[32mCollecting\u{1b}[0m torch\rDownloading torch 10%\r";
        assert_eq!(normalize_log_line(line), "Downloading torch 10%");
    }

    #[test]
    fn torch_index_auto_selects_cuda_for_pascal_and_newer() {
        let cfg = MossConfig::default();
        assert!(cfg.load_in_4bit, "低显存默认启用 4bit 量化");
        assert!(cfg.torch_index.is_empty(), "PyTorch 源默认自动选择");
        let pascal = json!({"hasNvidia": true, "computeCap": 6.1});
        assert_eq!(select_torch_index(&cfg.torch_index, &pascal), TORCH_INDEX_CU126);
        // 旧版本默认保存的 cu128 视为自动选择
        assert_eq!(select_torch_index(TORCH_INDEX_CU128, &pascal), TORCH_INDEX_CU126);
        let ampere = json!({"hasNvidia": true, "computeCap": 8.6});
        assert_eq!(select_torch_index(&cfg.torch_index, &ampere), TORCH_INDEX_CU128);
        assert_eq!(select_torch_index(TORCH_INDEX_CU128, &ampere), TORCH_INDEX_CU128);
        let unknown_cap = json!({"hasNvidia": true, "computeCap": 0.0});
        assert_eq!(select_torch_index(&cfg.torch_index, &unknown_cap), TORCH_INDEX_CU126);
        let no_gpu = json!({"hasNvidia": false});
        assert_eq!(select_torch_index(&cfg.torch_index, &no_gpu), "");
        assert_eq!(
            select_torch_index("https://mirror.example/whl/cu126", &ampere),
            "https://mirror.example/whl/cu126"
        );
    }

    #[test]
    fn detects_incompatible_torch_cuda_build() {
        assert!(torch_cuda_incompatible(&json!({
            "torch": "2.9.1+cu128",
            "cudaVersion": "12.8",
            "cudaAvailable": true,
            "cudaKernelOk": false
        })));
        assert!(!torch_cuda_incompatible(&json!({
            "torch": "2.9.1+cu126",
            "cudaVersion": "12.6",
            "cudaAvailable": true,
            "cudaKernelOk": true
        })));
        assert!(torch_cuda_incompatible(&json!({
            "torch": "2.9.1",
            "cudaVersion": "",
            "cudaAvailable": false
        })));
        assert!(!torch_cuda_incompatible(&json!({
            "torch": "2.9.1+cu128",
            "cudaVersion": "12.8",
            "cudaAvailable": false
        })));
        assert!(torch_cuda_incompatible(&json!({
            "torch": "2.9.1+cu126",
            "cudaVersion": "12.6",
            "cudaError": "CUDA driver initialization failed"
        })));
        assert!(!torch_cuda_incompatible(&json!({})));
    }
}
