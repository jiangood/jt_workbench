# 项目约定（jt_workbench）

个人工作台：跨端客户端 `client/`（Tauri 2 + React + Vite，重点支持 Android / Windows）+ 极简后台任务 worker `python/`（无 Web、无 API、无 open-admin 依赖）。客户端以百度网盘为中心，无账号/角色/机构/权限；后台 worker 只运行定时任务并读写百度网盘。

## 布局

- `client/`：跨端客户端（Tauri 2 + React + Vite），页面 `client/src/pages/`，Rust 命令 `client/src-tauri/src/`；已含网盘、笔记、书籍 EPUB/PDF 阅读与听书、音乐曲库/播放/在线下载、知识星球、提醒、鱼池（自选股行情）与离线缓存；桌面端 Tauri Updater 自动更新，Android 应用内下载 APK 并调起系统安装
- `python/`：后台任务 worker（`jt-worker` CLI，依赖 `httpx`、`lunar_python`、`SQLAlchemy`；`src/jt_workbench/` 含配置、模型、调度、CLI 与 `services/`）；定时任务为知识星球同步/评论回填/历史回填与提醒邮件扫描
- `deploy/`：Docker Compose 基座（worker 容器 + Watchtower，无端口、数据卷 `/data`）；仓库根 `Dockerfile` 为 worker 镜像
- `docs/`：项目与同步说明文档（`docs/zsxq-sync.md`、`docs/notes-netdisk.md` 等）
- `tools/`：个人研究/辅助脚本（非主程序）
- `.github/workflows/`：`release.yml`（worker 检查、构建并推送 `ghcr.io/jiangood/jt_workbench:latest` amd64、创建 GitHub Release，并以 `main` 为触发 ref 调度 `clients.yml` 复用缓存）、`clients.yml`（Windows / Android 客户端安装包、更新签名与 `latest.json`）、`cleanup-releases.yml`（每周清理旧 Release，仅保留最新 3 个版本）
- 参考旧项目：`D:\ws\workbench`（只读）

## Git

- 功能性修改和文档修改直接提交并推送到 `main`；**禁止使用 Pull Request / 分支合并流程**（仓库协作以直推 `main` 为准）。
- **提交前本地自检**：
  - worker 变更跑 `cd python && ruff check src tests && pytest -q`
  - 客户端前端变更跑 `cd client && npm ci --registry=https://registry.npmmirror.com && npm run build`
  - 客户端 Rust 变更跑 `cargo test --manifest-path client/src-tauri/Cargo.toml`
  - Android APK / Windows 安装包由 `clients.yml` 构建
- 直推 `main` **不会触发构建或发布**（`release.yml` 仅 `v*` tag push / `workflow_dispatch` 触发；它再以 `main` ref 触发 `clients.yml` 构建设定 tag 的代码）；发布前务必完成本地自检；触发工作流后需主动监控直至完成。
- 版本号同步：发布前执行 `node client/scripts/set-version.mjs X.Y.Z`（同步客户端 package/tauri/cargo/lock、`python/pyproject.toml`、`python/src/jt_workbench/__init__.py`、根 `VERSION`）。

## 开发约定

- 客户端 JSON 数据统一存百度网盘 `.db/`：笔记 `.db/笔记/index.json`、知识星球 `.db/知识星球/`、书籍进度 `.db/书籍/book-progress.json`、提醒 `.db/提醒/reminders.json`、鱼池 `.db/鱼池/stocks.json`；旧 `工作台数据/` 与 `*/.jt/` 路径仅作读取兼容迁移；本机只做缓存与离线兜底。
- 客户端无账号体系，百度 OAuth 设备码授权；令牌/配置保存在本机应用数据目录，不写入网盘。
- 分工红线：**服务端只做采集/定时任务与简单计算**；展示类计算在客户端（Rust/JS）完成。客户端行情请求优先放 Rust 侧（避免 WebView CORS/Referer 限制）。
- worker 不引入 open-admin、FastAPI Web 服务、Web 静态资源或业务 API；依赖保持精简，配置优先环境变量（其次 `/data/worker-config.json`），日志输出 stdout，单容器单进程运行避免任务重复。
- 知识星球定时任务与客户端手动同步共享网盘数据；服务端导出必须保留合并逻辑（按话题更新时间合并，不覆盖客户端更新），继续使用进程内锁与风控冷却（1059/40001 指数退避）。
- 提醒邮件任务只读网盘 `.db/提醒/reminders.json`，不回写网盘；发送状态保存在 `/data/reminder-state.json`。邮件/百度令牌等密钥只放本地 `/data` 或环境变量。
- **上传一律支持分片**：客户端大文件上传继续走百度网盘分片上传实现。
- **听书离线语音**：Android 听书提供两类端侧模型并在前端音色列表可切换：默认 MeloTTS 轻量中英双语 VITS（sherpa-onnx，`vits-melo-tts-zh_en` 单女声 44.1kHz 约 170MB，固定 prerelease `vits-model-v3`）；另含 Kokoro 多音色包（`kokoro-multi-lang-v1_1` 中英双语 24kHz 8 个中文女声/男声，约 370MB，固定 prerelease `vits-model-v4`，前端选择任一 Kokoro 音色时下载，同包内切换音色无需重新下载）。两者均非自回归推理、支持英文单词/缩写自然朗读；模型不随 APK 打包，固定发布在独立 GitHub prerelease（不要随普通版本每次上传，也不要删除 `vits-model-*` 与历史 `moss-model-*`；`cleanup-releases.yml` 需保留这两类 tag），端侧首次使用在专属界面按需从固定 tag（含镜像）下载到应用私有目录并逐文件 SHA-256 校验，下载后完全离线、无联网兜底。更新模型时改 `client/scripts/build-vits-model.mjs` 的 `MODELS`（新模型用新 tag、新音色追加在数组末尾保持前端 value 索引稳定），运行 `node scripts/build-vits-model.mjs`（加 `--meta-only` 可只生成元数据）生成 `TtsModelMeta.kt`，再通过 `publish-vits-model` 手动工作流或 `gh release` 上传对应 tag 的模型资产；升级会自动清理旧版 MOSS/Kokoro v1.0/Piper 模型目录（保留当前 MeloTTS 与 Kokoro v1.1 模型目录）。
- **Android R8 混淆红线（曾两次导致听书闪退）**：Release 启用了 R8，任何由 JNI/native 按固定类名、字段名、方法名访问的 Java/Kotlin 类必须在 `client/src-tauri/gen/android/app/proguard-rules.pro` 中显式 `-keep`，否则会正常编译但运行时在加载/推理瞬间闪退。现有规则：`ai.onnxruntime.**`（ONNX Runtime）与 `com.k2fsa.sherpa.onnx.**`（sherpa-onnx）；新增或升级原生推理/二进制依赖时同步检查 JNI 引用并补 keep 规则，并用 Release APK 实测相关功能，不要只依赖 debug 构建。
- 原生客户端依赖优先选择 star 多、维护活跃的组件；Tauri 客户端不使用服务端 API。
- **编码红线**：改文件一律使用 UTF-8；避免使用会破坏编码的 PowerShell 重定向/读写方式，优先用编辑工具或 Node 脚本。

## 发布与运维

- **发布前 Android 模拟器实测（用户约定，2026-12-25）**：每次发布前必须在本地 Android 模拟器（SDK `/root/android-sdk`，`~/android-sdk/emulator/emulator`，可用 AVD 见 `~/.android/avd/` 如 `jt_e2e`、`music_test`；`adb` 在 `/root/android-sdk/platform-tools/adb`）安装最新 Release APK 并实际跑通变更相关核心路径（启动、网盘/笔记/星球/鱼池等数据加载、听书下载与离线合成等），确认无闪退/功能异常后才允许打 tag 发布；模拟器测试未通过不得发布。
- **版本发布**：push `vX.Y.Z` tag（或 `workflow_dispatch`）触发 `release.yml` 构建并推送 worker `:latest` 镜像、创建 GitHub Release；`release.yml` 随后以 `main` 为触发 ref 调用 `clients.yml`（checkout 传入的 tag 代码，`publish=true`）构建客户端安装包、更新签名与 `latest.json` 并附加到该 Release，Rust/Gradle 缓存归属默认分支以便后续发布复用。
- **线上自动更新**：目标机由 Watchtower 监控 `ghcr.io/jiangood/jt_workbench:latest`，约每 5 分钟检查一次；发现新镜像后自动拉取、按 60 秒优雅停止旧容器、启动新容器并清理旧镜像。tag 发布成功后即进入自动部署队列，**不要默认要求手工 `docker compose pull && up -d`**；发布后应监控 Watchtower 日志和线上健康状态（worker 无 HTTP 端口，可看日志中的启动与任务输出）。
- 部署 compose 使用 GHCR 地址 `ghcr.io/jiangood/jt_workbench:latest`；数据卷 `./data:/data`（容器内 `/data`）保存配置、令牌、worker SQLite 与迁移状态。`docker compose pull && docker compose up -d` 仅作为无 Watchtower 环境或应急恢复的手动方式（包为私有时目标机需先 `docker login ghcr.io`；详见 `deploy/README.md`）。
- 首次切换到 worker 时，容器会自动读取 `/data/open-admin.db` 导入配置/令牌、复制知识星球表并迁移提醒/鱼池数据到网盘；旧数据库保留用于回滚。不要把旧库提前删除。
- 线上 worker 命令排查：`docker exec workbench jt-worker status`、`docker logs --tail 200 workbench`、`docker exec workbench jt-worker migrate`（手动重试迁移）。
- **禁止直操作生产**：本地不对线上资源做破坏性/变更性写操作；线上功能与配置变更走既定发布流程，由 Watchtower 执行自动更新。**例外**：经用户明确授权，可执行低风险的内容标记类操作（如知识星球帖子打标/清除标识），操作时需确认目标与影响范围。

## 存储位置（用户约定）

- 容器实际只映射 `/root` 目录：持久化的工作文件、缓存、构建产物尽量放在 `/root` 的子目录下，避免依赖 `/tmp` 等临时目录长期保存。
