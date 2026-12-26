//! MOSS-TTS-Nano ONNX Runtime 推理引擎（Windows 专用，纯 Rust 移植自 Android MossTtsEngine）。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use ort::environment::Environment;
use ort::session::builder::GraphOptimizationLevel;
use ort::session::{Session, SessionInputValue};
use ort::value::{DynValue, Tensor};
use serde::Deserialize;

use super::model::{TTS_DIR};
use super::tokenizer::{
    prepare_text, split_text_by_token_budget, MossTokenizer,
};
use super::CANCELLED_MSG;

const MAX_TOKENS_PER_CHUNK: usize = 75;
const INTER_CHUNK_PAUSE_SECONDS: f64 = 0.24;
const SEED: i64 = 1234;

#[derive(Deserialize)]
struct ModelManifest {
    model_files: ModelFiles,
    tts_config: TtsConfig,
    prompt_templates: PromptTemplates,
    #[serde(default)]
    generation_defaults: GenerationDefaults,
    #[serde(default)]
    builtin_voices: Vec<BuiltinVoice>,
}

#[derive(Deserialize)]
struct ModelFiles {
    tts_meta: String,
    codec_meta: String,
}

#[derive(Deserialize)]
struct TtsConfig {
    n_vq: usize,
    audio_pad_token_id: i32,
    audio_start_token_id: i32,
    audio_end_token_id: i32,
    #[serde(default = "default_user_slot")]
    audio_user_slot_token_id: i32,
    audio_assistant_slot_token_id: i32,
    audio_codebook_sizes: Vec<usize>,
}

fn default_user_slot() -> i32 {
    8
}

#[derive(Deserialize)]
struct PromptTemplates {
    user_prompt_prefix_token_ids: Vec<i32>,
    user_prompt_after_reference_token_ids: Vec<i32>,
    assistant_prompt_prefix_token_ids: Vec<i32>,
}

#[derive(Deserialize)]
struct GenerationDefaults {
    #[serde(default = "default_max_frames")]
    max_new_frames: usize,
}

impl Default for GenerationDefaults {
    fn default() -> Self {
        Self {
            max_new_frames: default_max_frames(),
        }
    }
}

fn default_max_frames() -> usize {
    375
}

#[derive(Deserialize)]
struct BuiltinVoice {
    #[serde(default)]
    voice: String,
    #[serde(default)]
    prompt_audio_codes: Vec<Vec<i32>>,
}

#[derive(Deserialize)]
struct TtsMeta {
    files: TtsFiles,
    onnx: TtsOnnxNames,
    model_config: TtsModelConfig,
}

#[derive(Deserialize)]
struct TtsFiles {
    prefill: String,
    decode_step: String,
    local_fixed_sampled_frame: String,
}

#[derive(Deserialize)]
struct TtsOnnxNames {
    decode_input_names: Vec<String>,
    decode_output_names: Vec<String>,
}

#[derive(Deserialize)]
struct TtsModelConfig {
    #[serde(default = "default_hidden_size")]
    hidden_size: usize,
}

fn default_hidden_size() -> usize {
    768
}

#[derive(Deserialize)]
struct CodecMeta {
    files: CodecFiles,
    codec_config: CodecConfig,
}

#[derive(Deserialize)]
struct CodecFiles {
    decode_full: String,
}

#[derive(Deserialize)]
struct CodecConfig {
    sample_rate: u32,
}

fn ort_err(context: &str, err: impl std::fmt::Display) -> String {
    format!("{context}：{err}")
}

fn get_env(dll: &Path) -> Result<Environment, String> {
    static ENV: OnceLock<Mutex<Option<Environment>>> = OnceLock::new();
    let cell = ENV.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(env) = guard.as_ref() {
        return Ok(env.clone());
    }
    if !dll.is_file() {
        return Err(format!("缺少 ONNX Runtime 运行库：{}", dll.display()));
    }
    let env = ort::init_from(dll)
        .map_err(|e| ort_err("加载 ONNX Runtime 失败", e))?
        .with_name("jt-workbench-moss")
        .build()
        .map_err(|e| ort_err("初始化 ONNX Runtime 环境失败", e))?;
    *guard = Some(env.clone());
    Ok(env)
}

fn create_session(env: &Environment, path: &Path, threads: usize) -> Result<Session, String> {
    if !path.is_file() {
        return Err(format!("缺少 ONNX 模型文件：{}", path.display()));
    }
    let mut builder = Session::builder(env).map_err(|e| ort_err("创建 ONNX 会话失败", e))?;
    builder = builder
        .with_optimization_level(GraphOptimizationLevel::All)
        .map_err(|e| ort_err("设置 ONNX 优化级别失败", e))?;
    builder = builder
        .with_intra_threads(threads.max(1))
        .map_err(|e| ort_err("设置 ONNX 线程数失败", e))?;
    builder = builder
        .with_inter_threads(1)
        .map_err(|e| ort_err("设置 ONNX 线程数失败", e))?;
    builder
        .commit_from_file(path)
        .map_err(|e| ort_err(&format!("加载 ONNX 模型失败（{}）", path.display()), e))
}

fn resolve_meta(base_dir: &Path, relative: &str) -> PathBuf {
    let direct = base_dir.join(relative);
    if direct.is_file() {
        return direct;
    }
    let alias = relative
        .replace("MOSS-TTS-Nano-ONNX-CPU", "MOSS-TTS-Nano-100M-ONNX")
        .replace(
            "MOSS-Audio-Tokenizer-Nano-ONNX-CPU",
            "MOSS-Audio-Tokenizer-Nano-ONNX",
        );
    base_dir.join(alias)
}

fn extract_int_vec(value: &DynValue) -> Result<Vec<i32>, String> {
    if let Ok((_shape, data)) = value.try_extract_tensor::<i64>() {
        return Ok(data.iter().map(|item| *item as i32).collect());
    }
    if let Ok((_shape, data)) = value.try_extract_tensor::<i32>() {
        return Ok(data.to_vec());
    }
    if let Ok((_shape, data)) = value.try_extract_tensor::<i16>() {
        return Ok(data.iter().map(|item| *item as i32).collect());
    }
    if let Ok((_shape, data)) = value.try_extract_tensor::<u8>() {
        return Ok(data.iter().map(|item| *item as i32).collect());
    }
    Err("无法解析 ONNX 整型张量".into())
}

fn extract_int_scalar(value: &DynValue) -> Result<i32, String> {
    extract_int_vec(value)?
        .first()
        .copied()
        .ok_or_else(|| "ONNX 标量整型张量为空".to_string())
}

fn extract_last_hidden(value: &DynValue, hidden_size: usize) -> Result<Vec<f32>, String> {
    let (shape, data) = value
        .try_extract_tensor::<f32>()
        .map_err(|e| ort_err("读取 global_hidden 失败", e))?;
    let dims: Vec<usize> = shape.iter().map(|dim| (*dim).max(0) as usize).collect();
    let width = *dims.last().unwrap_or(&0);
    if width != hidden_size {
        return Err(format!(
            "global_hidden 维度异常：{:?}，期望最后一维为 {hidden_size}",
            dims
        ));
    }
    if data.len() < hidden_size {
        return Err("global_hidden 数据为空".into());
    }
    let start = data.len() - hidden_size;
    Ok(data[start..].to_vec())
}

fn tensor_i32(shape: Vec<i64>, data: Vec<i32>) -> Result<DynValue, String> {
    Tensor::from_array((shape, data))
        .map(|value| value.into_dyn())
        .map_err(|e| ort_err("创建 int32 张量失败", e))
}

fn tensor_f32(shape: Vec<i64>, data: Vec<f32>) -> Result<DynValue, String> {
    Tensor::from_array((shape, data))
        .map(|value| value.into_dyn())
        .map_err(|e| ort_err("创建 float32 张量失败", e))
}

struct JavaRandom {
    seed: u64,
}

impl JavaRandom {
    fn new(seed: i64) -> Self {
        Self {
            seed: ((seed as u64) ^ 0x5DEECE66D) & ((1u64 << 48) - 1),
        }
    }

    fn next_bits(&mut self, bits: u32) -> u32 {
        self.seed = self
            .seed
            .wrapping_mul(0x5DEECE66D)
            .wrapping_add(0xB)
            & ((1u64 << 48) - 1);
        (self.seed >> (48 - bits)) as u32
    }

    fn next_double(&mut self) -> f64 {
        let high = self.next_bits(26) as f64;
        let low = self.next_bits(27) as f64;
        (high * 134_217_728.0 + low) / 9_007_199_254_740_992.0
    }
}

fn clamp_random(value: f64) -> f32 {
    value.clamp(1e-6, 1.0 - 1e-6) as f32
}

pub struct Engine {
    tokenizer: MossTokenizer,
    manifest: ModelManifest,
    tts_meta: TtsMeta,
    sample_rate: u32,
    prefill: Session,
    decode_step: Session,
    local_fixed_frame: Session,
    codec_decode: Session,
}

impl Engine {
    pub fn load(base: &Path, dll: &Path, cpu_threads: usize) -> Result<Self, String> {
        let tokenizer = MossTokenizer::load(&base.join(TTS_DIR).join("tokenizer.json"))?;
        let manifest_path = base.join(TTS_DIR).join("browser_poc_manifest.json");
        if !manifest_path.is_file() {
            return Err(format!("缺少模型清单：{}", manifest_path.display()));
        }
        let manifest_raw =
            fs::read_to_string(&manifest_path).map_err(|e| format!("读取模型清单失败：{e}"))?;
        let manifest: ModelManifest = serde_json::from_str(&manifest_raw)
            .map_err(|e| format!("解析模型清单失败：{e}"))?;
        let manifest_dir = manifest_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| base.to_path_buf());
        let tts_meta_path = resolve_meta(&manifest_dir, &manifest.model_files.tts_meta);
        let codec_meta_path = resolve_meta(&manifest_dir, &manifest.model_files.codec_meta);
        let tts_meta_raw = fs::read_to_string(&tts_meta_path)
            .map_err(|e| format!("读取 TTS 元数据失败（{}）：{e}", tts_meta_path.display()))?;
        let tts_meta: TtsMeta = serde_json::from_str(&tts_meta_raw)
            .map_err(|e| format!("解析 TTS 元数据失败：{e}"))?;
        let codec_meta_raw = fs::read_to_string(&codec_meta_path)
            .map_err(|e| format!("读取音频解码器元数据失败（{}）：{e}", codec_meta_path.display()))?;
        let codec_meta: CodecMeta = serde_json::from_str(&codec_meta_raw)
            .map_err(|e| format!("解析音频解码器元数据失败：{e}"))?;
        let tts_dir = tts_meta_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| manifest_dir.clone());
        let codec_dir = codec_meta_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| manifest_dir.clone());

        let env = get_env(dll)?;
        let threads = if cpu_threads == 0 {
            4
        } else {
            cpu_threads
        };
        let prefill = create_session(
            &env,
            &tts_dir.join(&tts_meta.files.prefill),
            threads,
        )?;
        let decode_step = create_session(
            &env,
            &tts_dir.join(&tts_meta.files.decode_step),
            threads,
        )?;
        let local_fixed_frame = create_session(
            &env,
            &tts_dir.join(&tts_meta.files.local_fixed_sampled_frame),
            threads,
        )?;
        let codec_decode = create_session(
            &env,
            &codec_dir.join(&codec_meta.files.decode_full),
            threads,
        )?;

        Ok(Self {
            tokenizer,
            manifest,
            tts_meta,
            sample_rate: codec_meta.codec_config.sample_rate,
            prefill,
            decode_step,
            local_fixed_frame,
            codec_decode,
        })
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    fn select_voice(&self, voice_name: &str) -> Result<Vec<Vec<i32>>, String> {
        let selected = self
            .manifest
            .builtin_voices
            .iter()
            .find(|voice| {
                voice.voice.eq_ignore_ascii_case(voice_name) && !voice.prompt_audio_codes.is_empty()
            })
            .or_else(|| {
                self.manifest
                    .builtin_voices
                    .iter()
                    .find(|voice| !voice.prompt_audio_codes.is_empty())
            })
            .ok_or_else(|| "模型清单中没有可用的内置音色".to_string())?;
        Ok(selected.prompt_audio_codes.clone())
    }

    pub fn synthesize(
        &mut self,
        text: &str,
        voice_name: &str,
        cancel: &AtomicBool,
    ) -> Result<Vec<f32>, String> {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_MSG.into());
        }
        let prepared = prepare_text(text);
        if prepared.trim().is_empty() {
            return Ok(Vec::new());
        }
        let prompt_codes = self.select_voice(voice_name)?;
        let token_chunks =
            split_text_by_token_budget(&self.tokenizer, &prepared, MAX_TOKENS_PER_CHUNK);
        let mut merged: Vec<f32> = Vec::new();
        let pause_samples = (self.sample_rate as f64 * INTER_CHUNK_PAUSE_SECONDS) as usize;
        let total_chunks = token_chunks.len();
        for (index, token_ids) in token_chunks.iter().enumerate() {
            if cancel.load(Ordering::SeqCst) {
                return Err(CANCELLED_MSG.into());
            }
            if token_ids.is_empty() {
                continue;
            }
            let pcm = self.synthesize_tokens(token_ids, &prompt_codes, cancel)?;
            if pcm.is_empty() {
                continue;
            }
            merged.extend_from_slice(&pcm);
            if index + 1 < total_chunks && pause_samples > 0 {
                merged.resize(merged.len() + pause_samples, 0.0);
            }
        }
        Ok(merged)
    }

    fn build_input_rows(&self, text_token_ids: &[i32], prompt_codes: &[Vec<i32>]) -> Vec<i32> {
        let cfg = &self.manifest.tts_config;
        let row_width = cfg.n_vq + 1;
        let mut prefix = self.manifest.prompt_templates.user_prompt_prefix_token_ids.clone();
        prefix.push(cfg.audio_start_token_id);
        let mut suffix = Vec::new();
        suffix.push(cfg.audio_end_token_id);
        suffix.extend_from_slice(
            &self
                .manifest
                .prompt_templates
                .user_prompt_after_reference_token_ids,
        );
        suffix.extend_from_slice(text_token_ids);
        suffix.extend_from_slice(
            &self
                .manifest
                .prompt_templates
                .assistant_prompt_prefix_token_ids,
        );
        suffix.push(cfg.audio_start_token_id);

        let mut rows: Vec<i32> = Vec::new();
        fn push_text_rows(rows: &mut Vec<i32>, tokens: &[i32], row_width: usize, pad: i32) {
            for token in tokens {
                rows.push(*token);
                for _ in 1..row_width {
                    rows.push(pad);
                }
            }
        }
        push_text_rows(
            &mut rows,
            &prefix,
            row_width,
            self.manifest.tts_config.audio_pad_token_id,
        );
        for code_row in prompt_codes {
            rows.push(cfg.audio_user_slot_token_id);
            for index in 0..cfg.n_vq {
                if index < code_row.len() {
                    rows.push(code_row[index]);
                } else {
                    rows.push(cfg.audio_pad_token_id);
                }
            }
        }
        push_text_rows(
            &mut rows,
            &suffix,
            row_width,
            self.manifest.tts_config.audio_pad_token_id,
        );
        rows
    }

    fn synthesize_tokens(
        &mut self,
        text_token_ids: &[i32],
        prompt_codes: &[Vec<i32>],
        cancel: &AtomicBool,
    ) -> Result<Vec<f32>, String> {
        if cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED_MSG.into());
        }
        let rows = self.build_input_rows(text_token_ids, prompt_codes);
        let n_vq = self.manifest.tts_config.n_vq;
        let row_width = n_vq + 1;
        let seq_len = rows.len() / row_width;
        let hidden_size = self.tts_meta.model_config.hidden_size;
        let codebook_size = *self
            .manifest
            .tts_config
            .audio_codebook_sizes
            .first()
            .unwrap_or(&1024);
        let audio_assistant_slot = self.manifest.tts_config.audio_assistant_slot_token_id;
        let max_frames = self.manifest.generation_defaults.max_new_frames.min(375);
        let present_output_names: Vec<String> = self
            .tts_meta
            .onnx
            .decode_output_names
            .iter()
            .skip(1)
            .cloned()
            .collect();
        let decode_feed_names: Vec<String> = self
            .tts_meta
            .onnx
            .decode_input_names
            .iter()
            .skip(2)
            .cloned()
            .collect();
        if present_output_names.len() != decode_feed_names.len() {
            return Err("模型元数据 KV cache 名称数量不一致".into());
        }

        // prefill
        let attention_mask = vec![1i32; seq_len];
        let prefill_inputs: Vec<(String, DynValue)> = vec![
            (
                "input_ids".into(),
                tensor_i32(vec![1, seq_len as i64, row_width as i64], rows)?,
            ),
            (
                "attention_mask".into(),
                tensor_i32(vec![1, seq_len as i64], attention_mask)?,
            ),
        ];
        let mut global_hidden: Vec<f32>;
        let mut kv: Vec<DynValue>;
        {
            let mut outputs = self
                .prefill
                .run(prefill_inputs)
                .map_err(|e| ort_err("ONNX prefill 推理失败", e))?;
            global_hidden = extract_last_hidden(
                outputs
                    .get("global_hidden")
                    .ok_or_else(|| "缺少 prefill 输出 global_hidden".to_string())?,
                hidden_size,
            )?;
            kv = Vec::with_capacity(present_output_names.len());
            for name in &present_output_names {
                let value = outputs
                    .remove(name)
                    .ok_or_else(|| format!("缺少 prefill 输出 {name}"))?;
                kv.push(value);
            }
        }

        let mut previous_sets: Vec<HashSet<i32>> = vec![HashSet::new(); n_vq];
        let mut random = JavaRandom::new(SEED);
        let mut past_valid_lengths = seq_len as i32;
        let mut frames: Vec<Vec<i32>> = Vec::new();

        for _ in 0..max_frames {
            if cancel.load(Ordering::SeqCst) {
                return Err(CANCELLED_MSG.into());
            }
            let (should_continue, frame) = {
                let mut seen_mask = vec![0i32; n_vq * codebook_size];
                for (channel, set) in previous_sets.iter().enumerate() {
                    for token in set {
                        if *token >= 0 && (*token as usize) < codebook_size {
                            seen_mask[channel * codebook_size + *token as usize] = 1;
                        }
                    }
                }
                let assistant_random = clamp_random(random.next_double());
                let audio_random: Vec<f32> = (0..n_vq)
                    .map(|_| clamp_random(random.next_double()))
                    .collect();
                let feeds: Vec<(String, DynValue)> = vec![
                    (
                        "global_hidden".into(),
                        tensor_f32(vec![1, hidden_size as i64], global_hidden.clone())?,
                    ),
                    (
                        "repetition_seen_mask".into(),
                        tensor_i32(
                            vec![1, n_vq as i64, codebook_size as i64],
                            seen_mask,
                        )?,
                    ),
                    (
                        "assistant_random_u".into(),
                        tensor_f32(vec![1], vec![assistant_random])?,
                    ),
                    (
                        "audio_random_u".into(),
                        tensor_f32(vec![1, n_vq as i64], audio_random)?,
                    ),
                ];
                let outputs = self
                    .local_fixed_frame
                    .run(feeds)
                    .map_err(|e| ort_err("ONNX 采样帧推理失败", e))?;
                let should_continue = extract_int_scalar(
                    outputs
                        .get("should_continue")
                        .ok_or_else(|| "缺少输出 should_continue".to_string())?,
                )? > 0;
                let raw_frame = extract_int_vec(
                    outputs
                        .get("frame_token_ids")
                        .ok_or_else(|| "缺少输出 frame_token_ids".to_string())?,
                )?;
                if raw_frame.len() < n_vq {
                    return Err(format!(
                        "frame_token_ids 长度异常：{}（期望 {n_vq}）",
                        raw_frame.len()
                    ));
                }
                (should_continue, raw_frame[..n_vq].to_vec())
            };
            if !should_continue {
                break;
            }
            let mut audio_row = vec![0i32; row_width];
            audio_row[0] = audio_assistant_slot;
            for quantizer in 0..n_vq {
                let token = frame[quantizer];
                audio_row[quantizer + 1] = token;
                previous_sets[quantizer].insert(token);
            }
            frames.push(frame);

            let mut feeds: Vec<(String, SessionInputValue)> = Vec::with_capacity(2 + kv.len());
            feeds.push((
                "input_ids".into(),
                SessionInputValue::from(tensor_i32(
                    vec![1, 1, row_width as i64],
                    audio_row,
                )?),
            ));
            feeds.push((
                "past_valid_lengths".into(),
                SessionInputValue::from(tensor_i32(vec![1], vec![past_valid_lengths])?),
            ));
            for (index, value) in kv.iter().enumerate() {
                feeds.push((
                    decode_feed_names[index].clone(),
                    SessionInputValue::from(value),
                ));
            }
            let mut outputs = self
                .decode_step
                .run(feeds)
                .map_err(|e| ort_err("ONNX decode_step 推理失败", e))?;
            global_hidden = extract_last_hidden(
                outputs
                    .get("global_hidden")
                    .ok_or_else(|| "缺少 decode_step 输出 global_hidden".to_string())?,
                hidden_size,
            )?;
            let mut next_kv = Vec::with_capacity(present_output_names.len());
            for name in &present_output_names {
                let value = outputs
                    .remove(name)
                    .ok_or_else(|| format!("缺少 decode_step 输出 {name}"))?;
                next_kv.push(value);
            }
            drop(outputs);
            kv = next_kv;
            past_valid_lengths += 1;
        }

        if frames.is_empty() {
            return Err("模型未生成任何音频帧".into());
        }
        let num_frames = frames.len();
        let mut audio_codes = Vec::with_capacity(num_frames * n_vq);
        for frame in &frames {
            audio_codes.extend_from_slice(frame);
        }
        let codec_feeds: Vec<(String, DynValue)> = vec![
            (
                "audio_codes".into(),
                tensor_i32(
                    vec![1, num_frames as i64, n_vq as i64],
                    audio_codes,
                )?,
            ),
            (
                "audio_code_lengths".into(),
                tensor_i32(vec![1], vec![num_frames as i32])?,
            ),
        ];
        let outputs = self
            .codec_decode
            .run(codec_feeds)
            .map_err(|e| ort_err("ONNX 音频解码推理失败", e))?;
        let reported = extract_int_scalar(
            outputs
                .get("audio_lengths")
                .ok_or_else(|| "缺少输出 audio_lengths".to_string())?,
        )?;
        let audio = outputs
            .get("audio")
            .ok_or_else(|| "缺少输出 audio".to_string())?;
        let (shape, data) = audio
            .try_extract_tensor::<f32>()
            .map_err(|e| ort_err("读取 audio 输出失败", e))?;
        let dims: Vec<usize> = shape.iter().map(|dim| (*dim).max(0) as usize).collect();
        let audio_data = data.to_vec();
        drop(outputs);

        let (channels, samples) = match dims.as_slice() {
            [_, channels, samples] => (*channels, *samples),
            [channels, samples] => (*channels, *samples),
            [samples] => (1, *samples),
            _ => return Err(format!("audio 输出维度异常：{:?}", dims)),
        };
        if channels == 0 || samples == 0 {
            return Ok(Vec::new());
        }
        let rendered = if reported > 0 { reported as usize } else { 0 };
        let length = rendered
            .min(samples)
            .min(audio_data.len() / channels);
        let mut pcm = vec![0f32; length];
        let inv = 1.0 / channels as f64;
        for sample_index in 0..length {
            let mut sum = 0f64;
            for channel in 0..channels {
                sum += audio_data[channel * samples + sample_index] as f64;
            }
            pcm[sample_index] = (sum * inv) as f32;
        }
        Ok(pcm)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 手动冒烟测试：需要 JT_MOSS_MODEL_DIR 与 JT_ONNXRUNTIME_DLL（或 onnxruntime.dll 已在 PATH）。
    /// cargo test ... moss::engine::tests::synthesize_with_real_model -- --ignored --nocapture
    #[test]
    #[ignore]
    fn synthesize_with_real_model() {
        let base = PathBuf::from(
            std::env::var("JT_MOSS_MODEL_DIR").expect("set JT_MOSS_MODEL_DIR"),
        );
        let dll = PathBuf::from(
            std::env::var("JT_ONNXRUNTIME_DLL").expect("set JT_ONNXRUNTIME_DLL"),
        );
        let mut engine = Engine::load(&base, &dll, 4).expect("load engine");
        let cancel = AtomicBool::new(false);
        let started = std::time::Instant::now();
        let pcm = engine
            .synthesize("你好，这是纯 Rust ONNX 离线语音合成测试。", "Weiguo", &cancel)
            .expect("synthesize");
        eprintln!(
            "generated {} samples at {} Hz in {:.2}s",
            pcm.len(),
            engine.sample_rate(),
            started.elapsed().as_secs_f64()
        );
        assert!(pcm.len() > 8000, "expected non-trivial audio");
        let peak = pcm.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
        eprintln!("peak={peak}");
        assert!(peak > 0.01, "audio appears silent");
        if let Ok(out) = std::env::var("JT_MOSS_SMOKE_OUT") {
            let path = PathBuf::from(out);
            let mut wav = Vec::with_capacity(44 + pcm.len() * 2);
            let rate = engine.sample_rate();
            let data_len = (pcm.len() * 2) as u32;
            wav.extend_from_slice(b"RIFF");
            wav.extend_from_slice(&(36 + data_len).to_le_bytes());
            wav.extend_from_slice(b"WAVEfmt ");
            wav.extend_from_slice(&16u32.to_le_bytes());
            wav.extend_from_slice(&1u16.to_le_bytes());
            wav.extend_from_slice(&1u16.to_le_bytes());
            wav.extend_from_slice(&rate.to_le_bytes());
            wav.extend_from_slice(&(rate * 2).to_le_bytes());
            wav.extend_from_slice(&2u16.to_le_bytes());
            wav.extend_from_slice(&16u16.to_le_bytes());
            wav.extend_from_slice(b"data");
            wav.extend_from_slice(&data_len.to_le_bytes());
            for sample in &pcm {
                let v = (sample.clamp(-1.0, 1.0) * 32767.0) as i16;
                wav.extend_from_slice(&v.to_le_bytes());
            }
            fs::write(&path, wav).expect("write wav");
            eprintln!("wrote {}", path.display());
        }
    }
}
