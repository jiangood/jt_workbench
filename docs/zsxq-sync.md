# 知识星球同步、回填与网盘数据

知识星球的同步、历史回填、单帖同步与评论补齐全部由客户端（`client/`）在页面中手动触发，并直接读写百度网盘 `.db/知识星球/` 与 `知识星球图片/` 数据。后台服务（`rust/` 的 `jt-server`）不再运行任何知识星球定时同步任务，仅保留提醒邮件扫描与服务端配置中心。

## 服务端职责

- 定时任务只有 `reminderScan`（每 10 分钟）：读取网盘 `.db/提醒/reminders.json` 并发送提醒邮件，详见 `README.md`。
- 知识星球相关的服务端同步/回填代码（`zsxqSync`、`zsxqCommentBackfill`、`zsxqBackfill`、`jt-worker zsxq ...` 命令、调试 HTTP 的 `/debug/zsxq/check` 与 `/debug/reset-risk` 接口及相关 `ZSXQ_*` 调优参数）已移除。
- 旧库 `open-admin.db` 的 `zsxq_*` 数据导出迁移已由历史 Python worker 完成；Rust `jt-server` 直接复用现有网盘 `.db/知识星球/` 数据，不再访问旧 SQLite 或知识星球接口。

## 客户端同步

- 打开知识星球页时先从网盘拉取共享配置与已同步数据（离线或失败时回退本机缓存），不会自动向知识星球接口同步新帖。
- 抓取新内容仅在用户点击「同步 / 历史回填 / 单帖同步」时触发，网盘数据也可点击「刷新」手动重拉。
- 客户端使用知识星球凭据（`config.json` 的 `token` 字段，兼容旧 `cookie` 字段中的 `zsxq_access_token`；输入完整 Cookie 或 Token 均可）直连 `api.zsxq.com`。普通 `/v2` 接口（星球/话题/评论/专栏）按网页端真实请求发送：`Cookie: abtest_env=product; zsxq_access_token=<token>` + `x-timestamp` / `x-signature`（`SHA1(完整 URL + 空格 + 秒级时间戳 + 空格 + x-request-id)`）+ 浏览器页面请求头（Chrome 158 UA，`x-version=2.102.0`，`x-aduid` 为持久随机设备标识）；`/v3` 接口使用 `x-version=3.28.0`；仅附件 `/v2/files/{id}/download_url` 使用 App `authorization` token（`xiaomiquan/2.83.0 SDK/1.0.0`）。客户端维护自己的风控冷却并在页面提示，同步遵循风控退避；更换 Token 后请刷新页面以使用新凭据。
- 支持 Windows 桌面端微信扫码登录（`zsxq_qr_login`，Android 端不提供扫码登录，仅保留手动粘贴 Token）：点击后弹出内嵌 Tauri WebView 子窗口加载微信 `https://open.weixin.qq.com/connect/qrconnect` 页面（appid `wxa8d63c1238079ec4`，`redirect_uri=https://wx.zsxq.com/load`），拦截跳转 `https://wx.zsxq.com/load?code=...&state=...` 取得授权 code 后，在 Rust 侧按网页端同款加密协议调用 `POST /v3/access_tokens`（RSA PKCS#1 v1.5 加密临时 AES Key（`x-key`）+ `x-iv` + AES-128-CBC 加密请求/响应体），从 `Set-Cookie` 读取 `zsxq_access_token` 并保存（同时写入百度网盘 `config.json`）；手动粘贴 Token 方式继续保留。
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
