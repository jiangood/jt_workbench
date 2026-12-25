# 听书与云端预生成音频

## 客户端播放

- **Windows**：使用 WebView2 的 `window.speechSynthesis` 调用系统语音；有云端音频时优先播放云端音频。
- **Android**：`TtsService` 使用系统 `TextToSpeech.synthesizeToFile` 按整段（超长时按句边界拆段）生成 WAV 再交给 `MediaPlayer` 队列播放，保留通知栏/锁屏控制/后台播放/定时关闭；送入系统 TTS 前会规范化数字/分数/日期等读法（如 `1/2` 读作“二分之一”）；有云端音频时直接播放本地缓存的章节音频。
- **云端音频**：位于百度网盘 `.db/书籍/audio/<书名.epub>/manifest.json`，章节音频位于同目录 `chapters/`。客户端按书籍文件名、大小和内容 SHA-256 校验 manifest，章节音频逐文件按 SHA-256 校验后缓存到本机再播放；校验不通过或网盘不可用时回退本地系统 TTS。
- Android 不再内置 MOSS/ONNX Runtime 模型；历史 `moss-model-*` GitHub Release 资产按约定保留，不删除。

### manifest.json

```json
{
  "schema": 1,
  "book": {"filename": "某本书.epub", "size": 123456, "sha256": "...", "version": "baidu-..."},
  "voice": {"id": "narrator", "label": "说书 · 卫国"},
  "model": "OpenMOSS-Team/MOSS-TTS-Local-Transformer",
  "speed": 1.0,
  "sampleRate": 24000,
  "chapters": [
    {
      "index": 0,
      "title": "第一章 …",
      "href": "chapter1.xhtml",
      "audio": "chapters/0000.wav",
      "durationMs": 123456,
      "sampleRate": 24000,
      "sha256": "...",
      "sentences": [
        {"text": "第一句。", "startMs": 0, "endMs": 2310, "paragraphEnd": false}
      ]
    }
  ]
}
```

`index` 对应客户端 EPUB spine 序号 / PDF 页码（从 0 开始）。客户端逐章要求存在条目；无可朗读内容的空章节 `audio` 为空即可。

## Windows 客户端内置 MOSS 离线生成（推荐）

Windows 客户端书架页顶部提供 **「MOSS 音频」** 按钮，每本书「更多操作」菜单也有 **「生成 MOSS 听书音频」**：

- 在弹窗中选择书籍、MOSS 模型（默认 `OpenMOSS-Team/MOSS-TTS-Local-Transformer` 1.7B，4GB+ 显存推荐；可选 Local-v1.5 4B / 8B / 自定义模型 ID）、参考音色音频（强烈建议 3~10 秒清晰人声）、语速、音频格式、`4bit 量化`（默认勾选，6GB 及以下显存推荐）/ `自动 offload` / `断点续生成` 等。
- 应用内自动管理运行环境（保存在应用数据目录 `%APPDATA%\com.jt.workbench\moss\`）：
  - 优先使用本机 Python ≥ 3.10 创建隔离 `venv`；本机没有 Python 时自动下载内置 Python 运行时并安装 pip。
  - 按需自动安装固定版本依赖（PyTorch 2.9.1 / torchaudio 2.9.1、transformers 5.0.0、numpy、pypdf、accelerate；4bit 量化时安装 bitsandbytes），首次约需下载数 GB。PyTorch 安装源默认自动选择：NVIDIA 算力 ≥ 7.0 使用 CUDA 12.8，Pascal（算力 6.x，如 GTX 10 系列）或无法读取算力时使用 CUDA 12.6；已安装的 PyTorch CUDA 构建与显卡算力不兼容（或旧版默认保存的 cu128 配置遇到老显卡）时，会在准备运行环境/生成前自动重装适配版本。
  - 模型文件（含 MOSS-Audio-Tokenizer 等编码器）首次加载会自动下载并缓存在 `moss/hf-home`（1.7B 合计约 12GB），默认通过 `https://hf-mirror.com` 下载（可在高级设置中修改 `HF_ENDPOINT`、pip 源、PyTorch 源、本机 Python 路径）。
  - 6GB 及以下显存请保持勾选 `4bit 量化`：当前 MOSS 自定义 `generate` 循环在逐层 CPU offload（非量化的 fp16/bf16 + accelerate `device_map=auto`）时会因 CPU/GPU 张量混用报错；4bit 量化后权重可完整放入显存并正常合成。
- 生成过程实时显示进度、阶段和运行日志，可取消；章节音频输出到 `moss/out/<书名>/`，校验通过后（默认勾选“生成后自动上传到百度网盘”）自动分片上传到百度网盘 `.db/书籍/audio/<书名>/`，**先上传章节音频，最后上传 `manifest.json`**；也可取消勾选仅生成到本地。完成后可直接点「播放云端音频」在客户端听书播放器中验证。
- 无需用户手动调用脚本；`tools/book-audio/generate.py` 由程序内置并在运行时展开执行，命令行脚本仅保留用于调试/备用。
- 高级设置支持 OpenAI 兼容 TTS 接口地址（`/v1/audio/speech`，用于 8B GGUF Q4 等本地服务），此时不要求安装 PyTorch/transformers，只安装 numpy/pypdf。

## 高配 Windows 命令行工具（备用）

脚本位于 `tools/book-audio/`，依赖见 `tools/book-audio/requirements.txt`。模型优先级：

1. `OpenMOSS-Team/MOSS-TTS`（8B，音质最好，8GB 显存可配合 `--load-in-4bit` / `--offload` 尝试）
2. `OpenMOSS-Team/MOSS-TTS-Local-Transformer-v1.5`（4B，48kHz 立体声，6GB+ 推荐 4bit/offload）
3. `OpenMOSS-Team/MOSS-TTS-Local-Transformer`（1.7B，默认，4~6GB 显存建议配合 `--load-in-4bit`）

```powershell
cd tools/book-audio
pip install -r requirements.txt
# 需要 GPU 推理时按 https://pytorch.org/get-started/locally/ 安装对应 CUDA 版本的 torch（GTX 10 系列/Pascal 用 cu126）

python generate.py `
  --book "D:\books\某本书.epub" `
  --out "D:\book-audio-out" `
  --model OpenMOSS-Team/MOSS-TTS-Local-Transformer `
  --reference-audio "D:\voices\narrator.wav" `
  --voice-id narrator --voice-label "说书 · 卫国" `
  --format wav --resume --upload
```

- 强烈建议提供 `--reference-audio`（3~10 秒参考音色）以保持整本书音色一致；不提供时使用模型默认音色。
- `--resume` 复用已生成且散列/文本校验一致的章节（模型、音色、语速、格式或书籍内容变化时自动重新生成）；`--format mp3` 需要 ffmpeg。
- `--book-name` 可覆盖输出目录名与 manifest 中的书籍文件名（Windows 客户端调用内置脚本时用于保留真实书名）；`--progress` 输出 `[jt-progress]` 结构化进度行供客户端读取。
- `--upload` 自动读取客户端本地 `%APPDATA%\com.jt.workbench\baidu-config.json` 与 `baidu-token.json`（或 `--config-dir`/环境变量）上传到 `.db/书籍/audio/<书名>/`，先传章节音频，最后传 `manifest.json`。
- 低显存（GTX 10 系列 6GB / RTX 3050 4GB 等）：1.7B 默认加 `--load-in-4bit`（需要 `bitsandbytes`）；4B/8B 使用 `--load-in-4bit`。Pascal（算力 6.x）需安装 CUDA 12.6 的 PyTorch（`https://download.pytorch.org/whl/cu126`），CUDA 12.8 构建不包含 sm_61 内核；仅用 accelerate 自动 offload（非 4bit）可能因 MOSS 自定义生成循环 CPU/GPU 张量混用报错，建议优先 4bit。可先用单章（`--resume` 中断重跑）验证显存与显存溢出情况。
- 8B GGUF Q4（3050 8GB 低显存）：可先用 llama.cpp / vLLM 启动 OpenAI 兼容 TTS 服务，再给 `generate.py` 传 `--api-url http://127.0.0.1:8080/v1/audio/speech`（可选 `--api-voice`、环境变量 `MOSS_TTS_API_KEY`），逐句请求合成并按同样流程写 manifest。
- 仅重新上传已有输出目录：`python upload.py --local-dir "D:\book-audio-out\某本书.epub"`。
