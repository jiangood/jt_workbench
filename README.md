# jt_workbench

个人工作台：基于 [open-admin](https://github.com/jiangood/open-admin) 的 Python 后端应用（后端 `python/`，FastAPI + SQLAlchemy + open-admin-py，默认 SQLite / 可选 MySQL，对象存储走 R2 S3 兼容接口）+ React 前端 `web/`。

- 开发 / 约定：`AGENTS.md`
- 旧系统参考（只读）：`D:\ws\workbench`

## 结构

| 目录 | 说明 |
|------|------|
| `python/` | Python 后端（`open-admin-py`，业务模块、APScheduler 作业、数据迁移脚本） |
| `resources/` | 非代码资源：业务菜单 `menu-jt.yml`、部署配置 `application.yml` / `application-prod.yml` |
| `web/` | 前端（Vite + React 19 + antd 6） |
| `android/` | Android 原生客户端（Kotlin + Jetpack Compose，无 WebView；Markdown 用 Markwon，EPUB 解析用 jsoup） |
| `windows/` | Windows 原生客户端（C# / .NET Framework 4.8 WinForms，无 WebView；EPUB 用 VersOne.Epub + HtmlRenderer.WinForms，Markdown 用 Markdig） |
| `client/` | 跨端客户端（Tauri 2 + React + Vite，当前重点支持 Android / Windows；无服务端、无账号体系，数据以百度网盘为中心，已包含网盘、笔记、书籍 EPUB/PDF 阅读、提醒、音乐曲库与播放） |
| `deploy/` | 部署基座：`docker-compose.yml`（app 服务）与部署说明；Dockerfile 位于仓库根目录 |
| `.github/workflows/` | 发布工作流：`release.yml`（Docker 构建校验 + GHCR 镜像发布 + GitHub Release）、`clients.yml`（跨端客户端 Windows / Android 安装包） |
| `docs/` | 项目与框架文档（`docs/open-admin/` 与业务文档） |

## 本地开发与验证

```bash
# 后端（首次自动建表 + 种子数据；初始管理员密码输出在启动日志）
# 读取 resources/application.yml / resources/application-prod.yml（只写覆盖项，其余沿用框架默认）
cd python && python3 -m venv .venv && . .venv/bin/activate
pip install --no-cache-dir -e '.[dev]'
cd .. && SYS_DATA_DIR=./data uvicorn jt_workbench.main:build_app --factory --host 127.0.0.1 --port 8080

# 前端（另一个终端；Vite 只代理 /api 到 8080）
cd web && npm install && npm run dev   # → http://localhost:7788

# 自检（与发布流程对齐）
cd python && ruff check src tests scripts && pytest -q
cd web && npm ci --registry=https://registry.npmmirror.com && npm run build

# 原生客户端（Windows C# WinForms + Android Kotlin Compose）
./scripts/test.sh                 # Core 单元测试 + WinForms 编译 + Android 单元测试
./scripts/build.sh                # Windows 安装包 + Android APK + SHA256SUMS.txt
```

- 原生客户端直连 `https://jt.soulsoup.cn`，登录后使用 remember-me 会话令牌（180 天滑动续期）：Windows 用 DPAPI 加密保存 `%LOCALAPPDATA%\JtWorkbench\session.dat`，Android 用 Android Keystore 加密保存；默认接口地址可用 `JT_API_BASE` / `-PjtApiBase` 覆盖。
- 文件访问尽量直连百度网盘：后端只签发短期票据（`/api/storage/baidu/token`、`/api/storage/baidu/ticket`、`/api/storage/baidu/upload/prepare|complete`）并校验权限/路径沙箱；Android/Windows 客户端优先用票据直连网盘下载（支持 Range 续传）和分片上传，失败回退后端代理；Web 端因浏览器限制继续走后端代理。书籍阅读进度以网盘侧车 `书籍/.jt/book-progress.json` 为准（`BookProgress` 表仅作镜像兜底）。
- 笔记同步到百度网盘 `笔记/` 目录（`<目录>/<标题>-<id>.md` + `.jt/index.json`），应用启动/笔记与目录变更后自动导出，手动 `POST /api/note/netdisk/sync`；`note.encrypt-password`（系统参数 → 笔记）配置后网盘正文文件使用该密码加密（详见 `docs/notes-netdisk.md`）。Android/Windows 客户端已内置 SQLite 本地笔记缓存/索引：优先从网盘索引与 Markdown 同步，支持本地搜索与离线打开；笔记写操作优先直写网盘（个人使用无并发合并，最后写入为准），失败回退后端 API。
- 音乐：Web 端已移除音乐页面，音频与歌词文件在网盘「音乐」目录维护；跨端客户端（`client/`，重点支持 Android / Windows）在「音乐」页直接读取 `/apps/<产品名称>/音乐` 曲库，未缓存歌曲优先在线流式播放（`jtaudio` 按 Range 透传百度网盘，1MB 分段），同时后台缓存曲库音频与同名 `.lrc` 歌词到应用数据目录 `music/`（容量上限 2GB，超出按最久未用自动清理，并支持统计与一键清理），支持搜索、迷你播放条（可关闭停止）、全屏播放页、播放队列、上一首/下一首、随机播放、顺序/列表循环/单曲循环、倍速、睡眠定时、歌词滚动与点击跳转；并在客户端在线自动搜索并保存 LRC 歌词（LRCLIB 优先、网易云兜底）、自动匹配曲目信息写入音频文件自身标签（不再使用 `.meta.json`）与 `.lrc`，并支持在音乐页手动编辑音频文件自身标签（歌名/歌手/专辑）；Android 客户端接入原生前台播放服务、通知栏/锁屏媒体控制与 WakeLock。旧 Android 客户端继续使用 Media3 + 前台服务提供锁屏/通知栏播放；Windows 不再内置旧独立播放功能，`音乐` 目录同样可在网盘管理中操作。
- 发布时 `.github/workflows/clients.yml` 在 `v*` tag 上构建 Windows NSIS 安装包与 Android APK，生成更新签名与 `latest.json` 并附加到同一 GitHub Release；跨端客户端桌面端通过 Tauri Updater 自动检查并安装更新，Android 客户端内下载 APK 并通过 `tauri-plugin-android-installer` 调起系统安装程序覆盖升级（首次需允许「安装未知应用」）。

- 配置：`resources/application.yml` / `resources/application-prod.yml` 只写需要覆盖框架默认值的项（未配置项沿用 open-admin-py 默认值），支持环境变量覆盖。默认 SQLite 文件为 `${sys.data-dir}/open-admin.db`（容器内 `/data/open-admin.db`）；MySQL 可通过 `DATABASE_URL` 或 `database.url` 配置（见 `deploy/README.md`）。
- S3（对象存储）不在 compose/代码硬编码，部署后在 Web 管理界面配置；R2 bucket 为 `jt-workbench`（`zll-*` 属于另一个项目，勿混用）。

## 发布与运维

- **最新镜像**：`release.yml` 在 push `v*` tag 且校验通过后构建并仅推送 `:latest` 镜像至 GHCR（仅 amd64）。
- **版本发布与自动部署**：`release.yml` 在 push `vX.Y.Z` tag（或手动指定 tag）时创建 GitHub Release；线上目标机的 Watchtower 约每 5 分钟检查一次 `:latest`，发现新镜像后自动拉取并重建应用容器。手动 `docker compose pull && docker compose up -d` 仅用于无 Watchtower 环境或应急恢复（详见 `deploy/README.md`）。
- **禁止直操作生产**：本地不对线上资源做写操作；线上变更走既定发布流程।
