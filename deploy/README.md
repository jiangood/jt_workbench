# 部署

## Python 后端（open-admin-py，Docker Compose）

`release.yml` 在 push `vX.Y.Z` tag（或手动指定 tag）时执行 Docker 多阶段构建（Node 构建前端 + Python 运行后端），仅推送 `:latest` 镜像至 GitHub Container Registry（GHCR），并创建 GitHub Release。镜像地址为 `ghcr.io/jiangood/jt_workbench`（仅 amd64），**本地不 docker build**。

- 应用容器监听 `8080`，同时托管前端 SPA 与 `/api/**` 接口（前端 dist 位于镜像 `/app/static`）
- 数据库默认 SQLite：文件位于数据卷 `/data/open-admin.db`（宿主机 `deploy/data/`）
- 需要 MySQL 时设置 `SPRING_DATASOURCE_URL=mysql+pymysql://用户:密码@host:3306/jt_workbench?charset=utf8mb4`（或在 `application.yml` 配置 `spring.datasource.url`）
- 对象存储（R2/S3）：Python 后端与 Java 使用完全相同的配置键与环境变量名：`application.yml` 中 `sys.file.store-type` / `sys.file.s3.*`，或环境变量 `SYS_FILE_STORE_TYPE`、`SYS_FILE_S3_ENDPOINT`、`SYS_FILE_S3_REGION`、`SYS_FILE_S3_ACCESS_KEY`、`SYS_FILE_S3_SECRET_KEY`、`SYS_FILE_S3_BUCKET_NAME`、`SYS_FILE_S3_PATH_STYLE_ACCESS`；从 Java compose 切换时对象存储环境变量可原样保留
- 调度器（APScheduler）为进程内调度，保持单 worker（uvicorn 默认单进程）；不要用多 worker 运行，否则定时任务会重复执行
- 内嵌客户端跨源：`application-prod.yml` 已配置 `sys.allowed-origins: [https://jt.soulsoup.cn, https://tauri.localhost]` 与 `server.servlet.session.cookie.same-site: none`（自动 `Secure`）

## 从 Java/H2 迁移到 Python（首次切换）

旧版本数据在 H2 文件库（容器内 `/data`，宿主机 `deploy/data/`；按线上 `db_path` 可能是 `./data/jt-workbench.mv.db` 或 `./data/db/jt-workbench.mv.db`）。切换步骤：

1. 备份旧数据目录 `deploy/data/`（至少保留 `jt-workbench.mv.db` 与旧镜像 digest，例如 `docker tag $(docker inspect --format '{{.Image}}' workbench) jt-workbench:rollback-java`，便于回滚）
2. **先停 Watchtower**（防止 `:latest` 更新后按旧环境变量/旧配置自动重建）：`docker compose stop watchtower`；再停旧 app：`docker compose stop app`（停止写入后再导出最终 H2 快照，避免迁移遗漏增量）
3. 在宿主机（或有 Python 环境处）导出并迁移数据到 `./data/open-admin.db`：
   ```bash
   # 需要 java 与 H2 jar；脚本自动用 CSVWRITE 导出并导入 SQLite
   python3 python/scripts/migrate_h2.py \
     --h2-db ./data/jt-workbench \
     --h2-jar /opt/h2/h2-2.4.240.jar \
     --target-url sqlite:///$PWD/data/open-admin.db
   ```
   （旧的 H2 文件在 `./data/` 根目录时 `--h2-db ./data/jt-workbench`；若文件在 `./data/db/jt-workbench` 请按实际路径调整）
4. 推送新 `v*` tag 等待 release workflow 推送 `:latest` 后，在线上 `docker compose pull app && docker compose up -d --force-recreate app`（使用新环境变量和新 SQLite 卷）
5. 验证登录、书籍/笔记/鱼池/知识星球、EPUB 与 R2 附件预览下载、定时任务；确认无误后 `docker compose start watchtower`
6. 回滚方案：保留旧镜像（`jt-workbench:rollback-java`）、旧 compose 与 `jt-workbench.mv.db`，必要时恢复后重新启动旧镜像

> 注意：Python 后端不再支持 H2；`sys_session`（旧 Tomcat 内存会话）不迁移，用户需重新登录。文件对象 key 保持不变，本地/S3 文件无需搬移。

## 线上自动更新（Watchtower）

线上目标机运行 Watchtower，监控 `ghcr.io/jiangood/jt_workbench:latest`：

- 约每 5 分钟检查一次新镜像。
- 发现新镜像后自动拉取，向旧应用容器发送 `SIGTERM`，等待最多 60 秒优雅停止，再启动新容器。
- 更新成功后删除旧镜像；因此 tag 发布成功即进入自动部署队列，通常无需手工执行 compose 更新。
- 发布后必须监控 Watchtower/应用日志，并验证公开接口直至返回 200；构建成功不代表容器一定启动成功。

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

## 验证

```bash
curl -s http://localhost:8080/api/public/site-info
```

## 数据恢复

数据恢复按实际环境执行（SQLite `deploy/data/open-admin.db` 或 MySQL 备份）；建议在升级前自行备份数据目录/数据库。
