# 知识星球同步、回填与网盘数据

知识星球的同步、历史回填、单帖同步与评论补齐全部由客户端（`client/`）在页面中手动触发，并直接读写百度网盘 `.db/知识星球/` 与 `知识星球图片/` 数据。后台 worker（`python/`）不再运行任何知识星球定时同步任务，仅保留提醒邮件扫描与首次旧库迁移。

## 服务端职责

- 定时任务只有 `reminderScan`（每 10 分钟）：读取网盘 `.db/提醒/reminders.json` 并发送提醒邮件，详见 `README.md`。
- 知识星球相关的服务端同步/回填代码（`zsxqSync`、`zsxqCommentBackfill`、`zsxqBackfill`、`jt-worker zsxq ...` 命令、调试 HTTP 的 `/debug/zsxq/check` 与 `/debug/reset-risk` 接口及相关 `ZSXQ_*` 调优参数）已移除。
- 首次启动且 `/data/open-admin.db` 存在时，迁移仍会把旧库 `zsxq_*` 表数据一次性导出到网盘 `.db/知识星球/`（合并逻辑按 `updateTime` 保留较新内容，不覆盖客户端更新），并在旧配置含 `zsxq.cookie`（或设置 `ZSXQ_COOKIE`）时写入共享 Cookie。迁移完成后 worker 不再访问知识星球接口。

## 客户端同步

- 打开知识星球页时先从网盘拉取共享配置与已同步数据（离线或失败时回退本机缓存），不会自动向知识星球接口同步新帖。
- 抓取新内容仅在用户点击「同步 / 历史回填 / 单帖同步」时触发，网盘数据也可点击「刷新」手动重拉。
- 客户端使用知识星球凭据（`config.json` 的 `token` 字段，兼容旧 `cookie` 字段中的 `zsxq_access_token`；输入完整 Cookie 或 Token 均可）直连 `api.zsxq.com`。普通接口（星球/话题/评论/专栏）按网页端真实请求发送：`Cookie: abtest_env=product; zsxq_access_token=<token>` + `x-timestamp` / `x-signature`（`SHA1(完整 URL + 空格 + 秒级时间戳 + 空格 + x-request-id)`）+ 浏览器页面请求头，`x-version=2.102.0`；仅附件 `/v2/files/{id}/download_url` 使用 App `authorization` token（`xiaomiquan/2.83.0 SDK/1.0.0`）。客户端维护自己的风控冷却并在页面提示，同步遵循风控退避；更换 Token 后请刷新页面以使用新凭据。
- **历史回填任务中心（仅桌面端）**：知识星球页的「历史回填」按钮会创建「知识星球历史回填」任务并跳转到「任务」页；也可在任务页手动添加。任务队列与日志保存在本机 `%APPDATA%\com.jt.workbench\tasks\tasks.json`，实时显示回填进度与日志；支持取消、删除与「继续任务」（失败 / 取消 / 风控冷却 / 客户端退出后从已保存游标恢复）。回填任务使用本机串行任务队列，无法与页面手动同步同时运行。

## 网盘共享数据

- `.db/知识星球/config.json`：共享的知识星球 Token（含 `token`、`updatedAt`；兼容旧 `cookie` 字段）。
- `.db/知识星球/meta.json`：星球列表、专栏列表、话题数量、同步状态与风控状态（`riskUntil`、`riskStrikes`）。
- `.db/知识星球/topics/<group>.json`：每个星球的话题/评论/附件元数据与图片文件名引用；合并导出时按 `updateTime` 保留较新内容。
- `知识星球图片/<sha1>.<ext>`：话题、回答、评论图片，按 URL 的 SHA-1 命名幂等存储。
- `知识星球附件/<file_id>_<文件名>`：附件内容与元数据。
- 兼容旧路径 `工作台数据/知识星球/`、`知识星球/.jt/` 作为读取来源，新写入统一落到 `.db/知识星球/`。

## 已知限制

- 普通话题摘要最多保存 1900 字，超长正文请到原帖查看；专栏文章正文单独保存。
- 已删除或隐藏话题的正文、评论、图片与附件保留在本地/网盘中，仅通过 `deleted`、`visible` 标记区分展示。
