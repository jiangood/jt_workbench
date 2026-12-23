# 项目约定（jt_workbench）

个人工作台，基于 [open-admin](https://github.com/jiangood/open-admin) 的业务项目（Python 后端 `open-admin-py` + 前端 React/antd）。

## 布局

- `python/`：后端（FastAPI + SQLAlchemy + `open-admin-py`；`src/jt_workbench/` 业务模块/服务/路由/作业，`scripts/migrate_h2.py` 旧 H2 数据迁移）
- `resources/`：非代码资源（`menu-jt.yml` 菜单权限，`application.yml` / `application-prod.yml` 部署配置）
- `web/`：前端（Vite + React 19 + antd 6，`@jiangood/open-admin`/vite-plugin；页面 `web/src/pages/`）
- `android/`：Android 原生客户端（Kotlin + Jetpack Compose，无 WebView；Markwon + jsoup；Keystore 加密持久化长期登录令牌）
- `windows/`：Windows 原生客户端（C# WinForms .NET Framework 4.8；Core `net48;net8.0` + xUnit；VersOne.Epub + HtmlRenderer.WinForms + Markdig；DPAPI 持久化长期登录令牌）
- `client/`：跨端客户端（Tauri 2 + React + Vite，当前重点支持 Android / Windows；无服务端、无账号/角色/机构/权限，数据以百度网盘为中心；已含网盘、笔记、书籍 EPUB/PDF 阅读、音乐曲库（缓存/歌词/播放）与离线缓存；桌面端内置 Tauri Updater 自动更新，Android 应用内下载 APK 并通过 `tauri-plugin-android-installer` 调起系统安装）
- `deploy/`：Docker Compose 基座（`docker-compose.yml`、`README.md`）；仓库根 `Dockerfile` 为多阶段构建（Vite 构建前端 + Python 运行后端）
- `docs/`：项目文档与框架文档（`docs/open-admin/`、`docs/zsxq-sync.md`）
- `.github/workflows/`：`release.yml`（Docker 多阶段构建：前端构建 + Python 后端依赖安装；触发：push `v*` tag / `workflow_dispatch`，仅推送 `:latest` 至 GitHub Container Registry amd64，并创建 GitHub Release）、`clients.yml`（Windows / Android 安装包、更新签名与 `latest.json` 清单）、`cleanup-releases.yml`（每周定时清理旧 GitHub Release 与 tag，仅保留最新 3 个版本）
- R2 bucket 为 `jt-workbench`（`zll-*` 属于另一个项目，勿混用）
- 参考旧项目：`D:\ws\workbench`（只读）

## Git

- 功能性修改和文档修改直接提交并推送到 `main`；**禁止使用 Pull Request / 分支合并流程**（仓库协作以直推 `main` 为准）。
- 该约定也应在 GitHub 仓库设置中强制执行（具体菜单/控件名称以 GitHub 当前界面为准）：建议通过分支保护规则或仓库规则集限制 `main` 仅允许授权主体直推，并按团队策略关闭或限制 Pull Request 合并入口/权限。
- **提交前本地自检**：按改动范围运行对应检查/测试——后端变更跑 `cd python && ruff check src tests scripts && pytest -q`，前端变更跑 `cd web && npm ci --registry=https://registry.npmmirror.com && npm run build`（与发布工作流对齐）；原生客户端变更跑 `./scripts/test.sh`（Windows Core 测试 + WinForms 编译 + Android 单元测试），打包用 `./scripts/build-windows.sh` / `./scripts/build-android.sh`。仓库提供 `.githooks/pre-commit` 提示，可执行 `git config core.hooksPath .githooks` 启用。
- 直推 `main` **不会触发构建或发布**（`release.yml` 仅 `v*` tag push / `workflow_dispatch` 触发）；提交前务必完成本地自检。若手动触发或 tag 触发了工作流，需主动监控直至完成。

## 开发约定

- 遵循 open-admin Python 后端规范：`APIRouter` 挂载 `/api` 前缀、`ok/err` 响应壳、`Depends(require_perm("xxx:read"))`；模型继承 `Base` + `AuditMixin`；API 权限码定义在 `resources/menu-jt.yml`（业务项目迁移指南见 `docs/open-admin/migrate-business-to-python.md`）。
- 配置：`resources/application.yml` / `resources/application-prod.yml` 只写覆盖项，其余沿用 open-admin-py 默认值（`OPEN_ADMIN_PROFILE=prod` 激活 prod profile，环境变量优先级最高）。数据库默认 SQLite（`${sys.data-dir}/open-admin.db`），可用 `database.url` / `DATABASE_URL` 切换 MySQL。
- 对象存储：通过框架 `open_admin.core.files` 访问 R2（S3 兼容，`sys.file.store-type: S3` 或 `SYS_FILE_STORE_TYPE=S3`，`sys.file.s3.*` / `SYS_FILE_S3_*`）；存量对象 key 保持不变。
- 调度：APScheduler + `@register_job`（框架定时任务页管理），作业实现位于 `python/src/jt_workbench/jobs.py`；单 worker 运行避免重复触发。
- 分工红线：**服务端只做简单计算与展示**；浏览器承担展示类计算（DOMPurify / JSZip / lunar 等）。
- **上传一律支持分片**：大文件走框架 SysFile 分片上传；新增上传入口保持一致。
- 原生客户端依赖优先选择 star 多、维护活跃的组件；Android 不使用 WebView（Compose + Markwon + jsoup），Windows 不使用 WebView/WebBrowser 运行时（WinForms + HtmlRenderer.WinForms）。
- 长期登录：后端 `remember-me-days: 180`（滑动续期）+ `maximum-sessions: 50`；原生端持久化 `JSESSIONID` 令牌，不要改成浏览器 Cookie 过期语义。
- 前端与样式遵循现有页面/组件模式与框架约定；低频配置收进弹窗、删除类操作收进「更多」下拉，高频只读操作留页面。
- **编码红线**：改文件一律使用 UTF-8；避免使用会破坏编码的 PowerShell 重定向/读写方式，优先用编辑工具或 Node 脚本。

## 发布与运维

- **版本号同步**：每次发布新版本时，必须同步修改 `python/pyproject.toml`（及 `python/src/jt_workbench/__init__.py`）、前端 `web/package.json` 的 `version`，确保前后端版本号一致，并将其作为发布前检查项（`client/scripts/set-version.mjs` 同步更新）。
- `latest` 镜像：当前 **push 到 `main` 不会自动构建/推送镜像**。`release.yml` 在 push `v*` tag（或手动 `workflow_dispatch`）时执行 Docker 构建（内含前端构建与 Python 后端安装），仅推送 `:latest` 至 GitHub Container Registry（GHCR，仅 amd64，`provenance: false`）。
- 版本发布：`release.yml` 在 push `vX.Y.Z` tag（或手动指定 tag）时构建并创建 GitHub Release；不推送版本或 `sha-*` 镜像标签。
- **线上自动更新**：目标机由 Watchtower 监控 `ghcr.io/jiangood/jt_workbench:latest`，约每 5 分钟检查一次；发现新镜像后自动拉取、按 60 秒优雅停止旧容器、启动新容器并清理旧镜像。tag 发布成功后即进入自动部署队列，**不要默认要求手工 `docker compose pull && up -d`**；发布后应监控 Watchtower 日志和线上健康状态直至恢复。
- 部署 compose 使用 GHCR 地址 `ghcr.io/jiangood/jt_workbench:latest`；`docker compose pull && docker compose up -d` 仅作为无 Watchtower 环境或应急恢复的手动方式（包为私有时目标机需先 `docker login ghcr.io`；详见 `deploy/README.md`）。
- **禁止直操作生产**：本地不对线上资源做破坏性/变更性写操作；线上功能与配置变更走既定发布流程，由 Watchtower 执行自动更新。**例外**：经用户明确授权，可执行低风险的内容标记类操作（如知识星球帖子打标/清除标识），操作时需确认目标与影响范围。

## 存储位置（用户约定）

- 容器实际只映射 `/root` 目录：持久化的工作文件、缓存、构建产物尽量放在 `/root` 的子目录下，避免依赖 `/tmp` 等临时目录长期保存。
