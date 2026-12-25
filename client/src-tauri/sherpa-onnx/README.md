# sherpa-onnx 端侧离线语音

Android 听书使用 sherpa-onnx 运行端侧离线语音合成，模型不随 APK 打包，首次使用时按需下载到应用私有目录。前端音色列表支持下载后自由切换：

- 默认轻量音色：MeloTTS 中英双语 VITS（`vits-melo-tts-zh_en`，44.1kHz 单女声，约 170MB，非自回归，支持中文与英文单词/缩写自然朗读），固定发布到 GitHub prerelease `vits-model-v3`，资产前缀 `vits-model-melo-`。
- 多音色包：Kokoro 多语言模型（`kokoro-multi-lang-v1_1`，24kHz，8 个前端可选中文女声/男声，约 370MB；同包内切换音色无需重新下载），固定发布到 GitHub prerelease `vits-model-v4`，资产前缀 `vits-model-kokoro-`。Kokoro 词典未收录的全大写缩写/英文词会在端侧按字母展开后朗读，避免被前端静默跳过。
- 模型来源固定 revision：MeloTTS `a0d5c6a264c0ef92d70d8661d8cc502d79627cd6`，Kokoro `423bfb9ccd6a66115a76602a9630ffea265ae176`；`client/scripts/build-vits-model.mjs` 校验每个文件大小/SHA-256 并生成 `TtsModelMeta.kt`（`--meta-only` 可仅按清单生成元数据）。
- 应用首次使用某音色时按需下载到应用私有目录（由通用 `DownloadService` 前台服务执行，支持多镜像、断点续传与通知栏进度）；MeloTTS 与 Kokoro 使用各自独立引擎配置，切换同模型音色仅切换说话人编号。
- 旧版 MOSS（`tts/moss-nano/`）、Kokoro v1.0（`tts/kokoro-multi-lang-v1_0/`）、Piper 音色（`tts/vits-piper-zh_CN-xiao_ya-medium/`、`tts/vits-piper-zh_CN-chaowen-medium/`）目录会在升级后自动清理；当前 MeloTTS（`tts/vits-melo-tts-zh_en/`）与 Kokoro v1.1（`tts/kokoro-multi-lang-v1_1/`）保留；历史模型 Release（`moss-model-*`、`vits-model-v1`~`v4`）保留不删。
