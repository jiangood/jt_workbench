# 百度网盘存储（通用对象存储 + 网盘目录即曲库/书库）

存储层使用通用对象存储抽象（`services/object_storage.py` + `services/upload_session.py` + `services/storage_config.py` + `services/baidu_pan.py`），不经过框架 `SysFile` / `open_admin.core.files` 存储层。

## 对象 key 与网盘目录

- 百度对象 key 使用 `baidu:<中文目录>/<中文文件名>`：
  - 音乐：`baidu:音乐/<歌名>.mp3` → `/apps/<产品名称>/音乐/<歌名>.mp3`
  - 书籍：`baidu:书籍/<书名>.epub` → `/apps/<产品名称>/书籍/<书名>.epub`
  - 知识星球：`知识星球/.jt/` 共享同步数据与 `知识星球图片/` 图片目录（详见 `docs/zsxq-sync.md`）
- 不使用 `/baidu/` 层级、UUID 目录或 URL 编码文件名。
- 同名文件不允许覆盖：上传遇到网盘已有同名文件会直接报错提示改名，不自动加 `(2)` 后缀，也不覆盖其他文件；同一本书/同一首歌更换文件（同名）允许覆盖自身。
- 无 `baidu:` 前缀的旧 S3/本地 key 仍由原框架读取逻辑兼容（存量迁移完成后不再作为主路径）。
- 不产生任何 `SysFile` 临时文件记录。

## 后台配置与授权

登录管理后台进入 **系统管理 → 系统参数 → 存储设置** 分组配置（保存后下次请求即生效，无需重启）：

| 配置项 | 说明 |
| --- | --- |
| 默认存储后端 | `LEGACY` 旧存储（S3/本地），`BAIDU` 百度网盘 |
| 百度 AppKey | 百度网盘开放平台应用详情中的 AppKey |
| 百度 SecretKey | 控制台获取的 SecretKey；隐藏保存，留空表示不修改 |
| 百度产品名称 | 申请接入时填写的产品名称（如 `个人工作台`），对应 `/apps/<名称>` |
| 授权回调地址 | 开放平台「安全设置」中配置的回调地址 |
| 本地下载缓存目录 | 可选；默认 `${sys.data-dir}/baidu-cache` |
| 本地缓存上限（MB） | 默认 2048，`0` 表示不淘汰 |
| 访问令牌 / 刷新令牌 / 过期时间 / 授权范围 / 已授权目录 / 最近授权错误 | 授权流程自动写入数据库后台参数 |

- 令牌全部保存在数据库 `sys_config` 后台参数中，不再读写 `baidu-oauth.json` 文件。
- 环境变量（`SYS_STORAGE_BACKEND`、`SYS_FILE_BAIDU_APP_KEY`、`SYS_FILE_BAIDU_SECRET_KEY`、`SYS_FILE_BAIDU_APP_NAME`、`SYS_FILE_BAIDU_REDIRECT_URI`、`SYS_FILE_BAIDU_CACHE_DIR`、`SYS_FILE_BAIDU_CACHE_MAX_MB`）仅作为未保存对应后台参数时的兜底。
- 首次授权：保存配置后调用 `POST /api/storage/baidu/authorize` 打开返回的授权地址；授权回调 `/api/storage/baidu/oauth/callback` 会用授权码换取令牌并写入数据库。访问令牌过期前 5 分钟内自动用 `refresh_token` 刷新并写回数据库（刷新令牌单次有效）。
- 管理接口（复用 `sys-config:read` / `sys-config:update`）：
  - `GET /api/storage/baidu/status`：查看配置与授权状态（不返回令牌值）
  - `POST /api/storage/baidu/authorize`：返回百度授权地址
  - `GET /api/storage/baidu/oauth/callback`：授权回调，完成后跳回 `/system/config`
  - `POST /api/storage/baidu/clear`：清除已保存的授权令牌

## 历史数据迁移方式（服务端后台逐个迁移）

- 配置项 `storage.migration-mode`（环境变量 `SYS_STORAGE_MIGRATION_MODE`）：
  - `AUTO`（默认）：服务端启动后由后台线程按「笔记 → 数据库备份 → 知识星球」顺序逐个文件迁移到百度网盘（单线程、稳定优先、可重复执行/断点续跑，不占用手机流量）；迁移完成后不会重复上传
  - `OFF`：关闭启动自动迁移（仍可手动调用各模块 `/storage/migrate` 接口）
  - 历史配置 `CLIENT`（已下线的客户端直连迁移）自动按 `AUTO` 处理
- 服务端迁移直接读取旧存储对象并写入百度网盘，写入前校验远端大小，成功后更新数据库引用/记录；默认保留旧文件。服务重启后若仍有未迁移对象会继续迁移。
- Android 客户端已移除临时客户端直连迁移入口，历史数据统一由服务端后台迁移；客户端只负责常规业务读写（后续新数据直接写入百度网盘）。
- 迁移进度接口（只读，`sys-config:read`）：`GET /api/storage/migration/status`，返回 `migrationMode`、`backendType`、`baiduAuthorized`、`running/phase/message/startedAt/finishedAt` 及各阶段（`note`/`backup`/`zsxq`）的 `total/processed/migrated/skipped/failed`。

## 笔记：图片与附件（通用对象存储，不依赖 S3）

- 笔记图片与附件通过 `services/note_files.py` 走通用对象存储；`storage.store-type: BAIDU` 时写入网盘 `笔记图片` / `笔记附件` 目录，不再调用框架 `SysFile` 物理存储（S3）。
- `SysFile.object_name` 保持稳定逻辑引用（正文链接 `/api/note/file/<objectName>`、附件列表均不变），实际存储 key 记录在 `SysFile.extra3`；加密笔记中的历史图片链接也无需改写。
- 历史笔记文件迁移：启动时若已配置并授权百度网盘会自动后台迁移；也可调用 `POST /api/note/storage/migrate`（`{limit?, deleteSource?}`，权限 `note:edit`），可重复执行/断点续跑，默认保留旧文件。
- 笔记文件读取/下载接口：`GET /api/note/file/{objectName}`、`GET /api/note/download/{objectName}`，由后端按 `extra3` 从百度网盘或旧存储读取。

## 知识星球：图片与附件（通用对象存储，不依赖 S3）

- 新同步/回填的图片写入网盘 `知识星球图片/<url哈希>.<ext>`，附件写入 `知识星球附件/<fileId>_<文件名>`；旧 key（`zsxq-img/`、`zsxq-file/`）仍兼容读取。
- `GET /api/zsxq/image`、`GET /api/zsxq/file` 统一通过 `services/object_storage.py` 读取，不再直接依赖框架 S3 物理存储。
- 历史数据迁移：启动时若百度网盘已配置并授权会自动后台迁移；也可调用 `POST /api/zsxq/storage/migrate`（`{limit?, deleteSource?}`，权限 `zsxq:manage`），复制旧图片/附件到网盘并更新话题/评论图片与附件引用，可重复执行/断点续跑，默认保留旧文件。

## 数据库备份（通用对象存储，不依赖 S3）

- `jt.dbBackup` 定时备份在新存储后端 `BAIDU` 下写入网盘 `数据库备份/jt-workbench-YYYYMMDD-HHMMSS.zip`，清理旧备份时直接列出该网盘目录，不再依赖 S3 列表接口。
- 启动时若百度网盘已配置并授权会自动后台把旧存储（R2/本地）中 `private/db-backup/` 的历史备份复制到网盘；默认保留旧文件，可重复执行。

## 音乐：网盘目录即曲库（无数据库）

音乐不依赖 `music` / `music_lyric` 数据库表，曲库直接扫描百度网盘 `/apps/<产品名称>/音乐` 目录（`services/music_library.py`）：

- 任意音频文件（mp3/flac/wav/m4a/aac/ogg/opus/wma/ape/aif/aiff）直接放入或删除网盘目录，工作台与客户端刷新后立即反映。
- 歌名/歌手从文件名解析：`歌手 - 歌名.mp3`（无 ` - ` 时整个文件名作为歌名）；专辑/时长不在数据库保存。
- 同名 `.lrc`（与音频去掉扩展名一致，不区分大小写）自动配对为歌词；直接在网盘 App 放/改/删 `.lrc` 等价于页面操作，Android/Windows 播放页自动显示。
- 自动搜索歌词：`POST /api/music/lrc/auto`（`{id?}` 单曲 / `{ids?}` 批量 / 不传处理全部，`overwrite` 默认 `false` 跳过已有歌词），按歌名/歌手（可选时长）在线匹配 LRCLIB，失败时回退网易云音乐；命中的时间轴歌词写回同名 `.lrc`。
- 自动编辑音乐文件元数据：`POST /api/music/metadata/auto`（`{id?}`, `overwrite`, `writeLyrics` 默认 `true`），在线匹配歌名/歌手/专辑/时长/歌词后，使用 `mutagen` 将 `title/artist/album/lyrics` 写入音频文件自身标签（MP3 ID3、FLAC/OGG/Opus Vorbis Comment、M4A MP4、WAV/AIFF ID3、WMA ASF、APE），再上传回网盘原路径，并可按需写入同名 `.lrc`；不再生成或读取 `.meta.json` 旁车。
- 曲库扫描时从已缓存到本地的音频文件读取自身标签（`title/artist/album/duration`），未缓存音频回退文件名解析；删除或更换音频时与 `.lrc` 一并清理。
- 元数据在线搜索与歌词共用匹配逻辑：规范化歌名/歌手并按时长接近度排序，避免翻唱/错配；纯文本歌词会按行估算时间轴转换为 LRC。
- 音乐虚拟 id 由对象 key 哈希生成；列表接口 `POST /api/music/page`、`/api/music/stats`、`/api/music/info/{id}` 均实时扫描网盘。
- 音频读取/下载：`GET /api/music/file/{id}`、`GET /api/music/download/{id}` 统一走通用对象存储（含百度缓存）；歌词 `GET /api/music/lrc/{id}` 读取同名 `.lrc`。
- 在线流媒体播放：`GET/HEAD /api/music/stream/{id}` 支持单段 HTTP `Range`（200/206/416、`Accept-Ranges: bytes`、`Content-Range`），直接按范围流式透传百度网盘 `dlink`（或旧对象存储），不下载完整文件、不写入百度本地缓存，供客户端未下载歌曲直接在线播放与拖动进度；`HEAD` 只返回文件长度和版本。
- 上传/更换/删除接口仍保留：`POST /api/music/upload`、`/upload/prepare|chunk|complete`、`/upload/direct/prepare|complete`、`/music/delete`、`/lrc/upload`、`/lrc/batch-upload`、`/lrc/delete`，操作直接作用于网盘目录文件，不写音乐数据库；`/music/create`、`/music/update`、`/music/import` 会返回提示，不再维护元数据。
- Web 端已移除音乐页面；Android 客户端音乐页的更多菜单与歌曲操作中提供「自动匹配歌词」与「自动编辑元数据」入口（自动操作需要 `music:edit` 权限）。音乐界面不提供音频/歌词文件上传、下载或同步入口，文件上传/下载统一由网盘管理完成。Windows 客户端已移除音乐播放功能，`音乐` 目录通过网盘管理操作，并可使用「文件夹同步」按云端为准单向镜像到本地。
- 批量上传歌词接口仍保留（按 LRC 文件名匹配音乐文件名/歌名/“歌手 - 歌名”），但音乐界面已移除上传入口，统一通过网盘管理上传文件。
- 同名文件拒绝规则继续生效；删除音乐时一并删除同名 `.lrc`。

## 书籍：网盘目录即书库（仅保留阅读进度）

书籍元数据管理（旧表与编辑/展示作者、出版社、封面、评分、分类等）及豆瓣信息同步/抓取/封面代理均已彻底移除，书库直接扫描百度网盘 `/apps/<产品名称>/书籍` 与 `/apps/<产品名称>/书籍/已读完` 目录（`services/book_library.py`）：

- 网盘目录下的 `.epub` / `.pdf` 文件即书目，书名取文件名（不含扩展名），作者/出版社/封面/评分等元数据不再保存；`已读完` 子目录用于归档已读书记，仍会出现在书库列表。
- 书籍虚拟 id 由对象 key 哈希生成；列表 `POST /api/book/page`、统计 `GET /api/book/stats`、详情 `GET /api/book/info/{id}` 均实时扫描网盘；直接在网盘增删改文件名后生效。
- 数据库仅保留 `BookProgress`（表 `book_progress`），按 `book_key = baidu:书籍/<文件名>`（已读完为 `baidu:书籍/已读完/<文件名>`）保存阅读状态、进度、CFI 阅读位置、章节、最近阅读/读完时间。
- 阅读接口保持不变：`GET /api/book/file/{id}`、`/download/{id}`、`/open/{id}`、`/resource/{id}/{version}/{path}`、`POST /api/book/removeSection/{id}`；进度接口 `POST /api/book/reading/{id}`、`/progress/{id}`、`/position/{id}`；状态标记 `POST /api/book/update {id,status}` 在标记已读时移动到 `书籍/已读完`、标记未读时移回 `书籍`，并同步迁移阅读进度 key。
- 上传/更换 EPUB 或 PDF：`POST /api/book/upload`（表单 `file`，更换时可带 `bookId`）；删除 `POST /api/book/delete` 会同时删除网盘文件和对应阅读进度。`/book/create`、`/book/categories`、`/book/cover/proxy` 等元数据/豆瓣接口已移除。
- PDF 支持：Web 端已移除书籍功能；Android 客户端使用系统 `PdfRenderer` 内置分页阅读并按页保存阅读进度，缓存支持 `.pdf`；Windows 客户端下载缓存后调用系统默认 PDF 阅读器打开（仍不使用 WebView/WebBrowser）。`/book/open/{id}` 的 OPF 接口仅用于 EPUB，PDF 直接走 `/book/file/{id}` / 下载。
- 版本号由 `baidu:<key>:<size>:<updateTime>` 生成 `baidu-<16位哈希>`，文件变更后自动更新缓存版本。
- 升级兼容：启动时 `services/book_progress.py` 会检查旧 `book` 表，把其中 `baidu:书籍/...` 记录的阅读进度一次性复制到 `book_progress`，随后删除旧 `book` 表；已下线的旧 `music` / `music_lyric` 表也会一并清理。新部署直接只创建 `book_progress`，不会创建 `book` / `music` / `music_lyric`。

## 原生客户端直连与缓存

默认存储后端为 `BAIDU` 时，Android / Windows 客户端可直连百度网盘；Web 端继续走服务端代理。

| 接口 | 说明 |
| --- | --- |
| `POST /api/music/upload/direct/prepare` | 校验文件名/大小，创建上传会话，返回 `uploadId`、`objectName`、`remotePath`、`chunkSize`、`accessToken`、`expiresAt`；未启用返回 `{supported: false}` |
| `POST /api/music/upload/direct/complete` | 客户端直传百度成功后调用；服务端用 `filemetas` 校验远端存在且大小一致，不接收文件字节 |
| `POST /api/music/baidu/token` | 登录态取票接口（需要 `music:read`，支持 `?force=true` 强制刷新令牌），返回最新 `accessToken`、`expiresAt`、`appName`、`rootPath`；客户端仅在内存中使用。这是 Android 音乐唯一调用的工作台接口 |
| `POST /api/music/download/ticket` | 百度曲目返回 `dlink`（带 `access_token`）、`headers`（`User-Agent: pan.baidu.com`）、`version`、`size`；未启用或对象不存在返回 `{supported: false}` 或错误，客户端继续走 `/api/music/file/{id}` |

- **Android**（`BaiduMusicRepository.kt`）：音乐数据面直连百度网盘，运行时不再调用 `/api/music/page|stream|download/ticket|lrc/*|upload/*` 等业务接口，只通过 `POST /api/music/baidu/token` 获取短期 `access_token` 与 `/apps/<产品名称>` 目录。列表直接分页扫描 `音乐` 目录，并从已缓存音频文件读取自身标签（不再读取 `.meta.json`），保持与后端一致的虚拟 ID、版本号（音频/歌词）与排序规则；在线播放使用 ExoPlayer + 自定义 Media3 `DataSource`，按 `Range` 拉取 `dlink` 流并在 401/403 或令牌失效时强制刷新令牌重试；缓存下载保留 `.part` 支持 `Range` 断点续传并校验 `Content-Range` 与大小；歌词读取同名 `.lrc`（UTF-8/BOM、GB18030 等解码）。自动搜索歌词与自动编辑元数据均在客户端实现，按 LRCLIB 优先、网易云兜底匹配（规范化歌名/歌手并按时长/同步歌词打分，纯文本转 LRC）；自动编辑元数据会下载音频文件，用 jaudiotagger 改写音频文件自身标签（`title/artist/album/lyrics`）后覆盖上传回网盘原路径，并按需写入同名 `.lrc`，不再生成 `.meta.json`；音乐页不提供上传/下载/同步入口。
- **Windows**（`JtApiClient.cs`）：已移除音乐播放与音乐直连上传/下载逻辑，`音乐` 目录通过网盘管理按普通文件夹操作；网盘「更多 → 文件夹同步…」提供通用文件夹单向镜像（云端为准），递归对比网盘与本地目录后下载新增/变更文件并删除本地多余内容。
- **跨端客户端**（`client/`，Tauri 2）：音乐模块递归读取 `/apps/<产品名称>/音乐` 及其子文件夹，同目录配对 `.lrc` 歌词，元数据从已缓存音频文件自身标签读取并缓存在本机 `music/index.json`；未缓存歌曲优先在线流式播放（`jtaudio` 协议按 HTTP Range 从百度 `dlink` 分片透传，1MB/段，401/403 自动刷新令牌），同时后台流式缓存到应用数据目录 `music/` 并支持离线回退（总容量上限 2GB，按最久未用清理，支持缓存统计与一键清理并保留当前播放曲目）；`jtaudio` 自定义协议同时提供本地音频 Range 播放（失败回退 Blob），支持全局迷你播放条（含关闭停止按钮）、全屏播放器、队列、随机/循环、倍速、睡眠定时、歌词滚动跳转、不支持格式提示，以及在线自动歌词写回网盘 `.lrc`、自动编辑元数据改写音频文件自身标签（lofty）并覆盖上传回网盘原路径（不再使用 `.meta.json`）、在音乐页「更多 → 编辑音频标签」中手动编辑歌名/歌手/专辑并写回文件本身（留空歌手或专辑会清除对应标签，同步更新本机缓存与索引）；Android 端接入原生前台播放服务、通知栏/锁屏媒体控制与 WakeLock。
- 客户端不会持久化 `access_token`，也不会接触 `SecretKey` / `refresh_token`。
- Android 书籍上传支持一次多选多个 EPUB/PDF，也支持选择文件夹后递归扫描子目录批量上传（自动跳过非 EPUB/PDF 与隐藏文件）；音乐界面已移除上传/下载/同步入口，文件传输由网盘管理统一提供。
- Android 所有上传/下载（书籍、音乐、歌词、笔记图片与附件；应用更新已有独立服务）统一使用前台服务 `TransferService`（`dataSync` 类型 + Ongoing 进度通知 + 短时 WakeLock），首次传输时请求通知权限（Android 13+），切后台/锁屏时尽量保活并在通知栏展示进度与完成/失败结果。

## 测试

```bash
cd python
ruff check src tests scripts
pytest -q
cd ../web
npm run build
```

`tests/test_music_baidu_storage.py` 使用内存假百度服务覆盖分片上传、合并、回源下载、更换曲目、删除、令牌刷新、同名拒绝、LRC、网盘直传扫描等；`tests/test_book.py` 覆盖书库网盘扫描、阅读进度、旧表迁移清理与删除章节。
