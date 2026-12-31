# 知识星球同步、回填与网盘数据

知识星球的同步核心已抽到共享 crate `rust/crates/jt-zsxq`，客户端（`client/`）与服务端（`rust/` 的 `jt-server`）共用同一套接口请求、限流风控、合并与网盘布局逻辑。服务端默认每 30 分钟执行一轮增量同步并回写百度网盘 `.db/知识星球/` 与 `知识星球图片/`；客户端仍可手动触发增量同步、单帖同步、历史回填与评论补齐。

## 服务端职责

- 定时任务：`reminderScan`（每 10 分钟，读取网盘 `.db/提醒/reminders.json` 发送提醒邮件）与 `zsxqSync`（默认每 30 分钟，`JT_ZSXQ_SYNC_MINUTES` 可调、`0` 关闭；`jt-server run-once zsxqSync` 可手动执行一轮）。
- `zsxqSync` 只做增量同步（最新话题、评论与每日一次的专栏增量），不执行历史回填/评论补齐；本地缓存落在 `/data/zsxq-cache/`，每轮开始时先拉取网盘共享的 Token、`meta.json` 与变化月份，结束时上传变化月份与图片；遵循 `meta.json` 中的风控冷却（`riskUntil`/`riskStrikes`），冷却中跳过。
- 旧库 `open-admin.db` 的 `zsxq_*` 数据导出迁移已由历史 Python worker 完成；Rust `jt-server` 直接复用现有网盘 `.db/知识星球/` 数据，不访问旧 SQLite。

## 客户端同步

- 打开知识星球页时先从网盘拉取共享配置与已同步数据（离线或失败时回退本机缓存），不会自动向知识星球接口同步新帖；服务端定时同步的结果通过网盘共享，客户端打开或点击「刷新」即可拉到。
- 抓取新内容仅在用户点击「同步 / 历史回填 / 单帖同步」时触发，网盘数据也可点击「刷新」手动重拉；同步/回填过程中每处理完一个话题立即落盘并更新元数据（一个话题保存一次），中途取消或触发风控不会丢失已完成的话题。
- 客户端与服务端都使用知识星球凭据（`config.json` 的 `token` 字段，兼容旧 `cookie` 字段中的 `zsxq_access_token`；输入完整 Cookie 或 Token 均可）直连 `api.zsxq.com`。普通接口（星球/话题/评论/专栏/附件）统一采用 App 端鉴权：`authorization: <token>` + `x-version=2.83.0` + 固定 `x-aduid`（由 Token 派生）+ `xiaomiquan/2.83.0 SDK/1.0.0` 请求头，不发送网页 Cookie 或签名。客户端维护自己的风控冷却并在页面提示，同步遵循风控退避；更换 Token 后请刷新页面以使用新凭据。
- 支持 Windows 桌面端微信扫码登录（`zsxq_qr_login`，Android 端不提供扫码登录，仅保留手动粘贴 Token）：点击后弹出内嵌 Tauri WebView 子窗口加载微信 `https://open.weixin.qq.com/connect/qrconnect` 页面（appid `wxa8d63c1238079ec4`，`redirect_uri=https://wx.zsxq.com/load`），拦截跳转 `https://wx.zsxq.com/load?code=...&state=...` 取得授权 code 后，在 Rust 侧按网页端同款加密协议调用 `POST /v3/access_tokens`（RSA PKCS#1 v1.5 加密临时 AES Key（`x-key`）+ `x-iv` + AES-128-CBC 加密请求/响应体），从 `Set-Cookie` 读取 `zsxq_access_token` 并保存（同时写入百度网盘 `config.json`）；手动粘贴 Token 方式继续保留。
- **历史回填任务中心（仅桌面端）**（历史回填只由客户端执行）：知识星球页的「历史回填」按钮会创建「知识星球历史回填」任务并跳转到「任务」页；也可在任务页手动添加。任务队列与日志保存在本机 `%APPDATA%\com.jt.workbench\tasks\tasks.json`，实时显示回填进度与日志；支持取消、删除与「继续任务」（失败 / 取消 / 风控冷却 / 客户端退出后从已保存游标恢复）。回填任务使用本机串行任务队列，无法与页面手动同步同时运行。

## 网盘共享数据

- `.db/知识星球/config.json`：共享的知识星球 Token（含 `token`、`updatedAt`；兼容旧 `cookie` 字段）。
- `.db/知识星球/meta.json`：星球列表、专栏列表、话题数量、同步状态与风控状态（`riskUntil`、`riskStrikes`），以及按星球/月份的话题文件清单 `topicFiles`（`sha1`、`size`）与布局版本 `topicLayoutVersion`。
- `.db/知识星球/topics/<group>/<YYYY-MM>.json`：每个星球按话题创建时间月份分桶保存的话题/评论/附件元数据与图片文件名引用；合并时按 `updateTime` 保留较新内容。客户端打开页面时只下载清单中变化的月份，同步时只上传有变化的月份。
- 本机缓存：`zsxq/topics/<group>/<YYYY-MM>.json`、`zsxq/index/<group>/<YYYY-MM>.json`（轻量列表索引）、`zsxq/search/<group>/<YYYY-MM>.json`（搜索文本索引，按需加载）、`zsxq/topic-files.json`（本机月份文件校验清单）。旧版 `topics/<group>.json` 与 `index/<group>.json` 首次读取时自动拆分迁移为按月文件。
- `知识星球图片/<sha1>.<ext>`：话题、回答、评论图片，按 URL 的 SHA-1 命名幂等存储。
- `知识星球附件/<file_id>_<文件名>`：附件内容与元数据。
- 兼容旧路径 `工作台数据/知识星球/`、`知识星球/.jt/` 及旧版单文件 `topics/<group>.json` 作为读取来源，新写入统一落到 `.db/知识星球/`；旧布局首次同步时会自动迁移为按月文件并写入 `topicLayoutVersion=2` 的网盘清单。

## 已知限制

- 普通话题摘要最多保存 1900 字，超长正文请到原帖查看；专栏文章正文单独保存。
- 已删除或隐藏话题的正文、评论、图片与附件保留在本地/网盘中，仅通过 `deleted`、`visible` 标记区分展示。
