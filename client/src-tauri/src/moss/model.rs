//! MOSS-TTS-Nano INT8 ONNX 模型文件清单、校验与下载。

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::store;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::CANCELLED_MSG;

pub const MODEL_ID: &str = "MOSS-TTS-Nano-100M-ONNX";
pub const TTS_DIR: &str = "MOSS-TTS-Nano-100M-ONNX";

pub struct ModelFile {
    pub rel: &'static str,
    pub size: u64,
    pub sha256: &'static str,
    pub asset: &'static str,
}

pub const MODEL_FILES: [ModelFile; 11] = [
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/browser_poc_manifest.json",
        size: 503_354,
        sha256: "097d80e993dc29f0bae427590b4f77084a161cb578b50d82c29f455d5faa9eee",
        asset: "moss-int8-browser_poc_manifest.json",
    },
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/tokenizer.json",
        size: 301_672,
        sha256: "8c77b34272e2ddbce47aa3d20b1a78476b05794df14cdc4ec5310201e6566c8c",
        asset: "moss-int8-tokenizer.json",
    },
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/tts_browser_onnx_meta.json",
        size: 4_487,
        sha256: "3edf25232dcd0af3d061c837e9a968a39e2f8592e06777d740503c4f2244f95c",
        asset: "moss-int8-tts_browser_onnx_meta.json",
    },
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/moss_tts_prefill.onnx",
        size: 497_195,
        sha256: "1e7df9c9aa058b2dcc189ee781c30f585a6707e9568918217eec050955265fb5",
        asset: "moss-int8-moss_tts_prefill.onnx",
    },
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/moss_tts_decode_step.onnx",
        size: 509_053,
        sha256: "145fd1616ce1f153d4048bdd30d08581c06d7afa7e093c537495c90cdfc503ee",
        asset: "moss-int8-moss_tts_decode_step.onnx",
    },
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/moss_tts_local_fixed_sampled_frame.onnx",
        size: 794_990,
        sha256: "397d3aac59ed5b20c6ddefae07dc3ab1c4d9144eab40f96a556d89da4521cd8e",
        asset: "moss-int8-moss_tts_local_fixed_sampled_frame.onnx",
    },
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/moss_tts_global_shared.data",
        size: 110_849_280,
        sha256: "fb3a6ce82a1130798a725309c71e0097487d35d78a9609bf443387f657f2a764",
        asset: "moss-int8-moss_tts_global_shared.data",
    },
    ModelFile {
        rel: "MOSS-TTS-Nano-100M-ONNX/moss_tts_local_shared.data",
        size: 56_844_544,
        sha256: "61cbb84d593b74855bf1878928739ad778d2cbb3ac2d1a3dfe5572758642085c",
        asset: "moss-int8-moss_tts_local_shared.data",
    },
    ModelFile {
        rel: "MOSS-Audio-Tokenizer-Nano-ONNX/codec_browser_onnx_meta.json",
        size: 17_036,
        sha256: "3e291c883bb7d11ff2fe8e964e3e495519760358859f35c951254c7741592731",
        asset: "moss-int8-codec_browser_onnx_meta.json",
    },
    ModelFile {
        rel: "MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_full.onnx",
        size: 1_067_114,
        sha256: "662dfd990f25cf3c0ef01bf744cb3b0d84e8e833e7f0b85220790ed81a018d00",
        asset: "moss-int8-moss_audio_tokenizer_decode_full.onnx",
    },
    ModelFile {
        rel: "MOSS-Audio-Tokenizer-Nano-ONNX/moss_audio_tokenizer_decode_shared.data",
        size: 12_633_088,
        sha256: "4484f56c57ab9aee2f526efef94dd0fca9b528b3785d8b8f1d2656ac894ddbc1",
        asset: "moss-int8-moss_audio_tokenizer_decode_shared.data",
    },
];

pub const URL_BASES: [&str; 5] = [
    "https://github.com/jiangood/jt_workbench/releases/download/moss-model-v1/",
    "https://gh-proxy.com/https://github.com/jiangood/jt_workbench/releases/download/moss-model-v1/",
    "https://ghfast.top/https://github.com/jiangood/jt_workbench/releases/download/moss-model-v1/",
    "https://ghproxy.net/https://github.com/jiangood/jt_workbench/releases/download/moss-model-v1/",
    "https://github.moeyy.xyz/https://github.com/jiangood/jt_workbench/releases/download/moss-model-v1/",
];

pub fn total_bytes() -> u64 {
    MODEL_FILES.iter().map(|file| file.size).sum()
}

/// 模型目录：优先使用 JT_MOSS_MODEL_DIR（用于本地调试），否则为应用数据目录下的 moss/models。
pub fn models_base(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(raw) = std::env::var("JT_MOSS_MODEL_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(store::app_data_dir(app)?.join("moss").join("models"))
}

/// 查找 ONNX Runtime 动态库：环境变量、应用数据目录、Tauri 资源目录、可执行文件目录。
pub fn resolve_runtime_dll(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(raw) = std::env::var("JT_ONNXRUNTIME_DLL") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(data) = store::app_data_dir(app) {
        candidates.push(data.join("moss").join("onnxruntime.dll"));
        candidates.push(data.join("onnxruntime.dll"));
    }
    if let Ok(resource) = app.path().resource_dir() {
        candidates.push(resource.join("onnxruntime.dll"));
        candidates.push(resource.join("resources").join("onnxruntime.dll"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("onnxruntime.dll"));
            candidates.push(dir.join("resources").join("onnxruntime.dll"));
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

pub fn file_path(base: &Path, file: &ModelFile) -> PathBuf {
    base.join(file.rel.replace('/', std::path::MAIN_SEPARATOR_STR))
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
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

/// 返回缺失/大小不符（或哈希不符）的模型文件相对路径列表。
pub fn invalid_files(base: &Path, verify_hash: bool) -> Vec<&'static str> {
    MODEL_FILES
        .iter()
        .filter(|file| !file_valid(&file_path(base, file), file, verify_hash))
        .map(|file| file.rel)
        .collect()
}

pub fn summary(base: &Path, verify_hash: bool) -> Value {
    let invalid: Vec<&'static str> = invalid_files(base, verify_hash);
    let installed = invalid.is_empty();
    let total_files = MODEL_FILES.len();
    let present_files = total_files.saturating_sub(invalid.len());
    let total_bytes = total_bytes();
    let present_bytes: u64 = MODEL_FILES
        .iter()
        .filter(|file| !invalid.contains(&file.rel))
        .map(|file| file.size)
        .sum();
    let remaining_bytes = total_bytes.saturating_sub(present_bytes);
    let message = if installed {
        format!(
            "离线语音模型已就绪（{total_files} 个文件，约 {:.0} MB）",
            total_bytes as f64 / 1_048_576.0
        )
    } else if present_files == 0 {
        format!(
            "尚未下载离线语音模型（共 {total_files} 个文件，约 {:.0} MB）",
            total_bytes as f64 / 1_048_576.0
        )
    } else {
        format!(
            "离线语音模型待补齐（{present_files}/{total_files} 个文件，还需下载约 {:.0} MB）",
            remaining_bytes as f64 / 1_048_576.0
        )
    };
    json!({
        "dir": base.to_string_lossy(),
        "installed": installed,
        "ready": installed,
        "totalBytes": total_bytes,
        "presentBytes": present_bytes,
        "remainingBytes": remaining_bytes,
        "totalFiles": total_files,
        "presentFiles": present_files,
        "missing": invalid,
        "message": message,
    })
}

fn emit_progress<F: FnMut(u64, u64, usize, usize, &str)>(
    progress: &mut F,
    done: u64,
    total: u64,
    index: usize,
    count: usize,
    rel: &str,
) {
    progress(done, total, index, count, rel);
}

pub fn ensure_models<F>(
    base: &Path,
    cancel: &AtomicBool,
    mut progress: F,
) -> Result<(), String>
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
        let client = crate::http::client_builder("jt-workbench-moss-model")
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
                    return Err(CANCELLED_MSG.into());
                }
                let url = format!("{base_url}{}", file.asset);
                emit_progress(
                    &mut progress,
                    completed,
                    total,
                    index + 1,
                    count,
                    file.rel,
                );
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
                            return Err(CANCELLED_MSG.into());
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
                        emit_progress(
                            &mut progress,
                            completed + received,
                            total,
                            index + 1,
                            count,
                            file.rel,
                        );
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
                    return Err(CANCELLED_MSG.into());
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
                    file.rel, last_error
                ));
            }
            completed += file.size;
            emit_progress(
                &mut progress,
                completed,
                total,
                index + 1,
                count,
                file.rel,
            );
        }
        Ok(())
    })
}
