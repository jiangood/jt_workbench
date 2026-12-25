# sherpa-onnx（端侧离线语音）

- 上游：https://github.com/k2-fsa/sherpa-onnx （Apache-2.0，见 `LICENSE`）
- 版本：v2.0.4
- 内容：
  - `jniLibs/arm64-v8a/libonnxruntime.so`
  - `jniLibs/arm64-v8a/libsherpa-onnx-jni.so`
  - Kotlin API 拷贝在 `client/src-tauri/gen/android/app/src/main/java/com/k2fsa/sherpa/onnx/Tts.kt`（来自上游 v2.0.4 `sherpa-onnx/kotlin-api/Tts.tt`）
- 模型：Piper VITS `zh_CN-xiao_ya-medium` 中文女声单音色 INT8（22.05kHz，非自回归，CPU 推理耗时和功耗远低于自回归大模型）
  - 模型不随 APK 打包，由 `client/scripts/build-vits-model.mjs` 从
    https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-zh_CN-xiao_ya-medium-int8.tar.bz2
    提取后固定发布到本仓库 GitHub prerelease `vits-model-v2`（资产前缀 `vits-model-`）
  - 应用首次听书时按需下载到应用私有目录 `tts/vits-piper-zh_CN-xiao_ya-medium/`（由通用 `DownloadService` 前台服务执行，支持多镜像、断点续传与通知栏进度）：
    `zh_CN-xiao_ya-medium.onnx`、`lexicon.txt`、`tokens.txt`、`date.fst`、`number.fst`、`phone.fst`（共约 20MB）
  - 旧版 MOSS（`tts/moss-nano/`）、Kokoro（`tts/kokoro-multi-lang-v1_0/`）、MeloTTS（`tts/vits-melo-tts-zh_en/`）与男声超文模型（`tts/vits-piper-zh_CN-chaowen-medium/`）目录会在升级后自动清理
- Tauri 客户端 `client/` 使用本目录的 `jniLibs`（通过 `client/src-tauri/gen/android/app/build.gradle.kts` 的 `sourceSets` 引入）。
