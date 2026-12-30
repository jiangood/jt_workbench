# 部署

## 后台服务（Docker Compose）

`release.yml` 在 push `vX.Y.Z` tag（或手动指定 tag）时运行 Rust 检查、构建并推送 `:latest` 镜像至 GitHub Container Registry（GHCR），并创建 GitHub Release。镜像地址为 `ghcr.io/jiangood/jt_workbench`（仅 amd64），**本地不 docker build**。

- 容器运行 `jt-server run`：提醒邮件定时扫描（每 10 分钟，Asia/Shanghai）+ 服务端配置中心 HTTP API + 音乐搜索/下载 API + Android APK 托管（公开下载与鉴权上传）。
- 镜像内置 [go-music-dl](https://github.com/guohuiyuan/go-music-dl) CLI/Web 二进制，`jt-server` 启动时在同一容器内回环端口 `18082` 自动拉起并监督重启，数据存放在 `./data/music-dl`（容器内 `/data/music-dl`），作为 `gomusicdl` 音乐来源；可用 `JT_GO_MUSIC_DL_URL` 改接外部 go-music-dl 地址、`JT_GO_MUSIC_DL_EMBED=0` 关闭内置启动、`JT_GO_MUSIC_DL_SOURCES` 限定上游平台。
- 监听容器 `8080`（compose 映射 `8906:8080`，线上由 Caddy 反代 `https://jt.soulsoup.cn`）；无业务数据 API、不代理网盘文件；客户端业务数据仍直连百度网盘。
- 数据卷 `./data:/data` 保存配置/百度令牌、提醒发送状态与 Android APK（`/data/apps/android/`，仅保留最新版本）；用户数据（笔记/星球/提醒/鱼池等）在百度网盘。
- 保持单副本运行，避免定时任务重复执行。
- Watchtower 监控 `:latest` 自动重建容器；发布后查看 `docker logs workbench` 确认启动与任务日志。

### HTTP 接口

| 路径 | 鉴权 | 说明 |
|------|------|------|
| `GET /`、`GET /health`、`GET /healthz` | 无 | 存活检查（兼容旧监控字段） |
| `GET /api/v1/config/baidu` | Bearer 访问密码 | 下发百度应用配置（AppKey / SecretKey / 产品名称，不含百度令牌） |
| `GET /api/v1/status` | Bearer 访问密码 | 配置/百度授权/提醒任务状态 |
| `PUT /api/v1/apps/android?version=X.Y.Z[&notes=...][&sha256=...]` | 无（暂为公开接口） | 请求体为 APK 原始字节流：发布并更新最新 Android 版本（上传新版本时自动清理旧 APK，仅保留最新版本，禁止回退到更低版本） |
| `GET /api/v1/apps/android` | 无（暂为公开接口） | 查看当前 Android APK 发布信息 |
| `GET /downloads/android/latest.json` | 无 | 公开的 Android 更新元数据（版本、说明、大小、SHA256、下载路径） |
| `GET /downloads/android/latest.apk` | 无 | 公开下载最新 APK，支持 HTTP Range（分片/断点续传） |

- 旧 Python worker 的公开 `/debug`、`/logs`、`POST /debug/run` 调试接口已移除（不再暴露运行状态与日志）。
- **访问密码（只支持环境变量）**：固定读取容器环境变量 **`pwd`**（小写，避免与系统自带的 `PWD` 冲突）。`docker-compose.yml` 已预留 `pwd: ${pwd:-}`，在 `deploy/.env` 中写 `pwd=你的密码`，或在 compose 的 `environment` 里直接设置 `pwd: "你的密码"` 后重建容器即可。
  - 未设置 `pwd` 时，`/api/v1/*` 接口返回 503（配置中心保持锁定），`/health` 等探活仍可用。
  - 客户端设置里只需填写同一个密码（服务端地址默认 `https://jt.soulsoup.cn`），不再需要账号或额外 token。

### Android APK 发布

- 客户端「设置 → 关于与更新 → 更新来源」可切换 Android 更新来源：关闭时走 GitHub Releases（镜像加速），开启后从服务端地址检查并下载 APK（自动使用「服务端地址」配置，默认 `https://jt.soulsoup.cn`）。
- 发布 tag 时 `clients.yml` 会自动上传 APK 到自建服务端；可选 Variables `JT_SERVER_URL`（默认 `https://jt.soulsoup.cn`）。APK 上传/下载接口目前为公开接口，无需密码。
- 手动发布：
  ```bash
  curl -X PUT --data-binary @jt-workbench-2.25.0-android-arm64.apk \
    "https://jt.soulsoup.cn/api/v1/apps/android?version=2.25.0"
  curl -sS https://jt.soulsoup.cn/downloads/android/latest.json
  ```
- 公开上传接口意味着任何能访问服务端的人都能发布更高版本 APK；后续需要时再恢复 Bearer 鉴权。
- APK 与 `latest.json` 保存在 `/data/apps/android/`，随 `/data` 卷持久化；上传会校验 ZIP 文件头与可选 `sha256`，并清理只保留最新 3 个 APK。

## 从 Python worker 升级

镜像名与数据卷都不变（`ghcr.io/jiangood/jt_workbench:latest` + `./data:/data`），Watchtower 自动拉取新镜像后即可完成升级，**无需调整 compose**：

- Rust 服务直接复用现有 `/data/worker-config.json`、`/data/baidu-token.json`、`/data/reminder-state.json`，文件格式保持兼容；不要求重跑迁移。
- `/data/open-admin.db` 保持只读不动，不再执行旧库迁移（此前 Python worker 已完成配置/令牌/星球数据迁移）。
- 在 `deploy/.env` 或 compose 中设置环境变量 `pwd` 后重建/更新容器；客户端「设置 → 百度网盘 → 配置来源」填写该密码即可从配置中心同步应用配置。
- 操作命令由 `jt-worker` 改为 `jt-server`：
  ```bash
  docker exec workbench jt-server status
  docker exec workbench jt-server run-once reminderScan
  docker exec workbench jt-server send-test-mail
  docker exec workbench jt-server auth            # 百度设备码授权
  docker exec workbench jt-server config show
  docker exec workbench jt-server config set-baidu --app-key <key> --secret-key <secret> --app-name 个人工作台
  ```

### 配置

环境变量（`docker-compose.yml` 中按需填写，也可直接使用现有 `/data/worker-config.json`）：

- 百度网盘：`SYS_FILE_BAIDU_APP_KEY`、`SYS_FILE_BAIDU_SECRET_KEY`、`SYS_FILE_BAIDU_APP_NAME`（默认 `个人工作台`），兼容 `BAIDU_*`；令牌保存在 `/data/baidu-token.json`（也兼容 `BAIDU_ACCESS_TOKEN` / `BAIDU_REFRESH_TOKEN` / `BAIDU_TOKEN_EXPIRES_AT`）。新部署可执行 `docker exec -it workbench jt-server auth` 设备码授权。
- 邮件：`SMTP_HOST`、`SMTP_PORT`、`SMTP_USERNAME`、`SMTP_PASSWORD`、`SMTP_FROM_NAME`、`SMTP_TO`、`SMTP_SSL`、`SMTP_STARTTLS`；未配置 `SMTP_HOST` 时使用 `EMAIL_PROVIDER`（qq/exmail/163/126/outlook/gmail/aliyun）及 `email.username/password/default-to`。`email.proxy` 暂不支持。
- 客户端配置中心模式：只下发百度应用配置并缓存在客户端；每台客户端的百度授权令牌仍只存本机，服务端不可用时客户端继续使用缓存配置运行。

## 线上自动更新（Watchtower）

线上目标机运行 Watchtower，监控 `ghcr.io/jiangood/jt_workbench:latest`：

- 约每 5 分钟检查一次新镜像；发现后自动拉取、发送 `SIGTERM`（最多等待 60 秒优雅停止）并重建容器，随后清理旧镜像。
- 更新成功后删除旧镜像；tag 发布成功即进入自动部署队列，通常无需手工执行 compose 更新。
- 发布后必须查看 `docker logs --tail 200 workbench`，确认启动、配置中心与定时任务日志正常。

只读排查命令（在线上 compose 项目目录执行）：

```bash
docker compose ps
docker compose logs --tail 100 watchtower
docker compose logs --tail 100 workbench
curl -sS https://jt.soulsoup.cn/health
```

## 手动更新（备用）

无 Watchtower 的环境或应急恢复时，可手动拉取并重建；包为私有（默认）时目标机需先登录 GHCR：

```bash
docker login ghcr.io -u <GitHub 用户名> -p <带 read:packages 的 PAT>
cd deploy
docker compose pull && docker compose up -d
```

## 回滚

升级前建议保留旧镜像标签（例如 `docker tag $(docker inspect --format '{{.Image}}' workbench) jt-workbench:rollback`）。Rust 服务读写 `worker-config.json`、`baidu-token.json`、`reminder-state.json` 时保持旧 Python worker 的字段格式，回滚旧镜像后仍可继续使用。旧 `open-admin.db` 不删除。
