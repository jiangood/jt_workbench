# 听书与云端预生成音频

## 客户端播放

- **Windows**：使用 Web Audio 播放本机缓存的云端章节音频，按句子时间轴高亮当前句。
- **Android**：`TtsService` 原生前台服务使用 `MediaPlayer` 队列播放本机缓存的云端章节音频，按 manifest 句子时间轴回传高亮进度，保留通知栏/锁屏控制/后台播放/定时关闭/暂停继续；不再使用系统 `TextToSpeech`。
- **云端音频**：位于百度网盘 `.db/书籍/audio/<书名.epub>/manifest.json`，章节音频位于同目录 `chapters/`。客户端按书籍文件名、大小和内容 SHA-256 校验 manifest，章节音频逐文件按 SHA-256 校验后缓存到本机再播放；没有云端音频、校验不通过或网盘不可用时直接提示重新生成上传，不回退本机系统 TTS。
- 客户端不再提供系统语音音色选择；音色由 Windows 客户端生成 MOSS 音频时选择并写入 manifest。
- Android 不再内置 MOSS/ONNX Runtime 模型；历史 `moss-model-*` GitHub Release 资产按约定保留，不删除。

### manifest.json

```json
{
  "schema": 1,
  "book": {"filename": "某本书.epub", "size": 123456, "sha256": "...", "version": "baidu-..."},
  "voice": {"id": "Weiguo", "label": "CN 说书"},
  "model": "MOSS-TTS-Nano-100M-ONNX",
  "speed": 1.0,
  "sampleRate": 48000,
  "chapters": [
    {
      "index": 0,
      "title": "第一章 …",
      "href": "chapter1.xhtml",
      "audio": "chapters/0000.wav",
      "durationMs": 123456,
      "sampleRate": 48000,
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

Windows 客户端使用**纯 Rust ONNX Runtime** 运行 MOSS-TTS-Nano INT8 模型，无需 Python / PyTorch / CUDA，已完全替代旧的内置 Python 生成流程。书架页顶部提供 **「MOSS 音频」** 按钮，每本书「更多操作」菜单也有 **「生成 MOSS 听书音频」**：

- 在弹窗中选择书籍、音色（18 个内置音色，默认 `Weiguo` CN 说书，另含京味、女声、英文与日文音色）、语速、音频格式（WAV / MP3）与 `断点续生成` / `生成后自动上传`；不再提供参考音频、模型 ID、4bit/offload、OpenAI 接口或 Python 路径等旧设置。
- **离线模型**：首次下载 11 个文件（约 175 MB，MOSS-TTS-Nano-100M INT8 ONNX + MOSS-Audio-Tokenizer-Nano）到应用数据目录 `%APPDATA%\com.jt.workbench\moss\models\`，逐个校验文件大小与 SHA-256，支持 GitHub 与多个镜像源；下载完成后可完全离线合成。可在弹窗中手动「下载 / 补齐离线模型」或「重新校验离线模型」，直接开始生成时也会自动补齐。
- **ONNX Runtime**：安装包随附 `onnxruntime.dll`（`tauri.windows.conf.json` 配置为 Windows 资源），运行时会自动从资源目录或程序目录加载，无需用户安装。
- **生成流程**：内置 EPUB/PDF 解析、按句切分、SentencePiece 分词、按 token 预算分段、ONNX prefill / decode / codec 推理与 48kHz 单声道 WAV 输出；MP3 或非 1.0x 语速需要本机 PATH 中有 `ffmpeg`。章节音频输出到 `moss/out/<书名>/`，进度、阶段和日志实时显示并可取消。
- **断点续生成**：按模型、音色、语速、格式与书籍 SHA-256 校验已有 manifest 与章节音频，复用校验一致的章节；不匹配时自动重新生成整书。
- 生成完成后（默认勾选“生成后自动上传到百度网盘”）通过分片上传到百度网盘 `.db/书籍/audio/<书名>/`，**先上传章节音频，最后上传 `manifest.json`**；也可取消勾选仅生成到本地。完成后可直接点「播放云端音频」在客户端听书播放器中验证。
- **任务中心（仅桌面端）**：左侧导航「任务」页提供本机持久化任务队列，可添加 MOSS 听书音频任务、查看实时进度与运行日志、取消/删除任务，并在失败、取消或客户端退出后点击「继续任务」恢复生成（复用章节断点续生成）。书架弹窗点击开始后会创建任务并跳转到任务页；任务数据保存在本机 `%APPDATA%\com.jt.workbench\tasks\tasks.json`（不同步到百度网盘），任务串行执行；关闭客户端或崩溃后未完成任务在下次启动时标记为「已中断」，可手动继续。
- 调试/开发时可用环境变量 `JT_MOSS_MODEL_DIR` 指定本地嵌套模型目录、用 `JT_ONNXRUNTIME_DLL` 指定 `onnxruntime.dll` 路径。`tools/book-audio/generate.py` 不再被 Windows 客户端调用，仅作为高配 PC 命令行备用工具保留。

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
