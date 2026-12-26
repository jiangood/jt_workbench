# sherpa-onnx 端侧离线语音

Android 听书使用 sherpa-onnx 运行端侧离线语音合成，模型不随 APK 打包，首次使用时按需下载到应用私有目录：

- 模型：Kokoro 多语言模型（`kokoro-multi-lang-v1_1`，24kHz，8 个中文女声/男声，约 370MB），固定发布到 GitHub prerelease `vits-model-v4`，资产前缀 `vits-model-kokoro-`。
- 模型来源固定 revision：`423bfb9ccd6a66115a76602a9630ffea265ae176`；`client/scripts/build-vits-model.mjs --meta-only` 按清单生成 `TtsModelMeta.kt`。
- 8 个音色共用同一份模型包，同包内切换音色仅切换说话人编号（sid），无需重新下载；Kokoro 词典未收录的全大写缩写/英文词会在端侧按字母展开后朗读，避免被前端静默跳过。
- 应用首次使用听书时按需下载到应用私有目录（Android 由通用 `DownloadService` 前台服务执行，支持多镜像、断点续传与通知栏进度；Windows 由 Rust 后台下载线程执行，同样支持多镜像/续传/校验）。
- JNI 库位于 `jniLibs/arm64-v8a/`（`libsherpa-onnx-jni.so`、`libonnxruntime.so`，Apache-2.0）；R8 混淆需保留 `com.k2fsa.sherpa.onnx.**`。
- 旧版 MOSS（`tts/moss-nano/`）、Kokoro v1.0（`tts/kokoro-multi-lang-v1_0/`）、Piper 音色会在升级后自动清理；历史模型 Release（`moss-model-*`、`vits-model-v1`~`v4`）保留不删。
