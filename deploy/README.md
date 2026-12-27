# 部署

## 后台服务（Docker Compose）

`release.yml` 在 push `vX.Y.Z` tag（或手动指定 tag）时运行 Rust 检查、构建并推送 `:latest` 镜像至 GitHub Container Registry（GHCR），并创建 GitHub Release。镜像地址为 `ghcr.io/jiangood/jt_workbench`（仅 amd64），**本地不 docker build**。

- 容器运行 `jt-server run`（Rust 单进程）：提醒邮件定时扫描（每 10 分钟，Asia/Shanghai）+ 服务端配置中心 HTTP API。
- 监听容器 `8080`（compose 映射 `8906:8080`，线上由 Caddy 反代 `https://jt.soulsoup.cn`）；无业务数据 API、不代理网盘文件；客户端业务数据仍直连百度网盘。
- 数据卷 `./data:/data` 保存配置/百度令牌、提醒发送状态、服务端访问密码；用户数据（笔记/星球/提醒/鱼池等）在百度网盘。
- 保持单副本运行，避免定时任务重复执行。
- Watchtower 监控 `:latest` 自动重建容器；发布后查看 `docker logs workbench` 确认启动与任务日志。

### HTTP 接口

| 路径 | 鉴权 | 说明 |
|------|------|------|
| `GET /`、`GET /health`、`GET /healthz` | 无 | 存活检查（兼容旧监控字段） |
| `GET /api/v1/config/baidu` | Bearer 访问密码 | 下发百度应用配置（AppKey / SecretKey / 产品名称，不含百度令牌） |
| `GET /api/v1/status` | Bearer 访问密码 | 配置/百度授权/提醒任务状态 |

- 旧 Python worker 的公开 `/debug`、`/logs`、`POST /debug/run` 调试接口已移除（不再暴露运行状态与日志）。
- **访问密码**：首次启动自动生成到 `/data/server-auth.json`（0600）；客户端设置里只需填写该密码（服务端地址默认 `https://jt.soulsoup.cn`）。查看/修改：
  ```bash
  docker exec workbench jt-server password            # 查看当前密码
  docker exec workbench jt-server password set <密码> # 设置简单密码
  docker exec workbench jt-server password reset      # 重置为随机密码
  ```
  可选环境变量 `JT_SERVER_PASSWORD` 优先于文件（修改后重启/重建容器生效）。

## 从 Python worker 升级

镜像名与数据卷都不变（`ghcr.io/jiangood/jt_workbench:latest` + `./data:/data`），Watchtower 自动拉取新镜像后即可完成升级，**无需调整 compose**：

- Rust 服务直接复用现有 `/data/worker-config.json`、`/data/baidu-token.json`、`/data/reminder-state.json`，文件格式保持兼容；不要求重跑迁移。
- `/data/open-admin.db` 保持只读不动，不再执行旧库迁移（此前 Python worker 已完成配置/令牌/星球数据迁移）。
- 首次启动会生成 `/data/server-auth.json`，之后在客户端「设置 → 百度网盘 → 配置来源」填写访问密码即可从配置中心同步应用配置。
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

升级前建议保留旧镜像标签（例如 `docker tag $(docker inspect --format '{{.Image}}' workbench) jt-workbench:rollback`）。Rust 服务读写 `worker-config.json`、`baidu-token.json`、`reminder-state.json` 时保持旧 Python worker 的字段格式，回滚旧镜像后仍可继续使用；`server-auth.json` 为新增文件，旧 worker 会忽略。旧 `open-admin.db` 不删除。
