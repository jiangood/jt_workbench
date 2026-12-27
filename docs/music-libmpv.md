# 音乐统一播放引擎（libmpv）

客户端音乐播放统一由 Rust 侧 `audio_engine.rs` 封装 libmpv，Windows 与 Android 共用同一套播放/队列/随机循环/音效逻辑；Linux 开发环境或其他无法加载 libmpv 的平台自动回退到 WebView `HTMLAudio`。

## 架构

- `client/src-tauri/src/audio_engine.rs`
  - 动态加载 libmpv（Windows `libmpv-2.dll`，Android `libmpv.so`），无编译期链接依赖。
  - 提供 Tauri 命令：播放本地缓存、暂停/恢复/停止、seek、倍速、音量、播放状态轮询、预加载下一首（gapless）、单曲循环、WASAPI 独占开关、ReplayGain、音效滤镜（`af`）。
  - 在线音乐先由现有缓存机制落盘（`music_cache_file`），再由 libmpv 播放本地缓存文件，支持百度网盘缓存/离线缓存与自动缓存队列。
- `client/src/musicPlayer.js`
  - 通过 `audio_engine_status` 自动选择后端；libmpv 可用时走统一引擎，否则保持原有 HTMLAudio 路径。
  - 保留原有 UI 能力：队列、随机/循环、歌词、睡眠定时、系统媒体通知（Android `MusicPlaybackService`）、听书互斥。
  - gapless：当前曲目加载时把下一首已缓存曲目 append 到 mpv 队列；mpv 自动切歌后前端通过 `audio_engine_state` 的 `path` 同步当前曲目并继续预加载。
- `client/src/audioFx.js` / `NowPlayingPlayer.jsx`
  - 10 段 EQ + 前级映射为 mpv `af`（`lavfi=[equalizer=...]` / `lavfi=[volume=...dB]`）。
  - ReplayGain 响度归一化（track/off）映射到 mpv `replaygain`。
  - Windows 支持 WASAPI 共享（默认）/独占切换；独占模式自动旁路全部音效、前级、ReplayGain（bit-perfect 输出）。
  - Android `MusicPlaybackService` 负责前台服务、通知栏/锁屏控制、音频焦点申请与唤醒锁。

## 运行库与许可

- Windows：CI 下载 `zhongfly/mpv-winbuild` 的 **LGPL** `mpv-dev-lgpl-x86_64` 构建，固定版本与 SHA-256，将 `libmpv-2.dll` 随 NSIS 安装包打包；许可文本见 `client/src-tauri/licenses/`。
- Android：CI 从 `mpv-android/mpv-android` release（固定版本与 SHA-256）提取 arm64-v8a 的 `libmpv.so` 与 FFmpeg 依赖库放入 `jniLibs/arm64-v8a/`。注意该预编译包为 GPL 构建，若需要闭源分发请替换为 LGPL 构建。
- Windows 运行时查找顺序：`JT_MPV_LIBRARY` 环境变量 → 安装资源目录 `libmpv-2.dll` → 可执行文件同目录。
- Android 音频输出顺序：`aaudio,opensles,audiotrack`（AAudio 无需 JavaVM 注册，模拟器/新系统优先；旧设备自动回退）。

## 验证

- Android 模拟器（x86_64）：已实测本地缓存 WAV 播放、自动下一首 gapless、暂停/恢复、播放结束状态、随机播放入口与偏好持久化、音效 `af` 设置、AudioFocus 申请。
- Windows：待 `clients.yml` 构建 Windows 安装包后在真机验证 WASAPI 独占/共享、gapless 听感、DSP 生效与安装包 DLL 加载。
