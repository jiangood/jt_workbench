# 音乐存储接入百度网盘（独立接口，不经过 SysFile）

当前阶段只把**音乐**作为百度网盘主存储的试点，不使用框架 `SysFile` / `open_admin.core.files` 存储层：

- 新上传音乐：`Music.r2_key` 以 `music/baidu/` 开头，直接通过音乐专用接口保存到百度网盘 `/apps/<产品名称>/music/baidu/...`。
- 旧音乐：`Music.r2_key` 仍为 `music/<uuid>/...`，继续走原来的 S3/本地 `read_physical` / `delete_physical`，可以新旧共存、随时回滚。
- 上传完成后直接写 `Music` 记录，不再产生 `SysFile` 临时文件，也不需要 `music/import` 登记。
- 功能由 `SYS_MUSIC_STORE_TYPE=BAIDU` 开关控制，默认关闭，不影响现有 S3 / 本地存储。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `SYS_MUSIC_STORE_TYPE` | 设为 `BAIDU` 时启用音乐独立存储；留空/其他值保持旧流程 |
| `SYS_FILE_BAIDU_APP_KEY` | 百度网盘开放平台 AppKey |
| `SYS_FILE_BAIDU_SECRET_KEY` | 百度网盘开放平台 SecretKey |
| `SYS_FILE_BAIDU_APP_NAME` | 申请接入时填写的产品名称（如 `个人工作台`），对应 `/apps/<名称>` |
| `SYS_FILE_BAIDU_TOKEN_FILE` | 可选，令牌 JSON 路径；默认 `${sys.data-dir}/config/baidu-oauth.json` |
| `SYS_FILE_BAIDU_CACHE_DIR` | 可选，本地只读缓存目录；默认 `${sys.data-dir}/baidu-cache` |
| `SYS_FILE_BAIDU_CACHE_MAX_MB` | 可选，缓存上限（MB），默认 2048；`0` 表示不淘汰 |

## 首次授权与令牌

应用内暂未提供授权页面，先用验证脚本完成 OAuth，把令牌写到应用数据目录：

```bash
# 在部署目录（data 卷对应容器 /data）执行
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

## 测试

```bash
cd python
ruff check src tests scripts
pytest -q
```

`tests/test_music_baidu_storage.py` 使用内存假百度服务覆盖分片上传、合并、回源下载、更换曲目、删除、令牌刷新、校验失败及旧流程兼容。

## 后续待办

- 原生客户端（Android / Windows）切换到音乐独立分片接口；
- 真实凭证授权后在 Web 验证大文件上传/下载吞吐；
- 验证通过后再评估是否将更多文件类型迁移到百度网盘，并补 OAuth 管理页面/状态接口。
