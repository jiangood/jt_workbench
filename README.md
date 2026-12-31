# jt_workbench

个人工作台：**跨端客户端 `client/`（Tauri 2 + React + Vite，支持 Windows / Android）+ Rust 后台服务 `rust/`**。

客户端以百度网盘为中心，无账号/角色/机构/权限体系；笔记、书籍、音乐、知识星球、提醒、鱼池等用户数据统一保存在百度网盘，本机保留缓存。客户端可完全脱离服务端运行（本机配置百度 AppKey/SecretKey），也可选用服务端配置中心同步百度应用配置（单密码 Bearer 鉴权，仅下发应用配置、不托管百度授权令牌）。后台服务同时负责提醒邮件定时扫描与知识星球定时增量同步（与客户端共用 `jt-zsxq` 核心）；无业务数据 API、不代理网盘文件；客户端也可手动触发知识星球同步/历史回填。音乐搜索/下载/发现由客户端直连 HK0 公开接口，不依赖服务端。

- 开发 / 约定：`AGENTS.md`

## 结构

| 目录 | 说明 |
|------|------|
| `client/` | 跨端客户端（Tauri 2 + React + Vite）：笔记、书籍 EPUB/PDF 阅读、听书、音乐曲库/播放/在线音乐/发现、知识星球、提醒、鱼池（自选股行情）、网盘管理与离线缓存；桌面端/Android 应用内更新 |
| `rust/` | Rust 后台服务（`jt-server` CLI + 容器）：提醒邮件扫描 + 知识星球定时同步 + 认证配置中心 API + Android APK 托管；共享 crate `jt-baidu`（与客户端共用百度认证/错误处理）、`jt-reminder`（提醒规则/农历/HTML）、`jt-zsxq`（知识星球同步核心） |
| `deploy/` | Docker Compose 部署基座（`jt-server` 容器 + Watchtower）；Dockerfile 位于仓库根目录 |
| `docs/` | 业务与同步说明文档 |
| `tools/` | 个人研究/辅助脚本（非主程序） |
| `.github/workflows/` | `release.yml`（Rust 服务检查、Docker 构建与 `:latest` 推送 GHCR、GitHub Release）、`clients.yml`（Windows / Android 客户端安装包与更新清单）、`cleanup-releases.yml`（清理旧 Release） |

## 客户端（client/）

```bash
cd client
npm ci --registry=https://registry.npmmirror.com
npm run build                       # 构建前端
cargo test --manifest-path src-tauri/Cargo.toml   # Rust 单元测试
npm run tauri build -- --debug --no-bundle        # 本地调试构建
```

- 百度网盘配置、令牌保存在本机应用数据目录；设置页可选择「本机配置」（填写 AppKey / SecretKey）或「服务端配置」（填服务端地址与访问密码，从配置中心同步并缓存 AppKey / SecretKey / 产品名称；百度令牌仍在本机授权保存）；两种模式都可独立完成设备码授权，服务端不可用时客户端继续使用缓存配置运行。
- 版本检查并发请求 GitHub 直连与镜像，全部失败时回退正常直连重试；应用内更新下载统一走 Rust 侧加速：自动并发探测 GitHub 直连与镜像源（gh-proxy / ghfast / ghproxy.net / moeyy 等），按可用源分片并发下载（Android 6 连接、桌面 8 连接，失败自动切换源并续传），分片或探测失败时回退普通单连接下载并优先 GitHub 直连；下载后 Android 按 Release `.sha256` 校验，桌面端按 Tauri Updater 签名校验后再安装。Android 可在「设置 → 关于与更新 → 更新来源」切换 GitHub / 国内服务器（`https://jt.soulsoup.cn/downloads/android/latest.json` 与 `latest.apk`，支持 Range 分片下载与 SHA256 校验）。
- 用户数据位置：
  - 统一 JSON 数据目录：`.db/`（`笔记/index.json`、`书籍/book-progress.json`、`提醒/reminders.json`、`鱼池/stocks.json`、`知识星球/config.json`、`知识星球/meta.json`、`知识星球/topics/<group>/<YYYY-MM>.json`）
  - 内容目录：笔记 `笔记/`、书籍 `书籍/` 与 `书籍/已读完/`、音乐 `音乐/`、知识星球图片 `知识星球图片/`
- 鱼池行情由客户端 Rust 侧请求新浪/腾讯接口解析（避免 WebView CORS/Referer 限制），交易时段自动刷新；支持标签筛选、信号、编辑/停用/删除与 CSV 导出。

## 后台服务（rust/）

```bash
cd rust
cargo test --workspace --locked

# 本地运行（数据目录默认 /data 或 SYS_DATA_DIR）
SYS_DATA_DIR=./data cargo run -p jt-server -- status
SYS_DATA_DIR=./data cargo run -p jt-server -- auth          # 百度设备码授权
SYS_DATA_DIR=./data cargo run -p jt-server -- run           # 常驻：提醒任务 + 配置中心 HTTP(8080)
SYS_DATA_DIR=./data cargo run -p jt-server -- run-once reminderScan
SYS_DATA_DIR=./data cargo run -p jt-server -- run-once zsxqSync
```

### 定时任务与配置中心

| 能力 | 说明 |
|------|------|
| `reminderScan` | 每 10 分钟（Asia/Shanghai）：读取网盘 `.db/提醒/reminders.json`，按提醒时刻通过 SMTP 发送邮件；只读网盘、不回写，发送状态保存在 `/data/reminder-state.json` |
| `zsxqSync` | 默认每 30 分钟（`JT_ZSXQ_SYNC_MINUTES` 可调，`0` 关闭）：使用网盘 `.db/知识星球/config.json` 的共享 Token 增量同步话题/评论/专栏并回写网盘 `.db/知识星球/` 与 `知识星球图片/`；遵循 `meta.json` 风控冷却，本地缓存位于 `/data/zsxq-cache/`；不执行历史回填 |
| 配置中心 API | 容器内 `8080`（线上 Caddy 反代 `https://jt.soulsoup.cn`）：`GET /api/v1/config/baidu`、`GET /api/v1/status` 需 `Authorization: Bearer <访问密码>`；公开 `/`、`/health`、`/healthz` 探活、`/api/v1/apps/android`（上传/查看，暂不鉴权）、`/downloads/android/latest.json` 与 `/downloads/android/latest.apk`（支持 Range） |
| Android APK 托管 | APK 与 `latest.json` 保存在 `/data/apps/android/`，上传新版本时自动清理旧 APK（仅保留最新版本）；`clients.yml` 发布 tag 时自动上传（可选 `vars.JT_SERVER_URL`），客户端设置页可切换更新来源 |
| 共享 crate | `jt-baidu` 被客户端 `src-tauri` 复用（认证/令牌刷新/设备码/错误分类/stat/read 等）；`jt-reminder` 承载提醒解析、重复规则、农历匹配与邮件 HTML；`jt-zsxq` 被客户端与服务端共用（接口鉴权/限流风控/话题评论合并/网盘按月布局/增量与回填同步） |

- 知识星球同步核心在共享 crate `jt-zsxq`：服务端默认每 30 分钟增量同步并回写百度网盘 `.db/知识星球/` 与 `知识星球图片/`；客户端仍可手动同步/历史回填/单帖同步，历史回填与评论补齐只在客户端运行。
- 音乐功能已从服务端移除（无音乐 API、musicdl/Python 依赖）：客户端 Rust 侧直连 HK0 免费无损接口完成搜索、解析、下载；在线音乐页签支持本地下载与上传保存到网盘，搜索框支持粘贴网易云歌曲/歌单分享链接（歌单可批量下载，网易云链接强制匹配无损完整版并过滤试听），发现页签随机推荐网盘中还没有的歌曲。
- 配置优先环境变量，其次 `/data/worker-config.json`；百度令牌 `/data/baidu-token.json`；配置中心访问密码只读取容器环境变量 **`pwd`**（小写，未设置时配置中心接口返回 503；APK 公开接口不受影响），客户端只需填写同一密码。
- 升级自旧 Python worker 时直接复用 `/data` 下的 `worker-config.json`、`baidu-token.json`、`reminder-state.json`，无需迁移；旧 `/data/open-admin.db` 保留不动；详见 `deploy/README.md`。
- 调试观测（旧 `/debug`、`/logs` 公开接口已移除）：使用 `docker logs` 与 `jt-server status` / `run-once` / `send-test-mail`。

## 发布与运维

- **版本号同步**：每次发布新版本时执行 `node client/scripts/set-version.mjs X.Y.Z`，同步 `client/package.json`、`client/src-tauri` 配置、`rust/Cargo.toml`、`rust/Cargo.lock` 与根 `VERSION`。
- `release.yml`：push `vX.Y.Z` tag 时运行 Rust 服务检查并构建推送 `ghcr.io/jiangood/jt_workbench:latest`（amd64），同时创建 GitHub Release。
- `clients.yml`：由 `release.yml` 在发布 tag 时以 `main` ref 触发（checkout 指定 tag 代码、`publish=true`），构建 Windows NSIS 安装包与 Android APK、更新签名和 `latest.json`，附加到同一 GitHub Release；手动 `workflow_dispatch` 时可按需指定 `version` / `ref` / `publish`。
- 线上由 Watchtower 监控 `:latest` 自动更新容器；服务仅监听容器内 8080（Caddy 反代 `https://jt.soulsoup.cn`），数据卷 `./data:/data`。详见 `deploy/README.md`。
- **禁止直操作生产**：线上变更走发布流程；不得直接修改线上数据库/网盘数据（经明确授权的低风险内容标记除外）。
