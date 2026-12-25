# 知识星球同步、回填与风控处理

后台 worker（`python/`）负责定时采集知识星球，客户端（`client/`）在页面中手动触发同步/回填；两端共享百度网盘 `.db/知识星球/` 与 `知识星球图片/` 数据。worker 无 Web 页面、无 API 端口，仅以 `jt-worker` CLI 运行定时任务。

## 定时任务

| 作业 | 调度（Asia/Shanghai） | 说明 |
|---|---|---|
| `zsxqSync` | 每 15 分钟（:00 / :15 / :30 / :45） | 增量同步话题、按批次检测已删除帖子、到期时同步专栏 |
| `zsxqCommentBackfill` | 每 30 分钟（:05 / :35） | 按批次回填历史话题评论与评论图片 |
| `zsxqBackfill` | 每小时 :20 | 历史话题/专栏/图片/附件完整回填；设 `ZSXQ_BACKFILL_ENABLED=false` 可关闭 |
| `reminderScan` | 每 10 分钟 | 提醒邮件扫描（见 `README.md`） |

- 调度器位于 `python/src/jt_workbench/scheduler.py`，各任务共享进程内 `RUN_LOCK`，不会并发抓取；已有同步在运行时后续任务跳过本轮。
- 手动触发：

```bash
jt-worker run-once zsxqSync
jt-worker run-once zsxqCommentBackfill
jt-worker run-once zsxqBackfill
# 等价快捷命令：jt-worker zsxq sync | comments | backfill
jt-worker status
```

## 配置与 Cookie

- 知识星球 Cookie 优先读取百度网盘 `.db/知识星球/config.json`（客户端可更新）；网盘未配置时回退到 worker 配置 `zsxq.cookie`（环境变量 `ZSXQ_COOKIE` 或 `/data/worker-config.json`），并在网盘可写时写入共享配置。
- Cookie 必须包含 `zsxq_access_token`（从浏览器 `api.zsxq.com` 请求头完整 Cookie 中提取），其余 Cookie 字段不发送给星球接口。
- 请求统一使用 App 端 `authorization` token：UA `xiaomiquan/2.83.0 SDK/1.0.0`，带 `x-version: 2.83.0`、`x-request-id` 与按 Cookie 派生固定的 `x-aduid`；不发生成 `x-signature`。
- 未配置 Cookie、或本轮命中风控冷却时，作业直接跳过（日志提示原因），不发起星球请求。

## 同步流程

### 增量同步（`zsxqSync`）

1. 调用 `/v2/groups` 校验 Cookie 并刷新星球列表（名称、星主、成员数等）。
2. 每个星球从最新话题向更早翻页，默认最多 `zsxq.head-pages` 页（每页 20 条）；某页遇到已存在话题后本轮不再继续向更早翻页。
3. 新话题写入 `zsxq_topic`：摘要（`talk.text` 或问答/文章摘要，最长 1900 字）、作者/作者 ID、发帖时间、评论数、点赞数、精华标识 `digested`、类型、问答字段、图片与封面；同时保存 `talk.files` 附件元数据到 `zsxq_file`。
4. 新话题若 `comments_count > 0`，抓取评论（含楼中楼回复与评论图片）并重算 `has_owner_comment`（评论作者与星球星主昵称一致）。
5. 已存在话题：`visible=false`（本机隐藏）直接跳过；若在星球列表中重新出现则清除 `deleted` 标记、补齐缺失的作者字段；接口评论数大于本地时补抓评论。
6. 专栏列表与每个专栏首屏话题默认每 `zsxq.column-sync-interval-hours`（24 小时）同步一次；新专栏话题同样补抓评论。
7. 删除检测：每轮最多检查 `zsxq.delete-check-batch`（默认 5）条未隐藏且未标记删除的话题，优先未检测、最久未检测和较新帖子；调用 `/v2/topics/{id}`，命中 404/1001/1003 或「话题/主题不存在或已删除」时写入 `deleted=true`、`deleted_at`；接口重新返回该帖时清除删除标记。删除标记不改动 `visible`，保留正文/评论/图片/附件。
8. 将本轮有变动的星球导出到网盘共享 JSON，并与网盘已有话题按 `updateTime` 合并（保留更新的一方，不覆盖客户端较新内容）。

### 历史回填（`zsxqBackfill`）

1. 校验 Cookie 并刷新星球列表。
2. 从 `zsxq_sync_state` 中每个星球的话题游标持续向更早翻页，直到空页、末页或游标不再前进；每处理完一页立即提交游标。
3. 已存在话题跳过（顺带恢复被星球重新返回的 `deleted` 状态、补齐缺失作者）；新话题入库并按评论数抓取评论。
4. 刷新专栏列表与各专栏首屏话题，拉取话题详情补齐专栏文章正文（`article_content`，仅允许 HTTPS 的 `articles.zsxq.com`，发生重定向即拒绝）与图片。
5. 图片回填：处理 `image_synced_at` 为空的话题，最多 `zsxq.image-backfill-batch` 条；下载答疑/回答/正文图片到网盘并更新话题 `images`、`cover`。
6. 附件预下载：对尚未落盘的附件，最多 `zsxq.file-backfill-batch` 个换取下载地址并保存到网盘 `知识星球附件/`。
7. 执行一轮评论回填；全流程完成后清零连续风控计数并导出网盘数据。

### 评论回填（`zsxqCommentBackfill`）

- 优先级：`comment_synced_at` 为空的历史话题；无待补抓条目时处理最近话题，批量上限 `zsxq.comment-backfill-batch`（默认 10）。
- 评论接口分页参数为 `count=30`，同时收集 `comments`、`sticky_comments` 与嵌套在顶层评论里的 `replied_comments`，按 `comment_id` 幂等去重，最多翻 30 页；无新增评论或游标不前进时提前停止。
- 评论图片下载为网盘图片文件（路径带 `baidu:` 前缀的 `知识星球图片/<sha1>.<ext>`），写入 `zsxq_comment.images`。
- 评论抓取成功后刷新话题的 `comment_synced_at` 与 `has_owner_comment`。

## 风控与冷却

识别到 `1059`（风控）、`40001` 或 HTTP 429 时：

1. 同一请求换 `x-request-id` 原地重试，重试间隔按 `zsxq.risk-retry-pause-seconds`（默认 3 秒）指数退避并叠加随机抖动；单请求最多 `zsxq.risk-retry-count`（默认 3）次，单个作业累计风控重试上限 20 次。
2. 重试仍失败则中止本轮作业（不继续请求星球接口），记录连续触发次数并进入冷却：
   - 冷却时长 = `zsxq.risk-cooldown-minutes`（默认 240）× 2^(连续第 N 次 - 1)，单次最长 720 分钟；
   - 状态保存在 worker SQLite 的 `zsxq_job_state` 表（`risk_until`、`risk_strikes`），并导出到网盘 `meta.json` 的 `riskUntil`/`riskStrikes` 供客户端展示；
   - 冷却期内所有作业直接跳过，不发请求。
3. 完整跑通一轮（未触发风控）后 `risk_strikes` 清零；已提交的游标与幂等数据保留，冷却结束后从断点继续，不污染已同步数据。

排查与人工重置：

```bash
# 查看 worker 配置与任务状态
docker exec workbench jt-worker status
docker logs --tail 200 workbench

# 清理冷却状态（worker 本地库路径默认 /data/worker.db）
docker exec workbench python -c 'import sqlite3; c=sqlite3.connect("/data/worker.db"); c.execute("DELETE FROM zsxq_job_state WHERE state_key IN (?, ?)", ("risk_until", "risk_strikes")); c.commit()'
```

客户端同时维护自己的风控冷却并在页面提示，客户端同步同样遵循风控退避；更换 Cookie 后请刷新页面以使用新凭据。

## 参数

worker 配置优先读取环境变量，其次 `/data/worker-config.json`：

| 配置键 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `zsxq.cookie` | `ZSXQ_COOKIE` | 空 | 网盘无共享 Cookie 时的兜底 Cookie（必须含 `zsxq_access_token`） |
| `zsxq.head-pages` | `ZSXQ_HEAD_PAGES` | 2 | 增量同步头部翻页数（1～10，每页 20 条） |
| `zsxq.page-pause-seconds` | `ZSXQ_PAGE_PAUSE_SECONDS` | 8 | 翻页间隔秒数（1～120，另加 0～0.2 秒随机抖动） |
| `zsxq.topic-pause-seconds` | `ZSXQ_TOPIC_PAUSE_SECONDS` | 3 | 话题/评论间隔秒数（1～60，另加 0～0.2 秒随机抖动） |
| `zsxq.risk-retry-count` | `ZSXQ_RISK_RETRY_COUNT` | 3 | 单请求命中风控时的原地重试次数 |
| `zsxq.risk-retry-pause-seconds` | `ZSXQ_RISK_RETRY_PAUSE_SECONDS` | 3 | 首次重试等待秒数，之后按 2 倍指数退避 |
| `zsxq.risk-cooldown-minutes` | `ZSXQ_RISK_COOLDOWN_MINUTES` | 240 | 风控冷却基数（分钟），连续触发翻倍，最长 720 |
| `zsxq.comment-backfill-batch` | `ZSXQ_COMMENT_BACKFILL_BATCH` | 10 | 每轮评论回填处理的话题数（0～200，0=关闭） |
| `zsxq.image-backfill-batch` | `ZSXQ_IMAGE_BACKFILL_BATCH` | 10 | 每轮图片回填处理的话题数（0～500，0=关闭） |
| `zsxq.file-backfill-batch` | `ZSXQ_FILE_BACKFILL_BATCH` | 20 | 每轮附件预下载个数（0～500，0=关闭） |
| `zsxq.column-sync-interval-hours` | `ZSXQ_COLUMN_SYNC_INTERVAL_HOURS` | 24 | 增量作业的专栏同步间隔（小时） |
| `zsxq.delete-check-batch` | `ZSXQ_DELETE_CHECK_BATCH` | 5 | 每轮增量同步检测已删除帖子的条数（0～50，0=关闭） |
| `zsxq.backfill-enabled` | `ZSXQ_BACKFILL_ENABLED` | true | 是否启用每小时历史回填作业 |
| `zsxq.backfill-time-budget-seconds` | `ZSXQ_BACKFILL_TIME_BUDGET_SECONDS` | 300 | 单轮历史回填时间预算（30～1800 秒），到时归还锁并把剩余步骤留到下一轮，避免阻塞增量同步 |

## 网盘共享数据

- `.db/知识星球/config.json`：客户端与 worker 共享的知识星球 Cookie（含 `cookie`、`updatedAt`）。
- `.db/知识星球/meta.json`：星球列表、专栏列表、各星球游标、话题数量、同步状态与风控状态（`riskUntil`、`riskStrikes`）。
- `.db/知识星球/topics/<group>.json`：每个星球的话题/评论/附件元数据与图片文件名引用；导出时按 `updateTime` 与网盘已有内容合并。
- `知识星球图片/<sha1>.<ext>`：话题、回答、评论图片，按 URL 的 SHA-1 命名幂等存储。
- `知识星球附件/<file_id>_<文件名>`：附件内容按需预下载到网盘，元数据保存在话题 `files` 中。
- 兼容旧路径 `工作台数据/知识星球/`、`知识星球/.jt/` 作为读取来源，新写入统一落到 `.db/知识星球/`。
- 客户端打开知识星球页时会先从网盘拉取共享配置与已同步数据（离线或失败时回退本机缓存），不会自动向知识星球接口同步新帖；抓取新内容仅在用户点击「同步 / 历史回填 / 单帖同步」时触发，网盘数据也可点击「刷新」手动重拉。客户端本机应用数据目录保留离线缓存与待同步数据。

## 已知限制

- 普通话题摘要最多保存 1900 字，超长正文请到原帖查看；专栏文章正文单独保存。
- worker 的专栏同步每轮只处理专栏列表与首屏话题（每页 20 条），更早的专栏话题由客户端历史回填或单帖同步补齐。
- 已删除或隐藏话题的正文、评论、图片与附件保留在本地/网盘中，仅通过 `deleted`、`visible` 标记区分展示。
- 风控频繁时抓取进度会被冷却拖慢，属于预期的保护行为。
