# 部署

## 后台任务 worker（Docker Compose）

`release.yml` 在 push `vX.Y.Z` tag（或手动指定 tag）时检查 worker、构建并推送 `:latest` 镜像至 GitHub Container Registry（GHCR），并创建 GitHub Release。镜像地址为 `ghcr.io/jiangood/jt_workbench`（仅 amd64），无端口、无 Web/API；**本地不 docker build**。

- 容器只运行 `jt-worker run`：知识星球同步/评论回填/历史回填 + 提醒邮件扫描。
- 数据卷 `./data:/data` 保存 worker SQLite、配置/令牌、提醒发送状态与迁移标记；用户数据（笔记/星球/提醒/鱼池等）在百度网盘。
- 保持单副本运行，避免定时任务重复执行。
- Watchtower 监控 `:latest` 自动重建容器；发布后查看 `docker logs workbench` 确认启动与任务日志。
- 调试 HTTP 默认监听容器 `8080`（compose 映射 `8906:8080`，`DEBUG_HTTP_PORT=0` 可关闭）：`/health`、`/debug`、`/logs`；`POST /debug/run?job=zsxqSync`、`POST /debug/zsxq/check`、`POST /debug/reset-risk` 需带 token（默认 `jt-workbench-debug`，`DEBUG_HTTP_TOKEN` 可覆盖）。

## 首次从旧 Python 后端（open-admin）切换到 worker

旧容器使用同一个镜像名 `ghcr.io/jiangood/jt_workbench:latest` 与同一个数据卷 `./data:/data`（旧 SQLite 为 `/data/open-admin.db`）。新镜像启动后会自动迁移：

1. 只读旧库 `sys_config`，导入百度配置/令牌、邮件配置、知识星球参数到 `/data/worker-config.json`、`/data/baidu-token.json`；
2. 复制 `zsxq_*` 表到 `/data/worker.db`，并把旧 `reminder`、`stock_watch` 合并迁移到网盘 `.db/提醒/reminders.json`、`.db/鱼池/stocks.json`；
3. 将知识星球数据导出到网盘 `.db/知识星球/`，并写入共享 Cookie（若旧配置有 `zsxq.cookie`）。

迁移是幂等的，失败项下次启动/手动执行 `migrate` 会重试；旧库不删除，便于回滚。

```bash
# 查看状态与迁移结果
docker exec workbench jt-worker status
docker exec workbench jt-worker migrate
# 手动执行任务
docker exec workbench jt-worker run-once zsxqSync
docker exec workbench jt-worker zsxq backfill
docker exec workbench jt-worker run-once reminderScan
```

### 配置

环境变量（`docker-compose.yml` 中按需填写，也可在旧库导入后留空）：

- 百度网盘：`SYS_FILE_BAIDU_APP_KEY`、`SYS_FILE_BAIDU_SECRET_KEY`、`SYS_FILE_BAIDU_APP_NAME`（默认 `个人工作台`），兼容 `BAIDU_*`；新部署无旧库时可先 `docker exec -it workbench jt-worker auth` 设备码授权。
- 邮件：`SMTP_HOST`、`SMTP_PORT`、`SMTP_USERNAME`、`SMTP_PASSWORD`、`SMTP_FROM_NAME`、`SMTP_TO`、`SMTP_SSL`、`SMTP_STARTTLS`；或使用旧库导入的 `email.provider` 等配置。
- 知识星球：优先读取网盘 `.db/知识星球/config.json` 的 Cookie（客户端可更新）；`ZSXQ_BACKFILL_ENABLED=false` 可关闭每小时历史回填，其余参数可用 `ZSXQ_*` 环境变量覆盖。

## 线上自动更新（Watchtower）

线上目标机运行 Watchtower，监控 `ghcr.io/jiangood/jt_workbench:latest`：

- 约每 5 分钟检查一次新镜像；发现后自动拉取、发送 `SIGTERM`（最多等待 60 秒优雅停止）并重建容器，随后清理旧镜像。
- 更新成功后删除旧镜像；tag 发布成功即进入自动部署队列，通常无需手工执行 compose 更新。
- 发布后必须查看 `docker logs --tail 200 workbench`，确认 worker 启动、迁移结果与定时任务运行正常。

只读排查命令（在线上 compose 项目目录执行）：

```bash
docker compose ps
docker compose logs --tail 100 watchtower
docker compose logs --tail 100 workbench
```

## 手动更新（备用）

无 Watchtower 的环境或应急恢复时，可手动拉取并重建；包为私有（默认）时目标机需先登录 GHCR：

```bash
docker login ghcr.io -u <GitHub 用户名> -p <带 read:packages 的 PAT>
cd deploy
docker compose pull && docker compose up -d
```

## 回滚

旧镜像/旧数据库均未删除时：保留 `deploy/data/open-admin.db` 与旧镜像（例如 `docker tag $(docker inspect --format '{{.Image}}' workbench) jt-workbench:rollback`），必要时恢复旧 compose/旧镜像后重新启动，并恢复旧数据目录备份。迁移过程不会删除旧库和旧配置；网盘写入的 `.db/提醒/reminders.json`、`.db/鱼池/stocks.json` 与 `.db/知识星球/` 为新增/合并数据。
