# sherpa-onnx 端侧离线语音

Android 听书使用 sherpa-onnx 运行端侧离线语音合成，模型不随 APK 打包，首次使用时按需下载到应用私有目录。

- 模型：MeloTTS 中英双语 VITS（`vits-melo-tts-zh_en`，44.1kHz，单女声，非自回归，支持中文与英文单词/缩写自然朗读）
- 来源文件：`model.onnx`、`lexicon.txt`、`tokens.txt`、`date.fst`、`number.fst`、`phone.fst`、`new_heteronym.fst`（共约 170MB，固定 revision `a0d5c6a264c0ef92d70d8661d8cc502d79627cd6`）
- 固定发布到本仓库 GitHub prerelease `vits-model-v3`，资产前缀 `vits-model-melo-`；构建脚本 `client/scripts/build-vits-model.mjs` 校验大小/SHA-256 并生成 `TtsModelMeta.kt`
- 应用首次使用时通过 `publish-vits-model` 发布的资产按环境从 GitHub / 镜像下载到应用私有目录 `tts/vits-melo-tts-zh_en/`（由通用 `DownloadService` 前台服务执行，支持多镜像、断点续传与通知栏进度）
- 旧版 MOSS（`tts/moss-nano/`）、Kokoro（`tts/kokoro-multi-lang-v1_0/`）、Piper 音色（`tts/vits-piper-zh_CN-xiao_ya-medium/`、`tts/vits-piper-zh_CN-chaowen-medium/`）目录会在升级后自动清理；历史模型 Release（`moss-model-*`、`vits-model-v1`、`vits-model-v2`）保留不删
