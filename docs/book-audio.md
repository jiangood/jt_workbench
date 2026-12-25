# 听书与云端预生成音频

## 客户端播放

- **Windows**：使用 WebView2 的 `window.speechSynthesis` 调用系统语音；有云端音频时优先播放云端音频。
- **Android**：`TtsService` 使用系统 `TextToSpeech.synthesizeToFile` 生成单句/短段 WAV 再交给 `MediaPlayer` 队列播放，保留通知栏/锁屏控制/后台播放/定时关闭；有云端音频时直接播放本地缓存的章节音频。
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

## 高配 Windows（RTX 3050 等）离线生成

脚本位于 `tools/book-audio/`，依赖见 `tools/book-audio/requirements.txt`。模型优先级：

1. `OpenMOSS-Team/MOSS-TTS`（8B，音质最好，8GB 显存可配合 `--load-in-4bit` / `--offload` 尝试）
2. `OpenMOSS-Team/MOSS-TTS-Local-Transformer-v1.5`（4B，48kHz 立体声，6GB+ 推荐 4bit/offload）
3. `OpenMOSS-Team/MOSS-TTS-Local-Transformer`（1.7B，默认，4GB 显存可运行）

```powershell
cd tools/book-audio
pip install -r requirements.txt
# 需要 GPU 推理时按 https://pytorch.org/get-started/locally/ 安装对应 CUDA 的 torch

python generate.py `
  --book "D:\books\某本书.epub" `
  --out "D:\book-audio-out" `
  --model OpenMOSS-Team/MOSS-TTS-Local-Transformer `
  --reference-audio "D:\voices\narrator.wav" `
  --voice-id narrator --voice-label "说书 · 卫国" `
  --format wav --resume --upload
```

- 强烈建议提供 `--reference-audio`（3~10 秒参考音色）以保持整本书音色一致；不提供时使用模型默认音色。
- `--resume` 复用已生成且散列/文本校验一致的章节；`--format mp3` 需要 ffmpeg。
- `--upload` 自动读取客户端本地 `%APPDATA%\com.jt.workbench\baidu-config.json` 与 `baidu-token.json`（或 `--config-dir`/环境变量）上传到 `.db/书籍/audio/<书名>/`，先传章节音频，最后传 `manifest.json`。
- 低显存（RTX 3050 4GB/6GB）：1.7B 用 `--dtype float16`；4B/8B 尝试 `--load-in-4bit --offload`。可先用单章（`--resume` 中断重跑）验证显存与显存溢出情况。
- 8B GGUF Q4（3050 8GB 低显存）：可先用 llama.cpp / vLLM 启动 OpenAI 兼容 TTS 服务，再给 `generate.py` 传 `--api-url http://127.0.0.1:8080/v1/audio/speech`（可选 `--api-voice`、环境变量 `MOSS_TTS_API_KEY`），逐句请求合成并按同样流程写 manifest。
- 仅重新上传已有输出目录：`python upload.py --local-dir "D:\book-audio-out\某本书.epub"`。
