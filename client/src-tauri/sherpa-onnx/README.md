# sherpa-onnx（端侧神经语音）

- 上游：https://github.com/k2-fsa/sherpa-onnx （Apache-2.0，见 `LICENSE`）
- 版本：v2.0.4
- 内容：
  - `jniLibs/arm64-v8a/libonnxruntime.so`
  - `jniLibs/arm64-v8a/libsherpa-onnx-jni.so`
  - Kotlin API 拷贝在各客户端源码 `com/k2fsa/sherpa/onnx/Tts.kt`（来自上游 v2.0.4 `sherpa-onnx/kotlin-api/Tts.tt`）
- 模型：`vits-melo-tts-zh_en`（MeloTTS，中英双语，44.1kHz，单女声，fp32；int8 在 CPU 上更慢，不用）
  - 应用首次听书时从 hf-mirror / HuggingFace 按需下载到应用私有目录 `tts/vits-melo-tts-zh_en/`（由通用 `DownloadService` 数据同步前台服务执行，支持多镜像、断点续传与通知栏进度，独立于朗读会话）：
    `model.onnx`、`lexicon.txt`、`tokens.txt`、`date.fst`、`number.fst`、`phone.fst`、`new_heteronym.fst`（约 170MB）
  - 模型固定 revision：`a0d5c6a264c0ef92d70d8661d8cc502d79627cd6`
- Tauri 客户端 `client/` 使用本目录的 `jniLibs`（通过 `client/src-tauri/gen/android/app/build.gradle.kts` 的 `sourceSets` 引入）。
