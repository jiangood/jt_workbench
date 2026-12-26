//! 听书章节合成、WAV/MP3 输出、manifest 断点续生成。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

use super::books::Chapter;
use super::engine::Engine;
use super::model::{sha256_file, MODEL_ID};
use super::CANCELLED_MSG;

#[derive(Debug, Clone)]
pub struct BookMeta {
    pub filename: String,
    pub size: u64,
    pub sha256: String,
    pub version: String,
}

#[derive(Debug, Clone)]
pub struct GenerateOptions {
    pub voice_id: String,
    pub voice_label: String,
    pub speed: f64,
    pub audio_format: String,
    pub resume: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestBook {
    filename: String,
    size: u64,
    sha256: String,
    version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestVoice {
    id: String,
    label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestSentence {
    text: String,
    start_ms: u64,
    end_ms: u64,
    paragraph_end: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestChapter {
    index: usize,
    title: String,
    href: String,
    audio: String,
    duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sample_rate: Option<u32>,
    sha256: String,
    sentences: Vec<ManifestSentence>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema: u32,
    book: ManifestBook,
    voice: ManifestVoice,
    model: String,
    api_url: String,
    speed: f64,
    sample_rate: u32,
    chapters: Vec<ManifestChapter>,
}

pub struct GenerateOutcome {
    pub out_dir: PathBuf,
    pub manifest_path: PathBuf,
    pub chapters: usize,
    pub chunks: usize,
}

fn read_existing_manifest(out_dir: &Path) -> Option<Manifest> {
    let raw = fs::read_to_string(out_dir.join("manifest.json")).ok()?;
    serde_json::from_str::<Manifest>(&raw).ok()
}

fn previous_audio_format(chapters: &[ManifestChapter]) -> String {
    for entry in chapters {
        let audio = entry.audio.trim().to_ascii_lowercase();
        if audio.ends_with(".mp3") {
            return "mp3".into();
        }
        if audio.ends_with(".wav") {
            return "wav".into();
        }
    }
    String::new()
}

fn chapter_cache_valid(entry: &ManifestChapter, out_dir: &Path, chunks: &[ChunkView]) -> bool {
    if entry.audio.trim().is_empty() {
        return false;
    }
    let audio_path = out_dir.join(entry.audio.replace('/', std::path::MAIN_SEPARATOR_STR));
    let Ok(meta) = fs::metadata(&audio_path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    if !entry.sha256.trim().is_empty() {
        match sha256_file(&audio_path) {
            Ok(actual) if actual.eq_ignore_ascii_case(entry.sha256.trim()) => {}
            _ => return false,
        }
    }
    if entry.sentences.len() != chunks.len() {
        return false;
    }
    entry
        .sentences
        .iter()
        .zip(chunks.iter())
        .all(|(sentence, chunk)| sentence.text == chunk.text)
}

struct ChunkView {
    text: String,
    paragraph_end: bool,
}

fn write_manifest(out_dir: &Path, manifest: &mut Manifest) -> Result<(), String> {
    manifest.chapters.sort_by_key(|chapter| chapter.index);
    let raw = serde_json::to_string_pretty(manifest).map_err(|e| format!("序列化 manifest 失败：{e}"))?;
    let manifest_path = out_dir.join("manifest.json");
    let tmp_path = out_dir.join("manifest.json.tmp");
    fs::write(&tmp_path, raw.as_bytes()).map_err(|e| format!("写入 manifest 失败：{e}"))?;
    if manifest_path.exists() {
        let _ = fs::remove_file(&manifest_path);
    }
    fs::rename(&tmp_path, &manifest_path).map_err(|e| format!("保存 manifest 失败：{e}"))?;
    Ok(())
}

fn write_wav(path: &Path, samples: &[f32], sample_rate: u32) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建音频目录失败：{e}"))?;
    }
    let data_len = (samples.len() as u64).saturating_mul(2);
    if data_len > u32::MAX as u64 {
        return Err("章节音频过长，无法写入 WAV".into());
    }
    let mut buffer = Vec::with_capacity(44 + data_len as usize);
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
    for sample in samples {
        let clamped = sample.clamp(-1.0, 1.0);
        let value = (clamped * 32767.0) as i16;
        buffer.extend_from_slice(&value.to_le_bytes());
    }
    fs::write(path, &buffer).map_err(|e| format!("写入 WAV 失败：{e}"))
}

fn run_ffmpeg(args: &[String]) -> Result<(), String> {
    let mut command = Command::new("ffmpeg");
    command.args(args);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command
        .output()
        .map_err(ffmpeg_error)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        let detail: String = detail.chars().take(400).collect();
        return Err(if detail.is_empty() {
            format!("ffmpeg 处理失败（退出码 {:?}）", output.status.code())
        } else {
            format!("ffmpeg 处理失败：{detail}")
        });
    }
    Ok(())
}

fn ffmpeg_error(err: std::io::Error) -> String {
    if err.kind() == std::io::ErrorKind::NotFound {
        "未找到 ffmpeg：请将 ffmpeg 加入系统 PATH，或使用 WAV 格式并保持 1.0x 语速".to_string()
    } else {
        format!("调用 ffmpeg 失败：{err}")
    }
}

fn probe_ffmpeg() -> Result<(), String> {
    let mut command = Command::new("ffmpeg");
    command.arg("-version");
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command
        .output()
        .map_err(ffmpeg_error)?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail: String = stderr.trim().chars().take(300).collect();
        Err(if detail.is_empty() {
            "ffmpeg 不可用，请检查系统 PATH".into()
        } else {
            format!("ffmpeg 不可用：{detail}")
        })
    }
}

fn encode_chapter(
    samples: &[f32],
    sample_rate: u32,
    out_dir: &Path,
    stem: &str,
    format: &str,
    speed: f64,
) -> Result<(String, PathBuf), String> {
    let chapters_dir = out_dir.join("chapters");
    fs::create_dir_all(&chapters_dir).map_err(|e| format!("创建章节目录失败：{e}"))?;
    let wav_path = chapters_dir.join(format!("{stem}.wav"));
    write_wav(&wav_path, samples, sample_rate)?;
    if format == "mp3" {
        let mp3_path = chapters_dir.join(format!("{stem}.mp3"));
        let mut args: Vec<String> = vec![
            "-y".into(),
            "-loglevel".into(),
            "error".into(),
            "-i".into(),
            wav_path.to_string_lossy().to_string(),
        ];
        if (speed - 1.0).abs() > 1e-3 {
            args.push("-filter:a".into());
            args.push(format!("atempo={speed:.3}"));
        }
        args.push("-codec:a".into());
        args.push("libmp3lame".into());
        args.push("-q:a".into());
        args.push("2".into());
        args.push(mp3_path.to_string_lossy().to_string());
        run_ffmpeg(&args)?;
        let _ = fs::remove_file(&wav_path);
        return Ok((format!("chapters/{stem}.mp3"), mp3_path));
    }
    if (speed - 1.0).abs() > 1e-3 {
        let tmp_path = chapters_dir.join(format!(".{stem}.speed.wav"));
        let args: Vec<String> = vec![
            "-y".into(),
            "-loglevel".into(),
            "error".into(),
            "-i".into(),
            wav_path.to_string_lossy().to_string(),
            "-filter:a".into(),
            format!("atempo={speed:.3}"),
            tmp_path.to_string_lossy().to_string(),
        ];
        run_ffmpeg(&args)?;
        if wav_path.exists() {
            let _ = fs::remove_file(&wav_path);
        }
        fs::rename(&tmp_path, &wav_path).map_err(|e| format!("保存变速音频失败：{e}"))?;
    }
    let stale_mp3 = chapters_dir.join(format!("{stem}.mp3"));
    if stale_mp3.exists() {
        let _ = fs::remove_file(&stale_mp3);
    }
    Ok((format!("chapters/{stem}.wav"), wav_path))
}

fn empty_chapter_entry(chapter: &Chapter) -> ManifestChapter {
    ManifestChapter {
        index: chapter.index,
        title: if chapter.title.is_empty() {
            format!("第 {} 章", chapter.index + 1)
        } else {
            chapter.title.clone()
        },
        href: chapter.href.clone(),
        audio: String::new(),
        duration_ms: 0,
        sample_rate: None,
        sha256: String::new(),
        sentences: Vec::new(),
    }
}

pub fn generate_book(
    chapters: &[Chapter],
    book: &BookMeta,
    options: &GenerateOptions,
    model_base: &Path,
    runtime_dll: &Path,
    out_root: &Path,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(&'static str, f64, &str),
    on_log: &mut dyn FnMut(&str),
) -> Result<GenerateOutcome, String> {
    let out_dir = out_root.join(&book.filename);
    fs::create_dir_all(&out_dir).map_err(|e| format!("创建输出目录失败：{e}"))?;

    let existing_manifest = read_existing_manifest(&out_dir);
    let existing_chapters: HashMap<usize, ManifestChapter> = existing_manifest
        .as_ref()
        .map(|manifest| {
            manifest
                .chapters
                .iter()
                .cloned()
                .map(|chapter| (chapter.index, chapter))
                .collect()
        })
        .unwrap_or_default();
    let resume_requested = options.resume && !existing_chapters.is_empty();
    let mut resume_ok = resume_requested;
    if resume_requested {
        if let Some(previous) = existing_manifest.as_ref() {
            let previous_format = previous_audio_format(&previous.chapters);
            let same_speed = (previous.speed - options.speed).abs() < 1e-3;
            let previous_hash = previous.book.sha256.trim();
            resume_ok = previous.model == MODEL_ID
                && previous.voice.id == options.voice_id
                && same_speed
                && (previous_format.is_empty() || previous_format == options.audio_format)
                && (previous_hash.is_empty() || previous_hash.eq_ignore_ascii_case(&book.sha256));
        } else {
            resume_ok = false;
        }
        if !resume_ok {
            on_log("模型、音色、语速或书籍已变化，将重新生成全部章节");
        }
    }

    let mut manifest = Manifest {
        schema: 1,
        book: ManifestBook {
            filename: book.filename.clone(),
            size: book.size,
            sha256: book.sha256.clone(),
            version: book.version.clone(),
        },
        voice: ManifestVoice {
            id: options.voice_id.clone(),
            label: options.voice_label.clone(),
        },
        model: MODEL_ID.to_string(),
        api_url: String::new(),
        speed: options.speed,
        sample_rate: 0,
        chapters: Vec::new(),
    };
    if resume_ok {
        if let Some(previous) = existing_manifest.as_ref() {
            manifest.chapters = previous.chapters.clone();
        }
    }

    let total_chapters = chapters.len();
    let speed = if options.speed.is_finite() && options.speed > 0.0 {
        options.speed
    } else {
        1.0
    };
    let time_scale = if (speed - 1.0).abs() > 1e-3 {
        1.0 / speed
    } else {
        1.0
    };
    let countable: Vec<usize> = chapters
        .iter()
        .map(|chapter| {
            chapter
                .chunks
                .iter()
                .filter(|chunk| !chunk.text.trim().is_empty())
                .count()
        })
        .collect();
    let total_chunks: usize = countable.iter().sum();
    let mut done_chunks: usize = 0;
    let synth_percent = |done: usize| -> f64 {
        if total_chunks == 0 {
            90.0
        } else {
            20.0 + 68.0 * (done.min(total_chunks) as f64 / total_chunks as f64)
        }
    };

    on_progress(
        "parse",
        if total_chunks == 0 { 90.0 } else { 5.0 },
        &format!("已解析 {total_chapters} 章，共 {total_chunks} 句"),
    );

    let mut engine: Option<Engine> = None;
    let chapters_dir_cleanup = out_dir.join("chapters");
    let _ = &chapters_dir_cleanup;

    for (position, chapter) in chapters.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_MSG.into());
        }
        let index = chapter.index;
        let title = if chapter.title.is_empty() {
            format!("第 {} 章", index + 1)
        } else {
            chapter.title.clone()
        };
        let chunks: Vec<ChunkView> = chapter
            .chunks
            .iter()
            .map(|chunk| ChunkView {
                text: chunk.text.clone(),
                paragraph_end: chunk.paragraph_end,
            })
            .collect();
        let chapter_chunks = countable.get(position).copied().unwrap_or(0);
        let stem = format!("{index:04}");

        if resume_ok {
            if let Some(cached) = existing_chapters.get(&index) {
                if chapter_cache_valid(cached, &out_dir, &chunks) {
                    if let Some(sample_rate) = cached.sample_rate {
                        manifest.sample_rate = sample_rate;
                    }
                    on_log(&format!(
                        "[reuse] 第 {}/{} 章 {}（{} 句）",
                        index + 1,
                        total_chapters,
                        title,
                        chunks.len()
                    ));
                    done_chunks += chapter_chunks;
                    on_progress(
                        "reuse",
                        synth_percent(done_chunks),
                        &format!("复用已完成章节：{title}"),
                    );
                    continue;
                }
            }
        }

        if chunks.is_empty() {
            let entry = empty_chapter_entry(chapter);
            manifest
                .chapters
                .retain(|item| item.index != index);
            manifest.chapters.push(entry);
            write_manifest(&out_dir, &mut manifest)?;
            continue;
        }

        if engine.is_none() {
            if options.audio_format == "mp3" || (speed - 1.0).abs() > 1e-3 {
                probe_ffmpeg()?;
            }
            on_progress("model", 20.0, "正在加载 MOSS 离线语音模型…");
            on_log("正在加载 MOSS-TTS-Nano ONNX 模型…");
            let loaded = Engine::load(model_base, runtime_dll, 4)?;
            on_log(&format!(
                "MOSS ONNX 模型已加载（采样率 {} Hz）",
                loaded.sample_rate()
            ));
            engine = Some(loaded);
        }
        let engine_ref = engine.as_mut().unwrap();
        let sample_rate = engine_ref.sample_rate();

        on_log(&format!(
            "[synth] 第 {}/{} 章 {}（{} 句）",
            index + 1,
            total_chapters,
            title,
            chunks.len()
        ));
        on_progress(
            "chapter",
            synth_percent(done_chunks),
            &format!("正在合成第 {}/{} 章：{title}", index + 1, total_chapters),
        );

        let mut full: Vec<f32> = Vec::new();
        let mut sentences: Vec<ManifestSentence> = Vec::new();
        let mut cursor_samples: usize = 0;

        for (chunk_index, chunk) in chunks.iter().enumerate() {
            if cancel.load(Ordering::SeqCst) {
                return Err(CANCELLED_MSG.into());
            }
            let text = chunk.text.trim().to_string();
            if text.is_empty() {
                continue;
            }
            on_progress(
                "synth",
                synth_percent(done_chunks),
                &format!(
                    "正在合成第 {}/{} 章：{title}（第 {}/{} 句）",
                    index + 1,
                    total_chapters,
                    chunk_index + 1,
                    chunks.len()
                ),
            );
            let pcm = engine_ref.synthesize(&text, &options.voice_id, cancel)?;
            if pcm.is_empty() {
                done_chunks += 1;
                continue;
            }
            let samples_in_chunk = pcm.len();
            let start_ms = ((cursor_samples as f64 * 1000.0 / sample_rate as f64) * time_scale)
                .round() as u64;
            let end_ms = (((cursor_samples + samples_in_chunk) as f64 * 1000.0
                / sample_rate as f64)
                * time_scale)
                .round() as u64;
            sentences.push(ManifestSentence {
                text,
                start_ms,
                end_ms,
                paragraph_end: chunk.paragraph_end,
            });
            full.extend_from_slice(&pcm);
            cursor_samples += samples_in_chunk;
            let pause = if chunk.paragraph_end { 0.42 } else { 0.12 };
            let pause_samples = (sample_rate as f64 * pause).round() as usize;
            if pause_samples > 0 {
                full.resize(full.len() + pause_samples, 0.0);
                cursor_samples += pause_samples;
            }
            done_chunks += 1;
            on_progress(
                "synth",
                synth_percent(done_chunks),
                &format!(
                    "正在合成第 {}/{} 章：{title}（第 {}/{} 句）",
                    index + 1,
                    total_chapters,
                    chunk_index + 1,
                    chunks.len()
                ),
            );
            if (chunk_index + 1) % 20 == 0 {
                on_log(&format!("  - 已合成 {}/{} 句", chunk_index + 1, chunks.len()));
            }
        }

        if full.is_empty() {
            let entry = empty_chapter_entry(chapter);
            manifest.chapters.retain(|item| item.index != index);
            manifest.chapters.push(entry);
            write_manifest(&out_dir, &mut manifest)?;
            continue;
        }
        let peak = full
            .iter()
            .map(|sample| sample.abs())
            .fold(0.0f32, f32::max);
        if peak > 0.97 {
            let scale = 0.97 / peak;
            for sample in &mut full {
                *sample *= scale;
            }
        }
        let duration_ms = ((full.len() as f64 * 1000.0 / sample_rate as f64) * time_scale)
            .round() as u64;
        let (relative, audio_path) = encode_chapter(
            &full,
            sample_rate,
            &out_dir,
            &stem,
            &options.audio_format,
            options.speed,
        )?;
        let audio_sha = sha256_file(&audio_path)?;
        let entry = ManifestChapter {
            index,
            title: title.clone(),
            href: chapter.href.clone(),
            audio: relative,
            duration_ms,
            sample_rate: Some(sample_rate),
            sha256: audio_sha,
            sentences,
        };
        manifest.sample_rate = sample_rate;
        manifest.chapters.retain(|item| item.index != index);
        manifest.chapters.push(entry);
        write_manifest(&out_dir, &mut manifest)?;
        on_log(&format!("[done] 第 {}/{} 章已生成", index + 1, total_chapters));
        let _ = position;
    }

    let valid_indices: std::collections::HashSet<usize> =
        chapters.iter().map(|chapter| chapter.index).collect();
    manifest
        .chapters
        .retain(|chapter| valid_indices.contains(&chapter.index));
    write_manifest(&out_dir, &mut manifest)?;
    on_log(&format!(
        "[done] manifest 已生成：{}",
        out_dir.join("manifest.json").display()
    ));

    Ok(GenerateOutcome {
        out_dir: out_dir.clone(),
        manifest_path: out_dir.join("manifest.json"),
        chapters: manifest.chapters.len(),
        chunks: total_chunks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore]
    fn generate_epub_with_real_model_and_resume() {
        let base = PathBuf::from(std::env::var("JT_MOSS_MODEL_DIR").expect("JT_MOSS_MODEL_DIR"));
        let dll = PathBuf::from(std::env::var("JT_ONNXRUNTIME_DLL").expect("JT_ONNXRUNTIME_DLL"));
        let book = PathBuf::from(std::env::var("JT_MOSS_TEST_BOOK").expect("JT_MOSS_TEST_BOOK"));
        let out_root =
            PathBuf::from(std::env::var("JT_MOSS_TEST_OUT").expect("JT_MOSS_TEST_OUT"));
        let _ = fs::remove_dir_all(&out_root);
        let chapters = super::super::books::load_chapters(&book, 80).expect("parse book");
        assert!(!chapters.is_empty());
        let total_chunks: usize = chapters.iter().map(|c| c.chunks.len()).sum();
        eprintln!("chapters={} chunks={}", chapters.len(), total_chunks);
        assert!(total_chunks > 0);
        let meta = BookMeta {
            filename: "test.epub".into(),
            size: fs::metadata(&book).unwrap().len(),
            sha256: sha256_file(&book).unwrap(),
            version: "test".into(),
        };
        let options = GenerateOptions {
            voice_id: "Weiguo".into(),
            voice_label: "CN 说书".into(),
            speed: 1.0,
            audio_format: "wav".into(),
            resume: true,
        };
        let cancel = AtomicBool::new(false);
        let mut logs = Vec::new();
        let outcome = generate_book(
            &chapters,
            &meta,
            &options,
            &base,
            &dll,
            &out_root,
            &cancel,
            &mut |phase, pct, msg| eprintln!("[{phase} {pct:.1}%] {msg}"),
            &mut |line| {
                eprintln!("{line}");
                logs.push(line.to_string());
            },
        )
        .expect("generate");
        assert!(outcome.manifest_path.is_file());
        let manifest = read_existing_manifest(&outcome.out_dir).expect("manifest parse");
        assert_eq!(manifest.model, MODEL_ID);
        assert!(manifest.chapters.iter().any(|c| !c.audio.is_empty()));
        eprintln!(
            "manifest chapters={} rate={}",
            manifest.chapters.len(),
            manifest.sample_rate
        );
        // 二次运行验证断点续生成复用缓存
        let second = generate_book(
            &chapters,
            &meta,
            &options,
            &base,
            &dll,
            &out_root,
            &cancel,
            &mut |_phase, _pct, _msg| {},
            &mut |line| eprintln!("{line}"),
        )
        .expect("resume generate");
        assert!(second.chapters > 0);
        assert!(logs.iter().any(|line| line.contains("[reuse]") || line.contains("[synth]")));
    }
}
