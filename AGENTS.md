# 项目约定（jt_workbench）

个人工作台：跨端客户端 `client/`（Tauri 2 + React + Vite，重点支持 Windows / Android）+ Rust 后台服务 `rust/`（`jt-server`）。

## 核心不变量：所有端围绕同一个网盘存储

- **用户数据唯一数据源是百度网盘**，根目录 `/apps/<appName>/`（默认 `个人工作台`）。Windows 客户端、Android 客户端、`jt-server` 都读写同一份网盘数据；本机只做缓存、离线和增量数据（配置、令牌、任务状态、发布安装包）。新增功能先想清楚网盘目录结构与跨端兼容，不要把用户数据改成服务端数据库或某台设备的本地权威副本。
- 客户端无账号/角色/机构/权限体系，百度 OAuth 设备码授权；令牌/配置只存本机应用数据目录，不写网盘。配置可本机填写，或从服务端配置中心同步并缓存（只下发 `appKey/secretKey/appName`，不托管 refreshToken）。服务端 `appName` 变化会切换网盘根目录，客户端必须确认后才能切换，禁止静默覆盖。
- 分工红线：**服务端只做定时任务、采集与简单计算**，展示/交互计算放客户端；服务端不提供业务数据 API、不代理网盘文件、不托管客户端用户数据。客户端业务请求不走服务端，例外：HK0 音乐接口由客户端 Rust 直连、可选配置中心同步、Android 国内更新源下载。

## 目录与入口

- `client/`：React 页面在 `src/pages/`，业务辅助在 `src/*.js`；Tauri 命令/Rust 实现集中在 `src-tauri/src/`，入口 `src-tauri/src/lib.rs`、桌面 `main.rs`；Android 原生在 `src-tauri/gen/android/app/src/main/java/com/jt/workbench/`。
- `rust/`：workspace。`crates/jt-baidu`（客户端与服务端共用百度认证/令牌/错误/stat/read/write）、`crates/jt-reminder`（提醒解析、重复、农历、邮件 HTML）、`crates/jt-zsxq`（客户端/服务端共用知识星球同步核心，`Host` trait 抽象网盘与本地缓存）、`server/`（`jt-server`：配置中心、提醒、星球同步、安装包托管）。
- `deploy/`：Compose 基座（`workbench` 容器 + Watchtower，容器 8080 → 宿主机 8906，Caddy 反代 `https://jt.soulsoup.cn`，数据卷 `/data`）；根 `Dockerfile` 多阶段构建 `jt-server`。
- `docs/`：同步/网盘/音乐引擎说明；`tools/`：个人辅助脚本（非主程序）；旧项目参考 `D:\ws\workbench`（只读）。
- `.github/workflows/`：`release.yml`（服务端测试、构建推送镜像、创建 Release 并调度 `clients.yml`）、`clients.yml`（Windows/Android 安装包与更新清单）、`cleanup-releases.yml`（保留最新 3 个版本及 `moss-model-*`/`vits-model-*` 资产）。
- `client/README.md` 的音乐在线聚合/播放器等段落已滞后，涉及实现以源码和本文件为准。

## 常用命令与自检

```bash
# 服务端 / 共享 crate（变更后必跑）
cd rust && cargo test --workspace --locked

# 客户端前端（变更后必跑）
cd client && npm ci --registry=https://registry.npmmirror.com && npm run build

# 客户端 Rust（变更后必跑）
cargo test --manifest-path client/src-tauri/Cargo.toml

# 本地调试客户端（Vite 固定 1420，tauri dev 会自动拉起）
cd client && npm run tauri dev

# 本地运行服务端（默认数据目录 /data，可用 SYS_DATA_DIR 或 --data-dir）
cd rust
SYS_DATA_DIR=./data cargo run -p jt-server -- status
SYS_DATA_DIR=./data cargo run -p jt-server -- run
SYS_DATA_DIR=./data cargo run -p jt-server -- run-once reminderScan
SYS_DATA_DIR=./data cargo run -p jt-server -- run-once zsxqSync
SYS_DATA_DIR=./data cargo run -p jt-server -- auth
```

- Android/Windows 安装包由 `clients.yml` 构建，不在本地强求；Android 需 JDK 21 + Android SDK/NDK（CI 安装 `platforms;android-37.0`、`build-tools;37.0.0`、`ndk;28.2.13676358`，只构建 arm64）。Windows 打包的 `libmpv-2.dll` 由 CI 下载并校验 SHA256，不提交进仓库。
- `client/src-tauri/build.rs` 为 Android 发布构建预生成资源并回拨生成文件时间戳以复用 Gradle 触发的第二次 Cargo 构建；改 Android 构建配置前先看它和 `clients.yml`，否则会重复编译、拖慢发布会话。
- 发布前运行 `node client/scripts/set-version.mjs X.Y.Z`，同步 `client/package*.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`Cargo.lock`、`rust/Cargo.toml`、`rust/Cargo.lock`、根 `VERSION`。**注意脚本目前未更新两处 Cargo.lock 中的 `jt-zsxq` 条目**，发布后检查并补齐（或顺手扩展脚本）。

## Git 与发布

- 功能性/文档修改直接提交推送到 `main`；**禁止 PR / 分支合并流程**。直推 `main` 不触发发布。
- 发布：push `vX.Y.Z` tag（或 `workflow_dispatch`）触发 `release.yml`，要求 tag 在 `main` 上；它跑服务端测试、推送 `ghcr.io/jiangood/jt_workbench:latest`（仅 amd64）、建 Release，并以 `main` 为触发 ref 调用 `clients.yml` 构建发布 tag 代码。
- `clients.yml` 生成 Windows NSIS 安装包（Tauri Updater 签名 + `latest.json`）和 Android arm64 APK，按 `publish` 上传 GitHub Release，同时上传到自建服务端（`JT_SERVER_URL`，默认 `https://jt.soulsoup.cn`）；服务端在本地保留最新包并同步备份到百度网盘 `应用/android/`、`应用/windows/`，清理上一版网盘副本，备份失败不影响发布。
- 线上由 Watchtower 监控 `:latest` 约每 5 分钟自动更新（60 秒优雅停止），发布后监控 `docker logs workbench`、`curl -sS https://jt.soulsoup.cn/health`；不要默认要求手工 `docker compose pull && up -d`（仅无 Watchtower 或应急恢复时）。
- **禁止直接操作生产**：不对线上资源做破坏性/变更性写操作，线上变更走发布流程。例外：用户明确授权的低风险内容标记操作（如知识星球帖子打标/清除标识），操作前确认目标与范围。
- 不要随意更换 `tauri.conf.json` 的 updater 公钥或 CI 的签名密钥；更换后已安装客户端无法自动验证更新。

## 服务端要点

- 配置优先环境变量，其次 `/data/worker-config.json`；令牌 `/data/baidu-token.json`；密码只读取小写环境变量 **`pwd`**（未设置时配置中心接口返回 503，公开安装包接口不受影响）。兼容复用旧 `/data/worker-config.json`、`baidu-token.json`、`reminder-state.json`；旧 `/data/open-admin.db` 只读保留，不迁移、不删除、Rust 服务不访问。
- 不引入 open-admin/FastAPI/Web 静态资源/SQLite/业务 API；日志输出 stdout，单容器单进程（避免定时任务重复）。依赖保持精简，配置中心请求在客户端 Rust 侧发起。
- 接口：`GET /api/v1/config/baidu`、`GET /api/v1/status`（Bearer `pwd`）；公开 `PUT /api/v1/apps/{android|windows}?version=&notes=&sha256=&signature=`（支持 gzip 请求体、校验 ZIP/MZ 头、拒绝降级）、`GET /api/v1/apps/{android|windows}`、`GET /downloads/{android|windows}/latest.json`、`latest.apk` / `latest.exe`（支持单段 Range）；本地各只保留最新 1 个版本。`reminderScan` 每 10 分钟（Asia/Shanghai）读取网盘 `.db/提醒/reminders.json` 发邮件，只读网盘，状态写 `/data/reminder-state.json`；`email.proxy` 不支持。`zsxqSync` 默认每 30 分钟（`JT_ZSXQ_SYNC_MINUTES` 可调，`0` 关闭）增量同步，缓存 `/data/zsxq-cache/`，不跑历史回填。
- 知识星球凭据和各端共享数据都在网盘 `.db/知识星球/`；服务端与客户端共用 `jt-zsxq` 的请求间隔/1059 风控冷却/月份分桶布局，客户端仍负责手动同步、单帖同步、历史回填与评论补齐，历史回填/扫码登录只在桌面端。

## 客户端数据与平台约束

- 网盘 JSON 统一在 `.db/`：笔记索引 `笔记/index.json`、进度 `书籍/book-progress.json`、音乐歌单 `音乐/playlists.json`、提醒 `提醒/reminders.json`、鱼池 `鱼池/stocks.json`、知识星球 `知识星球/`；内容目录 `笔记/`、`书籍/`（已读在 `书籍/已读完/`）、`音乐/`、`知识星球图片/`。读取兼容旧 `工作台数据/` 与 `*/.jt/` 路径并尽量迁到 `.db/`，新写入只落 `.db/`。封面在 `.db/书籍/covers/`。
- **Windows 同步文件夹只读且常驻开启**：cfapi 注册同步根，默认 `文档/<appName>/`，可在设置改 NTFS 空目录（本机 `vfs-config.json`），映射 `/apps/<appName>/` 并隐藏 `.db/`；它是 Windows 唯一本机文件存储，按需水合并下载。禁止 `fs::write` 占位符；写入必须走百度网盘 API 后刷新占位符/通知变更。Android 用应用数据目录缓存（无 cfapi）。
- **上传一律支持分片**；大文件下载走 Range/断点续传；耗时任务使用后台服务/任务框架，Android 切后台或锁屏不能中断（通用 `task-service` 前台服务 + WakeLock/通知栏进度取消）。
- 客户端 Rust 直连 HK0（`api.hk0.cc`）做在线音乐搜索、心动推荐与无损下载，不依赖服务端；支持网易云歌曲/歌单分享链接，强制无损并过滤试听片段；在线音乐可试听、下载到本地、上传保存到网盘。曲库/文件夹/歌单/心动为平级页签，在线搜索内嵌在「歌曲」搜索中（同一搜索框同时呈现本地曲库与在线结果），「心动」为单曲卡片式推荐而非列表，搜索默认过滤翻唱/Live/伴奏。
- **播放引擎**：Windows 用 libmpv（随安装包附带 LGPL `libmpv-2.dll`，支持 EQ/ReplayGain/WASAPI 独占）；Android 用 Media3 ExoPlayer 原生插件，不打包 libmpv/FFmpeg，暂不支持 EQ/ReplayGain 且 UI 要提示，冷门格式如 APE/WMA 可能不支持；引擎不可用时回退 WebView HTMLAudio。
- **听书统一系统 TTS**：Android 原生前台服务 `TtsService` 用系统 `TextToSpeech` 逐句朗读，Windows 用 WebView2 `speechSynthesis`。不下载/打包任何离线语音模型，不提供独立播放页、语速、音量增强、MOSS 云端预生成；历史 `moss-model-*`/`vits-model-*` Release 资产仍按约定保留。
- **Android R8 混淆红线**：Release 启用了 R8，JNI/native/反射按固定类名、字段名、方法名访问的类必须在 `client/src-tauri/gen/android/app/proguard-rules.pro` 显式 `-keep`（当前包括 `AudioEnginePlugin`、`ExoPlayerEngine`、`Audio*Args` 与 `MainActivity$InsetsBridge` 的 JS 桥接方法），否则编译正常但运行时闪退。后续新增原生依赖要补规则并实测 Release APK。
- 原生依赖优先 star 多、维护活跃的组件。客户端更新来源设置持久化本机 `updateSource`（默认 GitHub；可切国内服务器或百度网盘应用目录 `应用/<android|windows>/`，网盘更新读取 `latest.json` 并分片下载、校验 SHA256/Windows 签名）；Windows 更新走 Tauri Updater 签名校验，Android 用 `tauri-plugin-android-installer` 覆盖安装。
- **编码红线**：改文件一律 UTF-8；避免 PowerShell 重定向/读写导致编码损坏，优先编辑工具或 Node 脚本。

## 容器环境约定

- 本容器实际只持久化 `/root` 目录：需要长期保留的工作文件、缓存、构建产物放 `/root` 子目录，不要依赖 `/tmp` 等容器临时目录长期保存。
