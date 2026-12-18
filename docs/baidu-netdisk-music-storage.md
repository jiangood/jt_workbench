# 音乐存储接入百度网盘（独立接口，不经过 SysFile）

当前阶段只把**音乐**作为百度网盘主存储的试点，不使用框架 `SysFile` / `open_admin.core.files` 存储层：

- 新上传音乐：`Music.r2_key` 以 `music/baidu/` 开头，直接通过音乐专用接口保存到百度网盘 `/apps/<产品名称>/music/baidu/...`。
- 旧音乐：`Music.r2_key` 仍为 `music/<uuid>/...`，继续走原来的 S3/本地 `read_physical` / `delete_physical`，可以新旧共存、随时回滚。
- 上传完成后直接写 `Music` 记录，不再产生 `SysFile` 临时文件，也不需要 `music/import` 登记。
- 功能由 `SYS_MUSIC_STORE_TYPE=BAIDU` 开关控制，默认关闭，不影响现有 S3 / 本地存储。

## 后台配置（推荐）

登录管理后台进入 **系统管理 → 系统参数 → 存储设置** 分组即可配置（保存后下次请求即生效，无需重启）：

| 配置项 | 说明 |
| --- | --- |
| 音乐存储后端 | `LEGACY` 旧存储（S3/本地），`BAIDU` 百度网盘（音乐独立接口）；默认 `LEGACY` |
| 百度 AppKey | 百度网盘开放平台应用详情中的 AppKey |
| 百度 SecretKey | 控制台中获取的 SecretKey；按密钥字段隐藏保存，留空表示不修改（可点恢复默认清空） |
| 百度产品名称 | 申请接入时填写的产品名称（如 `个人工作台`），对应 `/apps/<名称>` |
| 授权回调地址 | 开放平台「安全设置」中配置的回调地址 |
| 令牌文件路径 | 可选；默认 `${sys.data-dir}/config/baidu-oauth.json` |
| 本地下载缓存目录 | 可选；默认 `${sys.data-dir}/baidu-cache` |
| 本地缓存上限（MB） | 默认 2048，`0` 表示不淘汰 |

> 环境变量（`SYS_MUSIC_STORE_TYPE`、`SYS_FILE_BAIDU_APP_KEY`、`SYS_FILE_BAIDU_SECRET_KEY`、`SYS_FILE_BAIDU_APP_NAME`、`SYS_FILE_BAIDU_TOKEN_FILE`、`SYS_FILE_BAIDU_CACHE_DIR`、`SYS_FILE_BAIDU_CACHE_MAX_MB`）仍作为兜底：后台未保存对应配置项时读取环境变量。后台保存的值优先于环境变量。

## 首次授权与令牌

应用内暂未提供 OAuth 授权页面，先用验证脚本完成授权，把令牌写到后台「令牌文件路径」对应的文件（默认 `${sys.data-dir}/config/baidu-oauth.json`）：

```bash
# 在部署目录执行；脚本仍从环境变量读取应用凭证（与应用后台保存的值保持一致即可）
export SYS_FILE_BAIDU_APP_KEY=...
export SYS_FILE_BAIDU_SECRET_KEY=...
export SYS_FILE_BAIDU_APP_NAME='个人工作台'
export SYS_FILE_BAIDU_REDIRECT_URI='https://jt.soulsoup.cn/api/storage/baidu/oauth/callback'
export SYS_FILE_BAIDU_TOKEN_FILE=./data/config/baidu-oauth.json

python python/scripts/baidu_music_probe.py auth-url
# 浏览器授权后复制回调地址 ?code=... 的值
python python/scripts/baidu_music_probe.py exchange-code --code <授权码>
```

令牌文件权限为 `0600`，包含 `access_token`、`refresh_token`、`expires_at`，应用运行时会自动刷新并回写；不要提交到仓库。

## 上传接口（音乐专用，不经过 SysFile）

仅当 `SYS_MUSIC_STORE_TYPE=BAIDU` 时启用：

1. `POST /api/music/upload/prepare`
   ```json
   {"filename": "周杰伦 - 稻香.mp3", "size": 12345678, "id": "可选，更换已有音乐时传"}
   ```
   返回 `{supported: true, uploadId, chunkSize: 4194304, totalChunks}`；未启用时返回 `{supported: false}`，前端自动回退旧流程。
2. `POST /api/music/upload/chunk?uploadId=...&index=0`
   - 请求体为 `application/octet-stream` 原始分片字节
   - 固定 4MB 分片（最后一片按实际大小），大小不匹配会拒绝
   - 上传会话放在 `${sys.data-dir}/music-upload-sessions/<uploadId>/`，绑定当前用户，24 小时过期清理
3. `POST /api/music/upload/complete`
   ```json
   {"uploadId": "..."}
   ```
   服务端合并分片并流式上传到百度网盘（4MB 分片，最多 1024 片，单文件上限 4GB），随后直接创建/更新 `Music` 记录并返回序列化结果。

Web 端 `web/src/pages/music/upload.js` 已优先尝试该接口：返回 `supported: false` 或 404/405 时继续使用原来的 S3 直传/代理上传；Android / Windows 原生客户端暂未切换。

## 读取与缓存

- 播放/下载接口 `/api/music/file/{id}`、`/api/music/download/{id}` 统一走 `music_storage.read_music`。
- `music/baidu/` 前缀：优先读本地缓存；未命中时查询 `dlink`，带 `access_token` 与 `User-Agent: pan.baidu.com` 下载到缓存后响应；超过缓存上限按最近修改时间淘汰。
- 旧 `music/` 前缀：仍走原框架 `read_physical`。

## 原生客户端直连（Android / Windows）

`SYS_MUSIC_STORE_TYPE=BAIDU` 时，原生客户端可以不经过服务端中转，直接访问百度网盘；Web 端继续走服务端代理。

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

## 后续待办

- 真实凭证验证已完成最小链路（服务端分片上传/下载/删除 4MB+ 实测通过，客户端直连代码已编译测试）；
- 后续可按需补 OAuth 管理页面/状态接口（当前先用验证脚本写令牌文件）；
- 验证通过后再评估是否将更多文件类型迁移到百度网盘。
