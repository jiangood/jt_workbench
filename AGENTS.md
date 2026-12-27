# 项目约定（jt_workbench）

个人工作台：跨端客户端 `client/`（Tauri 2 + React + Vite，重点支持 Android / Windows）+ Rust 后台服务 `rust/`（`jt-server`：提醒定时任务 + 认证的服务端配置中心，无业务数据 API、不代理网盘文件）。客户端以百度网盘为中心，无账号/角色/机构/权限；客户端可完全脱离服务端运行（本机配置百度 Key），也可选服务端配置模式下发百度应用配置。

## 布局

- `client/`：跨端客户端（Tauri 2 + React + Vite），页面 `client/src/pages/`，Rust 命令 `client/src-tauri/src/`；已含网盘、笔记、书籍 EPUB/PDF 阅读与听书、音乐曲库/播放/在线下载、知识星球、提醒、鱼池（自选股行情）与离线缓存；桌面端 Tauri Updater 自动更新，Android 应用内下载 APK 并调起系统安装
- `rust/`：Rust workspace：`crates/jt-baidu`（客户端与服务端共用的百度认证/令牌刷新/设备码/错误处理/stat/read）、`crates/jt-reminder`（提醒解析、重复规则、农历匹配与邮件 HTML）、`server/`（`jt-server` 二进制：`/data` 配置/令牌、提醒定时任务、axum 配置中心 API）。依赖精简，无 SQLite/open-admin 依赖
- `deploy/`：Docker Compose 基座（`workbench` 容器 + Watchtower，容器内监听 8080、compose 映射 8906:8080、线上 Caddy 反代 `https://jt.soulsoup.cn`、数据卷 `/data`）；仓库根 `Dockerfile` 为 Rust 多阶段构建的 `jt-server` 镜像
- `docs/`：项目与同步说明文档（`docs/zsxq-sync.md`、`docs/notes-netdisk.md` 等）
- `tools/`：个人研究/辅助脚本（非主程序）
- `.github/workflows/`：`release.yml`（Rust 服务检查、构建并推送 `ghcr.io/jiangood/jt_workbench:latest` amd64、创建 GitHub Release，并以 `main` 为触发 ref 调度 `clients.yml` 复用缓存）、`clients.yml`（Windows / Android 客户端安装包、更新签名与 `latest.json`）、`cleanup-releases.yml`（每周清理旧 Release，仅保留最新 3 个版本）
- 参考旧项目：`D:\ws\workbench`（只读）

## Git

- 功能性修改和文档修改直接提交并推送到 `main`；**禁止使用 Pull Request / 分支合并流程**（仓库协作以直推 `main` 为准）。
- **提交前本地自检**：
  - 服务端/共享 crate 变更跑 `cd rust && cargo test --workspace --locked`
  - 客户端前端变更跑 `cd client && npm ci --registry=https://registry.npmmirror.com && npm run build`
  - 客户端 Rust 变更跑 `cargo test --manifest-path client/src-tauri/Cargo.toml`
  - Android APK / Windows 安装包由 `clients.yml` 构建
- 直推 `main` **不会触发构建或发布**（`release.yml` 仅 `v*` tag push / `workflow_dispatch` 触发；它再以 `main` ref 触发 `clients.yml` 构建设定 tag 的代码）；发布前务必完成本地自检；触发工作流后需主动监控直至完成。
- 版本号同步：发布前执行 `node client/scripts/set-version.mjs X.Y.Z`（同步客户端 package/tauri/cargo/lock、`rust/Cargo.toml`、`rust/Cargo.lock` 的服务端 crate 版本、根 `VERSION`）。

## 开发约定

- 客户端 JSON 数据统一存百度网盘 `.db/`：笔记 `.db/笔记/index.json`、知识星球 `.db/知识星球/`、书籍进度 `.db/书籍/book-progress.json`、提醒 `.db/提醒/reminders.json`、鱼池 `.db/鱼池/stocks.json`；旧 `工作台数据/` 与 `*/.jt/` 路径仅作读取兼容迁移；本机只做缓存与离线兜底。
- 客户端无账号体系，百度 OAuth 设备码授权；令牌/配置保存在本机应用数据目录，不写入网盘。
- 配置来源二选一：本机模式（本地 key 配置）或服务端配置模式（从配置中心同步 appKey/secretKey/appName 并缓存本机，离线/服务端不可用时继续使用缓存；配置只下发应用配置，不托管/下发百度 refreshToken，每端仍各自设备码授权保存令牌）。服务端变更 `appName` 会改变网盘根目录 `/apps/<appName>`，客户端必须提示确认后才能切换，不得静默覆盖。
- 分工红线：**服务端只做采集/定时任务与简单计算**；展示类计算在客户端（Rust/JS）完成。客户端行情请求优先放 Rust 侧（避免 WebView CORS/Referer 限制）。
- 服务端（Rust `jt-server`）不引入 open-admin、FastAPI、Web 静态资源、业务数据 API 或网盘文件代理；仅提供需认证的配置中心接口（`/api/v1/config/baidu`、`/api/v1/status`，Bearer 单密码）与提醒定时任务。单密码自动生成于 `/data/server-auth.json`（0600），可 `docker exec workbench jt-server password set <密码>` 或环境变量 `JT_SERVER_PASSWORD` 覆盖；旧公开 `/debug`、`/logs`、`/debug/run` 接口移除。依赖保持精简，配置优先环境变量（其次 `/data/worker-config.json`），日志输出 stdout，单容器单进程运行避免任务重复；客户端配置中心请求放 Rust 侧（避免 WebView CORS 与密码暴露）。
- 服务端不再运行知识星球同步任务；知识星球同步/历史回填/评论补齐全部由客户端手动触发并写百度网盘；旧库 `open-admin.db` 的 `zsxq_*` 导出迁移已由历史 Python worker 完成，Rust 服务直接复用现有网盘数据，不访问旧库。
- 提醒邮件任务只读网盘 `.db/提醒/reminders.json`，不回写网盘；发送状态保存在 `/data/reminder-state.json`。邮件/百度令牌等密钥只放本地 `/data` 或环境变量；`email.proxy` 暂不支持。
- **上传一律支持分片**：客户端大文件上传继续走百度网盘分片上传实现。
- **听书朗读**：客户端听书统一使用 Kokoro v1.1（sherpa-onnx）端侧实时 TTS。Android 由原生前台服务 `TtsService` 调用 `KokoroTtsEngine`（sherpa-onnx JNI）合成章节音频片段并通过 `MediaPlayer` 队列播放（保留通知栏/锁屏/定时关闭/暂停继续/后台播放）；Windows 由 Rust 侧 `tts_kokoro` 模块按句实时合成 WAV，前端用 Web Audio 播放。首次使用按需下载约 370MB 离线语音模型（8 个中文音色共用同一份模型，发布在固定 prerelease `vits-model-v4`）；按句子切块高亮并支持切换音色、音量与定时关闭，不提供独立播放页与语速调整。不使用系统 TTS，也不再包含 MOSS 离线生成、云端预生成音频与预生成任务；历史 `moss-model-*` 与 `vits-model-*` GitHub Release 资产仍按约定保留不删除（`cleanup-releases.yml` 继续保留这两类 tag）。
- **Android R8 混淆红线（曾两次导致听书闪退）**：Release 启用了 R8，任何由 JNI/native 按固定类名、字段名、方法名访问的 Java/Kotlin 类必须在 `client/src-tauri/gen/android/app/proguard-rules.pro` 中显式 `-keep`，否则会正常编译但运行时在加载/推理瞬间闪退。当前听书使用 sherpa-onnx（`com.k2fsa.sherpa.onnx.**` 已 keep）与 `MediaPlayer`；升级 sherpa-onnx JNI 或原生依赖时需检查并补 keep 规则，并用 Release APK 实测相关功能。
- 原生客户端依赖优先选择 star 多、维护活跃的组件；客户端业务数据请求不使用服务端 API（仅可选的配置中心同步经 Rust 侧调用 `/api/v1/config/baidu`、`/api/v1/status`）。
- **编码红线**：改文件一律使用 UTF-8；避免使用会破坏编码的 PowerShell 重定向/读写方式，优先用编辑工具或 Node 脚本。

## 发布与运维

- **发布前 Android 模拟器实测（用户约定，2026-12-25）**：每次发布前必须在本地 Android 模拟器（SDK `/root/android-sdk`，`~/android-sdk/emulator/emulator`，可用 AVD 见 `~/.android/avd/` 如 `jt_e2e`、`music_test`；`adb` 在 `/root/android-sdk/platform-tools/adb`）安装最新 Release APK 并实际跑通变更相关核心路径（启动、网盘/笔记/星球/鱼池等数据加载、听书 Kokoro 实时 TTS 等），确认无闪退/功能异常后才允许打 tag 发布；模拟器测试未通过不得发布。
- **版本发布**：push `vX.Y.Z` tag（或 `workflow_dispatch`）触发 `release.yml` 构建并推送 `jt-server` 的 `:latest` 镜像、创建 GitHub Release；`release.yml` 随后以 `main` 为触发 ref 调用 `clients.yml`（checkout 传入的 tag 代码，`publish=true`）构建客户端安装包、更新签名与 `latest.json` 并附加到该 Release，Rust/Gradle 缓存归属默认分支以便后续发布复用。
- **线上自动更新**：目标机由 Watchtower 监控 `ghcr.io/jiangood/jt_workbench:latest`，约每 5 分钟检查一次；发现新镜像后自动拉取、按 60 秒优雅停止旧容器、启动新容器并清理旧镜像。tag 发布成功后即进入自动部署队列，**不要默认要求手工 `docker compose pull && up -d`**；发布后应监控 Watchtower 日志和线上健康状态（`docker logs workbench` 与 `https://jt.soulsoup.cn/health`）。
- 部署 compose 使用 GHCR 地址 `ghcr.io/jiangood/jt_workbench:latest`；数据卷 `./data:/data`（容器内 `/data`）保存 `worker-config.json`、`baidu-token.json`、`reminder-state.json`、`server-auth.json` 与旧 `open-admin.db`（保留只读）。`docker compose pull && docker compose up -d` 仅作为无 Watchtower 环境或应急恢复的手动方式（包为私有时目标机需先 `docker login ghcr.io`；详见 `deploy/README.md`）。
- Rust 服务直接复用现有 `/data/worker-config.json`、`/data/baidu-token.json`、`/data/reminder-state.json`，文件字段格式保持与历史 Python worker 兼容（便于回滚）；旧 `/data/open-admin.db` 保留只读，不再执行旧库迁移。不要把旧库提前删除。
- 线上服务排查：`docker exec workbench jt-server status`、`docker logs --tail 200 workbench`、`docker exec workbench jt-server run-once reminderScan`、`docker exec workbench jt-server send-test-mail`、`docker exec workbench jt-server password`。
- **禁止直操作生产**：本地不对线上资源做破坏性/变更性写操作；线上功能与配置变更走既定发布流程，由 Watchtower 执行自动更新。**例外**：经用户明确授权，可执行低风险的内容标记类操作（如知识星球帖子打标/清除标识），操作时需确认目标与影响范围。

## 存储位置（用户约定）

- 容器实际只映射 `/root` 目录：持久化的工作文件、缓存、构建产物尽量放在 `/root` 的子目录下，避免依赖 `/tmp` 等临时目录长期保存。
