# 音乐播放引擎（Windows libmpv / Android Media3 ExoPlayer）

客户端音乐播放按平台使用不同原生引擎：

- **Windows**：Rust 侧 `audio_engine.rs` 动态加载 `libmpv-2.dll`，提供播放、队列、随机循环、10 段 EQ、ReplayGain 与 WASAPI 独占输出。
- **Android**：Kotlin 侧 `ExoPlayerEngine.kt` + `AudioEnginePlugin.kt` 使用 **Media3 ExoPlayer** 播放本机缓存音频文件；不再打包 `libmpv.so` / FFmpeg 原生库，APK 体积显著减小。
- **其他/回退**：引擎不可用时前端自动回退到 WebView `HTMLAudio` 路径。

## 架构

- `client/src-tauri/src/audio_engine.rs`
  - 统一暴露 `audio_engine_*` Tauri 命令；Windows 走 libmpv，Android 转发到 Kotlin `AudioEnginePlugin`。
  - 提供播放本地缓存、暂停/恢复/停止、seek、倍速、音量、播放状态轮询、预加载下一首（gapless）、单曲循环等能力。
  - 在线音乐先由现有缓存机制落盘（`music_cache_file`），再由原生引擎播放本地缓存文件，支持百度网盘缓存/离线缓存与自动缓存队列。
- `client/src/musicPlayer.js`
  - 通过 `audio_engine_status` 自动选择后端：`libmpv`（Windows）或 `exoplayer`（Android）可用时走原生引擎，否则保持原有 HTMLAudio 路径。
  - 保留原有 UI 能力：队列、随机/循环、歌词、睡眠定时、系统媒体通知（Android `MusicPlaybackService`）、听书互斥。
  - gapless：当前曲目加载时把下一首已缓存曲目加入播放队列；引擎自动切歌后前端通过 `audio_engine_state` 的 `path` 同步当前曲目并继续预加载。
- `client/src-tauri/gen/android/app/src/main/java/com/jt/workbench/`
  - `ExoPlayerEngine.kt`：ExoPlayer 单例封装，处理音频焦点、耳机拔出自动暂停、播放队列与状态上报。
  - `AudioEnginePlugin.kt`：桥接 Rust `audio_engine_*` 命令。
  - `MusicPlaybackService.kt`：前台服务负责通知栏 / 锁屏媒体控制、WakeLock 与后台保活；音频焦点由 ExoPlayer 处理。
- `client/src/audioFx.js` / `NowPlayingPlayer.jsx`
  - Windows libmpv：10 段 EQ + 前级映射为 mpv `af`（`lavfi=[equalizer=...]` / `lavfi=[volume=...dB]`），ReplayGain 映射到 mpv `replaygain`，支持 WASAPI 共享（默认）/独占切换。
  - Android ExoPlayer：当前暂不支持均衡器与 ReplayGain，UI 会保持直通并给出提示；WebView HTMLAudio 回退路径仍使用 Web Audio 10 段 EQ。
- 播放格式：Android ExoPlayer 支持常见 MP3/AAC/M4A/FLAC/WAV/OGG/Opus；APE/WMA 等冷门格式可能不支持，会显示播放失败提示。Windows libmpv 通过 FFmpeg 支持范围更广。

## 运行库与许可

- Windows：CI 下载 `zhongfly/mpv-winbuild` 的 **LGPL** `mpv-dev-lgpl-x86_64` 构建，固定版本与 SHA-256，将 `libmpv-2.dll` 随 NSIS 安装包打包；许可文本见 `client/src-tauri/licenses/`。
- Android：Gradle 依赖 `androidx.media3:media3-exoplayer:1.11.1`（Apache-2.0），不再下载或打包 mpv/FFmpeg 原生库。
- Windows 运行时查找顺序：`JT_MPV_LIBRARY` 环境变量 → 安装资源目录 `libmpv-2.dll` → 可执行文件同目录。
- 构建产物已启用 Rust release `strip = "symbols"`（`client/src-tauri/Cargo.toml`）。
