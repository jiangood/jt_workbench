# jt_workbench

个人工作台：**跨端客户端 `client/`（Tauri 2 + React + Vite，支持 Windows / Android）+ 极简后台任务 worker `python/`**。

客户端完全以百度网盘为中心，无账号/角色/机构/权限体系、无自建服务端 API；笔记、书籍、音乐、知识星球、提醒、鱼池等用户数据统一保存在百度网盘，本机保留缓存。后台 worker 仅负责定时任务（知识星球同步/回填、提醒邮件）并直接读写百度网盘，不再包含 Web 页面、业务 API 和 open-admin 依赖。

- 开发 / 约定：`AGENTS.md`

## 结构

| 目录 | 说明 |
|------|------|
| `client/` | 跨端客户端（Tauri 2 + React + Vite）：笔记、书籍 EPUB/PDF 阅读、听书、音乐曲库与播放、知识星球、提醒、鱼池（自选股行情）、网盘管理与离线缓存；桌面端/Android 应用内更新 |
| `python/` | 后台任务 worker（`jt-worker` CLI + 容器）：知识星球定时同步/评论回填/历史回填、提醒邮件扫描；无 Web、无 API、无端口 |
| `deploy/` | Docker Compose 部署基座（worker + Watchtower）；Dockerfile 位于仓库根目录 |
| `docs/` | 业务与同步说明文档 |
| `tools/` | 个人研究/辅助脚本（非主程序） |
| `.github/workflows/` | `release.yml`（worker 检查、Docker 构建与 `:latest` 推送 GHCR、GitHub Release）、`clients.yml`（Windows / Android 客户端安装包与更新清单）、`cleanup-releases.yml`（清理旧 Release） |

## 客户端（client/）

```bash
cd client
npm ci --registry=https://registry.npmmirror.com
npm run build                       # 构建前端
cargo test --manifest-path src-tauri/Cargo.toml   # Rust 单元测试
npm run tauri build -- --debug --no-bundle        # 本地调试构建
```

- 百度网盘配置、令牌保存在本机应用数据目录；设置页填写 AppKey / SecretKey 后使用设备码授权。
- 应用内更新下载统一走 Rust 侧加速：自动并发探测 GitHub 直连与镜像源（gh-proxy / ghfast / ghproxy.net / moeyy 等），按可用源分片并发下载（Android 6 连接、桌面 8 连接，失败自动切换源并续传）；下载后 Android 按 Release `.sha256` 校验，桌面端按 Tauri Updater 签名校验后再安装。
- 用户数据位置：
  - 统一 JSON 数据目录：`.db/`（`笔记/index.json`、`书籍/book-progress.json`、`提醒/reminders.json`、`鱼池/stocks.json`、`知识星球/config.json`、`知识星球/meta.json`、`知识星球/topics/<group>.json`）
  - 内容目录：笔记 `笔记/`、书籍 `书籍/` 与 `书籍/已读完/`、音乐 `音乐/`、知识星球图片 `知识星球图片/`
- 鱼池行情由客户端 Rust 侧请求新浪/腾讯接口解析（避免 WebView CORS/Referer 限制），交易时段自动刷新；支持标签筛选、信号、编辑/停用/删除与 CSV 导出。

## 后台 worker（python/）

```bash
cd python && python3 -m venv .venv && . .venv/bin/activate
pip install --no-cache-dir -e '.[dev]'
ruff check src tests && pytest -q

# 本地运行（数据目录默认 /data）
SYS_DATA_DIR=./data jt-worker status
SYS_DATA_DIR=./data jt-worker auth          # 百度设备码授权（新部署需要；旧库可自动导入令牌）
SYS_DATA_DIR=./data jt-worker run           # 常驻调度
SYS_DATA_DIR=./data jt-worker run-once zsxqSync
SYS_DATA_DIR=./data jt-worker zsxq backfill
SYS_DATA_DIR=./data jt-worker migrate       # 从旧 open-admin.db 迁移数据到网盘
```

### 定时任务

| 任务 | 调度（Asia/Shanghai） | 说明 |
|------|------------------------|------|
| `zsxqSync` | 每 15 分钟（:00 / :15 / :30 / :45） | 增量同步最新话题、检测已知帖删除状态，按 24h 间隔同步专栏 |
| `zsxqCommentBackfill` | 每 30 分钟（:05 / :35） | 历史评论、楼中楼与评论图片回填 |
| `zsxqBackfill` | 每小时 :20 | 历史话题/专栏/图片/附件完整回填（可设 `ZSXQ_BACKFILL_ENABLED=false` 关闭） |
| `reminderScan` | 每 10 分钟 | 读取网盘 `.db/提醒/reminders.json`，按提醒时刻通过 SMTP 发送邮件 |

- 知识星球 Cookie 优先读取网盘 `.db/知识星球/config.json`（客户端可修改），同步/回填结果合并导出到 `.db/知识星球/` 与 `知识星球图片/`；共享进程内锁与风控冷却。
- 提醒任务只读网盘 sidecar、不回写；已发送状态保存在 `/data/reminder-state.json`，避免重复发送。
- 首次启动若 `/data/open-admin.db` 存在，会自动从旧库导入配置/百度令牌、复制知识星球表，并把旧 `reminder` / `stock_watch` 数据合并迁移到网盘 `.db/提醒/reminders.json` 与 `.db/鱼池/stocks.json`；旧库保持只读，可回滚。笔记/知识星球/书籍进度/音乐由旧后端或客户端直接维护在网盘。
- 调试 HTTP（默认监听 `0.0.0.0:8080`，`DEBUG_HTTP_PORT=0` 可关闭）：`GET /health`、`GET /debug`（配置/百度/迁移/知识星球状态与最近任务记录）、`GET /logs?limit=200`（内存日志）；`POST /debug/run?job=zsxqSync`、`POST /debug/zsxq/check`、`POST /debug/reset-risk` 需携带 `token`（默认 `jt-workbench-debug`，可用 `DEBUG_HTTP_TOKEN` 覆盖）。

### 配置（环境变量优先，其次 `/data/worker-config.json`）

- 百度：`BAIDU_APP_KEY` / `BAIDU_SECRET_KEY` / `BAIDU_APP_NAME` / `BAIDU_CACHE_MAX_MB`，兼容旧 `SYS_FILE_BAIDU_*`；令牌保存在 `/data/baidu-token.json`（或 `BAIDU_ACCESS_TOKEN` / `BAIDU_REFRESH_TOKEN`）。
- 邮件：`SMTP_HOST` / `SMTP_PORT` / `SMTP_USERNAME` / `SMTP_PASSWORD` / `SMTP_FROM_NAME` / `SMTP_TO` / `SMTP_SSL` / `SMTP_STARTTLS`；未配置 `SMTP_HOST` 时使用 `EMAIL_PROVIDER`（qq/exmail/163/126/outlook/gmail/aliyun）及 `email.username/password/default-to`（可从旧库自动导入）。
- 知识星球：`ZSXQ_COOKIE` 可作兜底，其余批次/间隔/冷却参数可用 `ZSXQ_HEAD_PAGES`、`ZSXQ_COMMENT_BACKFILL_BATCH`、`ZSXQ_DELETE_CHECK_BATCH` 等环境变量覆盖。
- 数据目录：`SYS_DATA_DIR`（默认 `/data`）；旧库路径 `LEGACY_DB_PATH`（默认 `${SYS_DATA_DIR}/open-admin.db`）；worker 本地库 `WORKER_DB_PATH`（默认 `${SYS_DATA_DIR}/worker.db`）。

## 发布与运维

- **版本号同步**：每次发布新版本时执行 `node client/scripts/set-version.mjs X.Y.Z`，同步 `client/package.json`、`client/src-tauri` 配置、`python/pyproject.toml`、`python/src/jt_workbench/__init__.py` 与根 `VERSION`。
- `release.yml`：push `vX.Y.Z` tag 时运行 worker 检查并构建推送 `ghcr.io/jiangood/jt_workbench:latest`（amd64），同时创建 GitHub Release。
- `clients.yml`：由 `release.yml` 在发布 tag 时以 `main` ref 触发（checkout 指定 tag 代码、`publish=true`），构建 Windows NSIS 安装包与 Android APK、更新签名和 `latest.json`，附加到同一 GitHub Release；手动 `workflow_dispatch` 时可按需指定 `version` / `ref` / `publish`。
- 线上由 Watchtower 监控 `:latest` 自动更新 worker 容器；容器无端口，数据卷 `./data:/data`。详见 `deploy/README.md`。
- **禁止直操作生产**：线上变更走发布流程；不得直接修改线上数据库/网盘数据（经明确授权的低风险内容标记除外）。
