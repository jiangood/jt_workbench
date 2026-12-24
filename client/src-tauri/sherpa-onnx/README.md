# sherpa-onnx（端侧神经语音）

- 上游：https://github.com/k2-fsa/sherpa-onnx （Apache-2.0，见 `LICENSE`）
- 版本：v2.0.4
- 内容：
  - `jniLibs/arm64-v8a/libonnxruntime.so`
  - `jniLibs/arm64-v8a/libsherpa-onnx-jni.so`
  - Kotlin API 拷贝在各客户端源码 `com/k2fsa/sherpa/onnx/Tts.kt`（来自上游 v2.0.4 `sherpa-onnx/kotlin-api/Tts.tt`）
- 模型：`kokoro-multi-lang-v1_0`（Kokoro 多语言，中英双语，24kHz，54 个说话人，其中中文音色 8 个：女声 `zf_xiaobei`/`zf_xiaoni`/`zf_xiaoxiao`/`zf_xiaoyi`（sid 45-48），男声 `zm_yunjian`/`zm_yunxi`/`zm_yunxia`/`zm_yunyang`（sid 49-52）；无系统 TTS 回退）
  - 应用首次听书时弹出独立模型下载界面，由通用 `DownloadService` 数据同步前台服务从 hf-mirror / HuggingFace 按需下载到应用私有目录 `tts/kokoro-multi-lang-v1_0/`（支持多镜像自动重试、断点续传、取消/重试与通知栏进度，独立于朗读会话）：
    `model.onnx`、`voices.bin`、`tokens.txt`、`lexicon-us-en.txt`、`lexicon-zh.txt`、`date-zh.fst`、`number-zh.fst`、`phone-zh.fst`（约 360MB）
  - 模型固定 revision：`f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b`
  - 旧版 MeloTTS 单音色模型目录 `tts/vits-melo-tts-zh_en/` 会在升级后自动清理
- Tauri 客户端 `client/` 使用本目录的 `jniLibs`（通过 `client/src-tauri/gen/android/app/build.gradle.kts` 的 `sourceSets` 引入）。
