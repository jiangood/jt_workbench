# jt_workbench

个人工作台：基于 [open-admin](https://github.com/jiangood/open-admin) 的 Python 后端应用（后端 `python/`，FastAPI + SQLAlchemy + open-admin-py，默认 SQLite / 可选 MySQL，对象存储走 R2 S3 兼容接口）+ React 前端 `web/`。

- 开发 / 约定：`AGENTS.md`
- 旧系统参考（只读）：`D:\ws\workbench`

## 结构

| 目录 | 说明 |
|------|------|
| `python/` | Python 后端（`open-admin-py`，业务模块、APScheduler 作业、数据迁移脚本） |
| `web/` | 前端（Vite + React 19 + antd 6） |
| `client/` | Windows + Android 统一 Tauri 2 客户端（内嵌前端，接口跨源直连线上） |
| `deploy/` | 部署基座：`docker-compose.yml`（app 服务）与部署说明；Dockerfile 位于仓库根目录 |
| `.github/workflows/` | 发布工作流：`release.yml`（Docker 构建校验 + GHCR 镜像发布 + GitHub Release） |
| `docs/` | 项目与框架文档（`docs/open-admin/` 与业务文档） |

## 本地开发与验证

```bash
# 后端（首次自动建表 + 种子数据；初始管理员密码输出在启动日志）
# 配置读取仓库根目录的 application.yml（与 Java 版同名同键）
cd python && python3 -m venv .venv && . .venv/bin/activate
pip install --no-cache-dir -e '.[dev]'
cd .. && SYS_DATA_DIR=./data uvicorn jt_workbench.main:build_app --factory --host 127.0.0.1 --port 8080

# 前端（另一个终端；Vite 只代理 /api 到 8080）
cd web && npm install && npm run dev   # → http://localhost:7788

# 自检（与发布流程对齐）
cd python && ruff check src tests scripts && pytest -q
cd web && npm ci --registry=https://registry.npmmirror.com && npm run build

# 统一客户端（Windows / Android，详见 client/README.md）
cd client && npm ci && npm run tauri build -- --ci --bundles nsis
cd client && npx tauri android build --ci --apk --target aarch64
```

- 客户端内嵌 `web/dist`，运行时注入 `window.__OPEN_ADMIN_API_BASE__` 指向线上源站；`application-prod.yml` 已开启 `sys.allowed-origins: [https://jt.soulsoup.cn, https://tauri.localhost]` 与跨站 Cookie（`server.servlet.session.cookie.same-site: none`、`secure: true`），与 Java 版一致。
- 发布时 `.github/workflows/clients.yml` 在 `v*` tag 上构建 Windows 安装包与 Android APK，并附加到同一 GitHub Release。

- 配置与 Java 版一致：`application.yml` / `application-prod.yml` 使用同名同键（`sys.*` / `server.*` / `spring.*`），支持环境变量覆盖。默认 SQLite 文件为 `${sys.data-dir}/open-admin.db`（容器内 `/data/open-admin.db`）；MySQL 可通过 `SPRING_DATASOURCE_URL` 或 `spring.datasource.url` 配置（见 `deploy/README.md`）。
- S3（对象存储）不在 compose/代码硬编码，部署后在 Web 管理界面配置；R2 bucket 为 `jt-workbench`（`zll-*` 属于另一个项目，勿混用）。

## 发布与运维

- **最新镜像**：`release.yml` 在 push `v*` tag 且校验通过后构建并仅推送 `:latest` 镜像至 GHCR（仅 amd64）。
- **版本发布与自动部署**：`release.yml` 在 push `vX.Y.Z` tag（或手动指定 tag）时创建 GitHub Release；线上目标机的 Watchtower 约每 5 分钟检查一次 `:latest`，发现新镜像后自动拉取并重建应用容器。手动 `docker compose pull && docker compose up -d` 仅用于无 Watchtower 环境或应急恢复（详见 `deploy/README.md`）。
- **禁止直操作生产**：本地不对线上资源做写操作；线上变更走既定发布流程।
