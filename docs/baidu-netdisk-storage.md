# 通用对象存储接入百度网盘（独立接口，不经过 SysFile）

存储层做成**通用对象存储抽象**（`services/object_storage.py` + `services/upload_session.py` + `services/storage_config.py`），不经过框架 `SysFile` / `open_admin.core.files` 存储层；当前先由音乐业务接入作为第一个使用方，后续模块可按命名空间复用：

- 对象 key 采用 `baidu:<中文目录>/<中文文件名>` 表示百度网盘存储（音乐 `baidu:音乐/歌名.mp3` → `/apps/个人工作台/音乐/歌名.mp3`，书籍 `baidu:书籍/书名.epub` → `/apps/个人工作台/书籍/书名.epub`），不再使用 `/baidu/` 层级和 UUID 目录；不允许同名文件：上传/迁移遇到同名直接报错提示改名，不自动加后缀、不覆盖（更换同一记录自身文件除外）。
- 无 `baidu:` 前缀的旧 key 继续走原 S3/本地 `read_physical` / `delete_physical`，新旧共存可回滚；旧百度路径 `music/baidu/...` / `book/baidu/...` 仍可读，并可用整理接口迁移到新的中文路径。
- 新上传音乐仍写 `Music.r2_key`，但通过通用存储接口保存到百度网盘 `/apps/<产品名称>/<对象 key>`；不产生 `SysFile` 临时文件。
- 通用存储后端由后台「系统参数 → 存储设置 → 默认存储后端」控制（`storage.store-type`，`LEGACY`/`BAIDU`），默认关闭，不影响现有 S3 / 本地存储。

## 后台配置（推荐）

登录管理后台进入 **系统管理 → 系统参数 → 存储设置** 分组即可配置（保存后下次请求即生效，无需重启）：

| 配置项 | 说明 |
| --- | --- |
| 默认存储后端 | `LEGACY` 旧存储（S3/本地），`BAIDU` 百度网盘；默认 `LEGACY`（通用，后续模块可复用） |
| 百度 AppKey | 百度网盘开放平台应用详情中的 AppKey |
| 百度 SecretKey | 控制台中获取的 SecretKey；按密钥字段隐藏保存，留空表示不修改（可点恢复默认清空） |
| 百度产品名称 | 申请接入时填写的产品名称（如 `个人工作台`），对应 `/apps/<名称>` |
| 授权回调地址 | 开放平台「安全设置」中配置的回调地址 |
| 本地下载缓存目录 | 可选；默认 `${sys.data-dir}/baidu-cache` |
| 本地缓存上限（MB） | 默认 2048，`0` 表示不淘汰 |
| 访问令牌 / 刷新令牌 / 过期时间 / 授权范围 / 已授权目录 / 最近授权错误 | 授权流程自动写入数据库后台参数，不再使用本地令牌文件 |

> 令牌全部保存在数据库 `sys_config` 后台参数中，不再读写 `baidu-oauth.json` 文件。环境变量（`SYS_STORAGE_BACKEND`、`SYS_FILE_BAIDU_APP_KEY`、`SYS_FILE_BAIDU_SECRET_KEY`、`SYS_FILE_BAIDU_APP_NAME`、`SYS_FILE_BAIDU_REDIRECT_URI`、`SYS_FILE_BAIDU_CACHE_DIR`、`SYS_FILE_BAIDU_CACHE_MAX_MB`）仅作为未保存对应后台参数时的兜底。

## 首次授权与令牌

无需本地令牌文件：

1. 在 **系统管理 → 系统参数 → 存储设置** 保存 AppKey、SecretKey、产品名称、授权回调地址（回调需与控制台一致，如 `https://jt.soulsoup.cn/api/storage/baidu/oauth/callback`）；
2. 后台调用 `POST /api/storage/baidu/authorize`（或后续在前端系统参数页增加按钮），打开返回的百度授权地址；
3. 浏览器同意授权后回调 `/api/storage/baidu/oauth/callback`，系统自动用授权码换取 `access_token` / `refresh_token` 并写入系统参数的「存储设置」分组；
4. 访问令牌过期前 5 分钟内，后端会自动用 `refresh_token` 刷新并把新令牌写回数据库（`refresh_token` 单次有效）。

后台接口（复用系统参数权限 `sys-config:read` / `sys-config:update`）：
- `GET /api/storage/baidu/status`（权限 `sys-config:read`）：查看配置与授权状态（不返回令牌值）；
- `POST /api/storage/baidu/authorize`（权限 `sys-config:update`）：返回百度授权地址；
- `GET /api/storage/baidu/oauth/callback`：授权回调，完成后跳回 `/system/config`；
- `POST /api/storage/baidu/clear`（权限 `sys-config:update`）：清除已保存的授权令牌。

## 音乐上传接口（复用通用存储会话/直连接口，不经过 SysFile）

仅当默认存储后端为 `BAIDU` 时启用：

1. `POST /api/music/upload/prepare`
   ```json
   {"filename": "周杰伦 - 稻香.mp3", "size": 12345678, "id": "可选，更换已有音乐时传"}
   ```
   返回 `{supported: true, uploadId, chunkSize: 4194304, totalChunks}`；未启用时返回 `{supported: false}`，前端自动回退旧流程。
2. `POST /api/music/upload/chunk?uploadId=...&index=0`
   - 请求体为 `application/octet-stream` 原始分片字节
   - 固定 4MB 分片（最后一片按实际大小），大小不匹配会拒绝
   - 上传会话放在 `${sys.data-dir}/upload-sessions/<uploadId>/`，绑定当前用户，24 小时过期清理
3. `POST /api/music/upload/complete`
   ```json
   {"uploadId": "..."}
   ```
   服务端合并分片并流式上传到百度网盘（4MB 分片，最多 1024 片，单文件上限 4GB），随后直接创建/更新 `Music` 记录并返回序列化结果。

Web 端 `web/src/pages/music/upload.js` 以及 Android / Windows 原生客户端均已优先尝试百度直连/存储接口；返回 `supported: false` 或 404/405 时继续使用原来的 S3 直传/代理上传。

## 读取与缓存

- 播放/下载接口 `/api/music/file/{id}`、`/api/music/download/{id}` 统一走通用 `object_storage.read_object`。
- 含 `/baidu/` 段的 key（如 `music/baidu/...`）：优先读本地缓存；未命中时查询 `dlink`，带 `access_token` 与 `User-Agent: pan.baidu.com` 下载到缓存后响应；超过缓存上限按最近修改时间淘汰。
- 旧 `music/` 前缀：仍走原框架 `read_physical`。

## 原生客户端直连（Android / Windows）

默认存储后端为 `BAIDU` 时，原生客户端可以不经过服务端中转，直接访问百度网盘；Web 端继续走服务端代理。

服务端新增接口：

| 接口 | 说明 |
| --- | --- |
| `POST /api/music/upload/direct/prepare` | 校验文件名/大小，创建上传会话，返回 `uploadId`、`objectName`、`remotePath`、`chunkSize`、`accessToken`、`expiresAt`；未启用返回 `{supported: false}` |
| `POST /api/music/upload/direct/complete` | 客户端直传百度成功后调用；服务端用 `filemetas` 校验远端存在且大小一致，再写入 `Music`，不接收文件字节 |
| `POST /api/music/baidu/token` | 登录态取票接口，服务端刷新令牌后返回最新 `accessToken` 与过期时间（客户端仅在内存中使用） |
| `POST /api/music/download/ticket` | `music/baidu/` 曲目返回 `dlink`（带 `access_token`）、`headers`（`User-Agent: pan.baidu.com`）、`version`、`size`；旧 key 或未启用时返回 `{supported: false}`，客户端继续走 `/api/music/file/{id}` |

客户端实现：

- **Android**（`JtApi.kt`）：优先走直连 prepare → 客户端 4MB 分片上传（`precreate` / `locateupload` / `superfile2` / `create`，客户端计算 MD5）→ direct/complete；令牌错误自动取票重试一次，直连失败回退服务端分片上传 `music/upload/prepare|chunk|complete`；旧服务端/非 BAIDU 模式保持原 S3 直传/代理流程。下载优先 `music/download/ticket`，用独立 OkHttp 客户端带 `User-Agent: pan.baidu.com` 直连并支持 `Range` 断点续传。
- **Windows**（`JtApiClient.cs`）：同样的直连上传/下载票据与回退逻辑；`MusicCacheStore` 增加按版本区分的 `.part` 续传临时文件，下载中断后保留，下次同步按已有长度发送 `Range` 继续。
- **Android 缓存**（`MusicCache.kt`）：增加按版本哈希区分的 `partialFile`，`MusicScreen` 同步失败保留 `.part` 以便续传，提交缓存/删除缓存时清理旧分片。
- 客户端不会持久化 `access_token`，也不会接触 `SecretKey` / `refresh_token`；客户端缓存仍需完成下载后才允许播放。

## 测试

```bash
cd python
ruff check src tests scripts
pytest -q
```

`tests/test_music_baidu_storage.py` 使用内存假百度服务覆盖分片上传、合并、回源下载、更换曲目、删除、令牌刷新、校验失败及旧流程兼容。

## 书库接入与旧书迁移

书库已接入同一套通用对象存储层：

- 新上传/删除章节后的 EPUB 保存到 `baidu:书籍/<中文文件名>`（百度网盘 `/apps/<产品名称>/书籍/<中文文件名>`）；版本号对 `baidu:` 新 key 使用 `baidu-<16位哈希>`，原有通用存储版本规则继续兼容；
- 旧书 `book/<uuid>/<文件名>` 不含 `/baidu/` 段，仍自动读取旧 S3/本地文件，**不迁移也能正常阅读**，不需要停服或一次性搬迁。

旧书按需迁移（后台执行，默认保留旧文件、可重复运行/断点续跑、逐本校验远端大小后更新 `Book.r2_key`）：

```http
POST /api/book/storage/migrate
Content-Type: application/json

{"limit": 0, "deleteSource": false}
```

- `limit`：本次最多迁移多少本，`0` 表示全部；可按批多次调用
- `deleteSource`：默认 `false` 保留旧文件；确认全部迁移成功且不再回滚后再设为 `true` 清理旧对象
- 返回 `logId`，进度在「系统管理 → 后台任务」查看；需先将默认存储后端设为 `BAIDU`
- 迁移后书籍 key 变为 `baidu:书籍/<中文文件名>`，版本号随新规则变化一次（客户端会按需重新同步），版本规则在 `services/book.py` 统一维护
- 迁移失败会记录警告并继续其他书籍，修复后重新调用即可续跑

## 整理旧百度路径（去掉 baidu/UUID 目录）

此前上传到 `music/baidu/<uuid>/<URL编码文件名>`、`book/baidu/<uuid>/<URL编码文件名>` 的对象，可用后台任务整理成中文路径：

```http
POST /api/storage/reorganize
```

- 需要先登录且具备系统参数修改权限；后台线程执行，返回 `logId`，日志在后台任务/日志接口查看
- 逐条把旧百度对象移动到 `baidu:音乐/<解码后的中文文件名>`、`baidu:书籍/<解码后的中文文件名>`，校验远端大小后更新 `r2_key`
- 遇到网盘已存在同名文件时该条失败并提示改名，不会自动加后缀或覆盖
- 全部整理完成后会清理空的旧 `book`/`music`/`baidu` 目录，重复执行幂等
- 旧 S3/本地 key 不受影响


## LRC 歌词支持

- 新增独立表 `music_lyric`（不改动存量 `music` 表），每首歌一份 LRC；歌词文件走通用对象存储，百度模式保存到 `/apps/<产品名称>/音乐/<中文歌词文件名>.lrc`，旧存储模式同其他对象。
- 后台接口：
  - `POST /api/music/lrc/upload`：单曲上传/更换歌词（表单 `id` + `file`）
  - `POST /api/music/lrc/batch-upload`：批量上传多个 `files`，按 LRC 文件名与歌曲文件名/歌名/“歌手 - 歌名”匹配，返回成功与失败明细
  - `GET /api/music/lrc/{music_id}`：获取 UTF-8 纯文本 LRC 及版本头
  - `POST /api/music/lrc/delete`：删除歌词并清理对象
- 音乐序列化新增 `hasLrc / lrcFilename / lrcSize / lrcVersion`；删除音乐时一并删除歌词对象；同名歌词文件按规则拒绝，不覆盖其他歌曲。
- Web 音乐页支持单曲菜单上传/更换/删除歌词与顶部「批量上传歌词」；Android / Windows 客户端支持「上传歌词/歌词」批量选择上传、同步下载时缓存 LRC，并在播放栏显示当前歌词行、点击查看完整同步歌词。

## 后续待办

- 真实凭证验证已完成最小链路（服务端分片上传/下载/删除 4MB+ 实测通过，客户端直连代码已编译测试）；
- 令牌由后台授权回调自动写入数据库参数；不再使用 `baidu-oauth.json` 文件；
- 其他业务模块可按 `<namespace>/baidu/...` 复用通用对象存储层；
- 验证通过后再评估是否将更多文件类型迁移到百度网盘。
