# sherpa-onnx（端侧神经语音）

- 上游：https://github.com/k2-fsa/sherpa-onnx （Apache-2.0，见 `LICENSE`）
- 版本：v2.0.4
- 内容：
  - `jniLibs/arm64-v8a/libonnxruntime.so`
  - `jniLibs/arm64-v8a/libsherpa-onnx-jni.so`
  - Kotlin API 拷贝在各客户端源码 `com/k2fsa/sherpa/onnx/Tts.kt`（来自上游 v2.0.4 `sherpa-onnx/kotlin-api/Tts.tt`）
- 模型：`vits-melo-tts-zh_en`（MeloTTS，中英双语，44.1kHz，单女声，int8 量化）
  - 应用首次听书时从 hf-mirror / HuggingFace 按需下载到应用私有目录 `tts/vits-melo-tts-zh_en/`：
    `model.int8.onnx`、`lexicon.txt`、`tokens.txt`、`date.fst`、`number.fst`
  - 模型固定 revision：`a0d5c6a264c0ef92d70d8661d8cc502d79627cd6`
- 原生端 `android/` 与 Tauri 客户端 `client/` 共用本目录的 `jniLibs`（通过各自 `app/build.gradle.kts` 的 `sourceSets` 引入）。
