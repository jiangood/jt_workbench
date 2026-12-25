# jt-workbench 跨端客户端（Tauri 2 + React + Vite）

面向 Windows / Android 的个人客户端，数据以百度网盘为中心（知识星球可由客户端独立采集、共享网盘数据与离线阅读）：

- 无用户、角色、机构、菜单权限、任务日志等后台功能；
- 无登录账号体系，每台设备直接完成百度网盘 OAuth 授权；
- 百度应用配置、令牌保存在本机应用数据目录（配置文件 0600 权限）；
- 网盘、笔记正文与索引直接调用百度网盘 xpan API；
- 网盘数据（笔记、书籍、音乐、提醒、鱼池、网盘目录与知识星球）打开页面时优先使用本机缓存，仅在首次无缓存或手动点击「刷新」时访问百度网盘；
- 服务端后台 worker 仅保留定时任务（知识星球定时同步/评论回填/历史回填、读取网盘提醒发送邮件），不提供 Web/API；客户端仍可手动同步与离线阅读。

## 功能概览

- 设置页：连接状态与授权管理、AppKey / SecretKey 配置弹窗（产品名称与应用目录只读固定）、设备码授权与清除授权、版本更新检查、本机音乐缓存统计与清理；
- 提醒：桌面侧栏与移动端顶栏的铃铛图标进入（不占用侧栏/底部导航标签），读写百度网盘 `.db/提醒/reminders.json`，打开优先使用本机 `reminders_data` 缓存，手动点击「刷新」同步网盘；支持单次/每天/每周/每月/每年与农历（含闰月）重复、多个提前提醒天数、未来 3 次日期预览、搜索与类型/状态/范围筛选、启用停用和删除；不发送邮件、不运行后台定时任务，打开页面即可查看倒计时与今日触发提醒；
- 鱼池：自选股与持仓记录保存到百度网盘 `.db/鱼池/stocks.json`（打开优先使用本机缓存，手动点击「刷新」同步网盘），支持代码/名称/标签/控股股东/实控人/入场价/重仓价/止盈/年初价/股息率/昨日涨跌/更新日期/启停，Rust 侧请求新浪/腾讯行情（避免 CORS/Referer 限制），交易时段自动刷新，支持信号提示、标签筛选、搜索、编辑、删除与 CSV 导出；
- 网盘页：列目录优先读取本机目录缓存，手动点击「刷新」同步网盘，支持返回上级、新建文件夹、上传文件（分片上传）、下载、重命名、删除、文本文件预览；
- 笔记页：从百度网盘 `.db/笔记/index.json` 和 Markdown 文件读写；目录、加星、回收站、搜索，索引打开优先使用本机缓存、手动点击「刷新」同步网盘；
- 加密笔记解锁与保存：兼容逐笔记 `encryptedData` 和整文件 `v1:` AES-GCM 加密格式；
- 书籍页：扫描百度网盘 `书籍/` 与 `书籍/已读完/` 目录（EPUB / PDF），打开优先使用本机缓存书架，手动点击「刷新」同步网盘，支持搜索、多选上传、整本离线缓存与缓存清理；标记已读或读完后自动移动到 `书籍/已读完/`，标记未读时移回 `书籍/`；
- EPUB 阅读器：目录跳转、章节切换、进度滑块、字号/字体/字重/行距/边距/8 套背景主题、自动滚动与阅读进度保存；PDF 阅读器：分页渲染、翻页与进度保存；两者均接入 AI 伴读（与音乐共用本机 OpenAI 兼容模型配置：顶栏/更多菜单打开伴读抽屉，EPUB 划词弹出「解释 / 翻译 / 问伴读」工具条，支持解释、翻译、总结当前内容、附带选中文字的连续追问与复制回答；PDF 自动提取当前页文字作为上下文，扫描版无文本时提示直接提问）；
- 听书（Android / Windows）：阅读 EPUB/PDF 时通过顶栏喇叭按钮或书架播放按钮启动朗读，使用 Android 系统 `TextToSpeech`（`synthesizeToFile` + MediaPlayer 队列，后台前台服务/通知栏/锁屏/定时关闭/暂停继续）或 Windows WebView2 `speechSynthesis` 系统语音，音色列表来自系统可用语音，无中文语音时明确提示；优先播放百度网盘 `.db/书籍/audio/<书名>/manifest.json` 指向的云端预生成章节音频（逐文件 SHA-256 校验、按句子时间轴回放/高亮、章节缓存到本机），无云端音频或校验失败时回退本地系统 TTS；支持独立听书播放器界面（类音乐播放页，封面/当前段及前后关联段落/歌词滚动、音色、语速、音量增强、定时关闭、查看原文）与迷你条控制；播放中提前把后续 3 章追加到队列；听书时阅读页自动滚动并高亮当前句；Windows 书架内置「MOSS 音频」入口：选择书籍/MOSS 模型/参考音色后自动管理 Python 运行环境与依赖、生成并分片上传云端音频到百度网盘（无需手动运行脚本），详见 `docs/book-audio.md`；
- 阅读进度写入百度网盘 `.db/书籍/book-progress.json`（兼容旧服务端侧车格式），本机缓存兜底；书籍与整本缓存保存在应用数据目录 `books/`，离线可读；`书籍/已读完/` 文件的进度 key 为 `baidu:书籍/已读完/<文件名>`，移动时同步迁移进度、本地缓存与封面；抽取的封面同步到百度网盘 `.db/书籍/covers/<书籍ID>__<版本>.jpg`，本机缺失时按需下载缓存，电脑端与移动端共享封面；
- 音乐页：打开时优先展示本机缓存的曲库列表，不自动访问百度网盘；首次无缓存或点击「刷新」时才递归扫描百度网盘 `音乐/` 目录及子文件夹（支持 MP3/FLAC/WAV/M4A/OGG 等，按子目录配对同名 `.lrc` 歌词，并从音频文件自身标签读取歌名/歌手/专辑/时长），默认按名称排序并优先显示文件夹（支持进入子目录与面包屑返回，全局播放按钮与列表连播仅播放当前文件夹直属歌曲，不递归子文件夹），搜索（歌名/歌手/专辑/文件夹）、在线全网搜索下载（工具栏云下载图标，聚合网易云音乐 / QQ 音乐 / 酷我音乐 / 酷狗音乐，仅下载 MP3 格式，可选标准 128k / 高品质 320k，搜索结果与替换确认显示音源最高可用码率并标记付费音源，自动识别并拒绝付费歌曲试听片段（网易云 `freeTrialInfo`、QQ `RS02` 试听文件、酷狗付费/试听提示），并按搜索结果时长二次校验下载音频，下载后写入标签并保存到当前音乐文件夹）、曲库音质识别（读取缓存音频的真实编码/码率/采样率/位深并标记 Hi-Res/无损/高品质/标准/低码率，未缓存歌曲按文件大小与时长估算码率）、歌曲更多菜单「重新搜索」（按当前歌名/歌手搜索并替换网盘音频，保留歌词，输出为 MP3 文件并清理旧缓存）、播放时自动缓存当前队列音频与歌词、本机缓存统计与清理（总容量上限 2GB，超出按最久未用自动清理，清理时可保留正在播放曲目）、不支持格式提示（如 APE/WMA 在当前 WebView 无法解码时标出 ⚠）、歌曲更多菜单支持手动编辑音频标签（歌名/歌手/专辑，直接写入音频文件自身标签并覆盖上传回网盘原路径）、AI 纠正歌曲信息（结合 OpenAI 兼容模型与 QQ 音乐/酷狗音乐/网易云音乐/LRCLIB 校验歌曲信息，人工确认后写入音频标签并重命名网盘音频及同名歌词；「更多」菜单支持 AI 纠正全部歌曲信息，优先用音乐网站高质量匹配，未命中时再调用 AI，可靠命中才自动写入，免费模型额度受限时自动冷却并回退音乐网站结果）、自动搜索歌词与自动编辑曲目元数据（改写音频文件自身标签并覆盖上传回网盘原路径，可按需写入同名 `.lrc`，不再生成 `.meta.json`）；本机应用数据目录维护 `music/index.json`（曲库轻量索引与已缓存音频标签缓存），重命名/删除音乐文件或覆盖上传时同步更新索引并清理对应本机缓存；
- 知识星球：客户端不会自动同步帖子，只能手动增量同步 / 历史回填或点击「刷新」拉取网盘共享数据；Cookie 与同步数据（元数据、话题/评论/专栏 JSON、图片）统一保存在百度网盘 `.db/知识星球/` 与 `知识星球图片/`，本机应用数据目录 `zsxq/` 作为离线缓存与采集暂存；支持「动态 / 专栏」两个视图、搜索、只看星主、发布时间排序、帖子详情（富文本、问答帖、图片、附件下载、评论与只看星主评论）、专栏目录阅读与上一篇/下一篇切换；命中 1059 风控自动指数退避冷却并共享风控状态；图片经 `jtmedia` 自定义协议离线读取，缓存缺失时按需从网盘读取；
- 音乐播放：全局播放器在切换页面时继续播放，底部迷你播放条（含关闭按钮，停止播放并关闭播放条）+ 全屏播放页，支持播放队列、上一首/下一首、随机、顺序/列表循环/单曲循环、倍速、睡眠定时、10 段均衡器与预设音效（默认直通，开启后才接入 Web Audio 处理）、歌词滚动/点击跳转与进度滑块；未缓存歌曲优先在线流式播放，通过 `jtaudio://` 协议（Windows/Android 为 `http://jtaudio.localhost`）按 HTTP Range 从百度网盘分片透传（1MB/段），同时后台继续缓存到本地；本机缓存同样走 `jtaudio` Range 播放，协议失败回退字节 Blob；Android 端由原生前台服务提供通知栏/锁屏媒体控制、WakeLock 与后台保活；
- 移动端（Android）界面：底部导航（笔记 / 书籍 / 音乐 / 星球 / 鱼池 / 网盘 / 设置入口在顶栏与侧栏）、安全区适配、文件选择使用 WebView 文件输入并分片/字节上传，网盘、书架与音乐曲库均支持离线缓存展示；硬件返回键按层级返回（弹窗 → 阅读器/播放器 → 子目录/编辑页/筛选 → 上一标签页），无内层可返回时恢复系统默认最小化；
- 版本更新：设置页自动检查 / 手动检查新版本；桌面端使用 Tauri 官方 `tauri-plugin-updater`（签名校验 `latest.json`，Windows 启动 NSIS 安装程序），Android 在应用内下载 APK 并通过 `tauri-plugin-android-installer` 调起系统安装程序覆盖升级；
- 后台任务服务模式（Android）：通用 `task-service` 前台服务（dataSync + WakeLock + 通知栏进度/取消）统一承载耗时操作，切后台/锁屏不中断：网盘上传下载（本地文件流式上传、下载 `.part` 断点续传、进度与取消）、整本书离线缓存与未缓存打开（流式校验后落盘）、书籍封面手动抽取（书架菜单「抽取封面/重新抽取封面」，不自动触发）、音乐自动缓存队列（移至 Rust 后台队列）、在线音乐下载/替换（下载与上传均流式）、AI 纠正全部/自动歌词/自动元数据、标签编辑与信息应用、知识星球同步/历史回填/单帖同步/网盘数据拉取/附件流式下载、曲库扫描；`music_upload_bytes` 等仍保留整包入口但已纳入前台服务保活与进度通知；桌面端无前台服务，使用同一套 Rust 后台任务与流式传输逻辑。

知识星球模块：

- 在「知识星球」页首次使用时粘贴浏览器 `api.zsxq.com` 请求头里的完整 Cookie（必须包含 `zsxq_access_token`），Cookie 保存到百度网盘 `.db/知识星球/config.json`，本机 `zsxq/config.json`（0600 权限）保留一份缓存供离线使用；后台 worker 定时任务优先读取网盘 Cookie，清除 Cookie 会同时清除网盘配置且不会删除已同步内容；
- 后台 worker 已恢复知识星球定时任务（`zsxqSync` 每 15 分钟增量并检测帖子删除状态、`zsxqCommentBackfill` 每 30 分钟评论回填、`zsxqBackfill` 每小时历史回填），并把结果合并导出到网盘 `.db/知识星球/meta.json`、`.db/知识星球/topics/<group>.json` 与 `知识星球图片/`；客户端需手动点击「同步」/「更多 → 历史回填」或「刷新」触发，不会自动同步；
- 客户端「同步」拉取各星球最新话题与专栏列表/首屏（专栏默认 24 小时同步一次），「更多 → 历史回填」按游标向更早翻页补全历史话题与专栏，均支持「取消」；点击「刷新」会拉取网盘中的最新 Cookie 与数据并合并到本机缓存，打开页面不自动访问网盘；
- 同步沿用服务端的风控策略：App `authorization` token + 固定设备号、请求间隔与随机抖动、1059/40001 原地退避重试、触发后风控冷却（240 分钟起逐次翻倍，最长 12 小时，更换 Cookie 自动清空冷却）；
- 网盘数据：`.db/知识星球/config.json`（共享 Cookie）、`.db/知识星球/meta.json`（星球/专栏/游标/风控状态）、`.db/知识星球/topics/<group>.json`（话题/评论/附件元数据）、`知识星球图片/<sha1>.<ext>`（图片）；本机缓存：`zsxq/meta.json`、`zsxq/topics/<group>.json`、`zsxq/index/<group>.json`（列表轻量索引）、`zsxq/media/images/`、`zsxq/media/files/`（附件按需下载缓存）、`music/index.json`（音乐曲库轻量索引与音频标签缓存）、`music/`（音乐音频与歌词缓存）；
- 支持在帖子详情中软删除（仅隐藏不再展示，正文评论保留在本机）与单帖重新同步。

## 百度授权配置

1. 在百度网盘开放平台创建应用，获取 AppKey / SecretKey；产品名称固定为 `个人工作台`（对应网盘 `/apps/个人工作台`）；
2. Android / Windows 客户端已切换为 **设备码授权（Device Code）**，无需配置授权回调地址，也不依赖工作台服务端；
3. 启动客户端进入「设置」，只填写 AppKey / SecretKey 并保存；
4. 点击「开始百度授权」，客户端会展示用户码/二维码并自动打开百度授权页，用手机百度/网盘扫码或输入用户码完成授权即可；客户端自动轮询换取令牌。

## 开发与构建

前置：Node.js 22+、Rust stable。

```bash
cd client
npm install --registry=https://registry.npmmirror.com
npm run dev            # Vite 开发服务，127.0.0.1:1420
npm run tauri dev      # 启动桌面客户端（会自动拉起 npm run dev）

npm run build          # 构建前端 dist
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri build -- --debug --no-bundle
```

音乐模块接口与缓存：

- `music_list`：递归扫描网盘 `音乐/` 及子文件夹，按目录与同名 `.lrc` 配对，合并本机缓存状态；结果写入本机 `music/index.json` 轻量索引，元数据来自已缓存音频文件自身标签（不读取 `.meta.json`）；
- `music_cache_file` / `music_remove_cache`：流式下载音频到应用数据目录 `music/`（逐块发送 `music-cache-progress` 进度事件，2GB 上限按最久未用清理并返回 `evictedIds`，保留当前播放曲目），离线时回退已有缓存；下载过程启动 `task-service` 前台任务通知并支持通知栏取消；
- `music_auto_cache_start` / `music_auto_cache_cancel`：曲库自动缓存队列在 Rust 后台执行（`music-auto-cache-item` / `music-auto-cache-finished` 事件），逐首流式缓存音频并补齐歌词，支持通知栏进度/取消与最多两首失败熔断；
- 通用后台任务命令 `background_task_start` / `background_task_progress` / `background_task_finish`：供前端批量耗时任务（如书籍封面手动抽取（书架菜单「抽取封面/重新抽取封面」，不自动触发））申请前台服务保活、进度与取消；
- `music_cache_stats` / `music_cache_clear`：统计本地音频/歌词缓存占用与数量，一键清理（可保留当前播放曲目）；
- `music_stream_open` / `music_stream_close`：解析百度网盘下载直链并建立短期在线流式会话，`jtaudio` 协议按浏览器 Range 请求从百度分片拉取并透传（遇到 401/403 自动刷新令牌重试）；
- `music_service_sync` / `music_service_stop`：Android 原生前台播放服务（通知栏/锁屏媒体控制、WakeLock、后台保活），通知栏操作通过 `music_service` 插件的 `music-control` 事件回传播放器；
- `music_get_lrc` / `music_cached_bytes`：读取并缓存同名歌词（UTF-8 / GB18030 / BIG5 解码），`music_cached_bytes` 作为自定义协议不可用时的 Blob 回退；
- `music_auto_lyrics` / `music_auto_metadata`：在线搜索歌词与曲目信息（LRCLIB 优先、网易云兜底），歌词写回网盘同名 `.lrc`，元数据写入音频文件自身标签并覆盖上传回网盘原路径（不再写入 `.meta.json`）；
- `music_get_tags` / `music_update_tags`：读取音频文件自身标签并在「编辑音频标签」弹窗中手动修改歌名/歌手/专辑（留空歌手或专辑会清除对应标签），用 lofty 写回音频文件后覆盖上传回网盘原路径，并同步更新本机缓存与 `music/index.json`；
- `music_online_search` / `music_online_download` / `music_online_replace`：在线聚合搜索（网易云音乐、QQ 音乐、酷我音乐、酷狗音乐）、解析并流式下载 MP3 音频（标准 128kbps / 高品质 320kbps，`music-online-progress` 进度事件）写入标签后上传到网盘当前音乐文件夹；替换模式按在线歌曲信息将文件规范化为「歌名 - 歌手.mp3」（同名自动追加序号），重写歌名/歌手/专辑标签、同步重命名同名 `.lrc` 歌词并删除旧文件、清理旧本地缓存；在线接口请求统一限速（约 1.2–1.8 秒随机间隔），命中上游风控/cookie 异常/429 时立即短路该来源剩余音质与备用地址并进入约 15 分钟冷却，避免连续重试加剧风控；拒绝付费歌曲试听片段（网易云、QQ、酷狗）并对下载音频时长与搜索结果做偏差校验，防止把 30/45 秒试听文件写入网盘；
- `music_preview_fix_name` / `music_apply_fix`：AI 纠正歌曲信息的预览与写入；`music_ai_fix_all`：批量处理全部曲库，先以本地解析信息在音乐网站匹配（高分且有专辑时跳过 AI），未命中再调用 AI 并二次校验，仅可靠且有变化时自动写入标签并重命名，进度通过 `music-auto-progress`（`kind=fix`）推送；`ai_config_get` / `ai_config_save` 保存本机 OpenAI 兼容模型配置（默认 OpenCode 免费模型 `deepseek-v4.1-flash-free`，Base URL `https://opencode.ai/inference/openai/v1`，免费额度受限时自动回退 `https://text.pollinations.ai/v1` 的 `openai-fast` 匿名模型并进入冷却退避）；预览通过 QQ 音乐、酷狗音乐、网易云音乐与 LRCLIB 检索校验，返回可人工核对的修改项；确认后写入音频标签、重命名百度网盘音频与同名 `.lrc` 并更新本机缓存与 `music/index.json`；
- 播放器偏好保存在本机缓存 `music_player_prefs`，音效配置保存在 `music_audio_fx`，在线下载音质偏好保存在 `music_online_quality`；播放逻辑位于 `src/musicPlayer.js`（单例 HTMLAudio + Media Session 尽力适配），音效处理位于 `src/audioFx.js`（Web Audio 10 段均衡器，关闭时真正直通）。

书籍模块更新与接口：

- `book_list`：扫描网盘 `书籍/` 与 `书籍/已读完/` 下的 EPUB / PDF，合并本机缓存状态与网盘封面索引；
- `book_get_cover` / `book_save_cover`：读取封面（本机缺失时从网盘 `.db/书籍/covers/` 下载并缓存），保存抽取结果时写入本机并异步同步到网盘；
- `book_ai_ask`：阅读伴读对话接口（`mode=explain/translate/summarize/ask`，携带书名、当前章节/页、选中文字、当前内容节选与最近对话历史），复用 `ai_config_get` / `ai_config_save` 的 OpenAI 兼容模型配置及免费模型冷却/备用模型回退逻辑，返回 `{answer}`；
- `book_get_file` / `book_cache_file` / `book_remove_cache`：下载并校验 EPUB / PDF 到应用数据目录 `books/`，离线时回退已有缓存；
- `book_set_finished`：将书籍在 `书籍/` 与 `书籍/已读完/` 之间移动（自动创建 `已读完` 目录），同步迁移进度 key 与本机缓存，并返回更新后的书籍条目；
- `baidu_upload_bytes` / `baidu_upload_local_file` / `baidu_download_to_file`：上传下载走通用后台任务服务，上传按分片上报进度/取消并优先流式读取本地文件，下载流式写入 `.part` 支持 Range 断点续传，完成后原子替换；`baidu_upload_bytes` 仍接收前端读取的文件字节上传到网盘（Android WebView 文件选择、Windows 通用）；
- 进度侧车 `.db/书籍/book-progress.json` 与旧服务端 `book_progress_store` 兼容，合并时保留 `lastReadAt` 更新的一方。

版本更新与签名：

- 桌面端使用 `tauri-plugin-updater`，配置位于 `src-tauri/tauri.conf.json` 的 `plugins.updater`，默认读取 GitHub Release 最新版的 `latest.json`（`gh-proxy.com` 作为备用地址）；
- 更新包签名使用仓库 secrets `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，对应公钥写入 `tauri.conf.json`；**请勿随意更换密钥**，否则已安装客户端将无法验证后续更新；
- `.github/workflows/clients.yml` 由 `release.yml` 在 tag 发布时以 `main` ref 调度（checkout 发布 tag 代码），构建 Windows 安装包时生成 `.sig` 签名，`manifest` 作业通过 `client/scripts/make-update-manifest.mjs` 汇总为 `latest.json` 并附加到 Release；
- Android 不支持 Tauri Updater：设置页检查 GitHub Release 后由 Rust 在应用内下载 APK（`update-download-progress` 进度事件，支持 GitHub 与 gh-proxy 镜像回退，校验文件大小），再通过社区插件 `tauri-plugin-android-installer` 调起系统安装程序覆盖升级（首次需允许「安装未知应用」）。

发布打包：

```bash
# Windows 当前平台
npm run tauri build

# Android（需要 Android SDK / NDK，CI 由 .github/workflows/clients.yml 构建）
npm run tauri android init
npm run tauri android dev
```

## 目录

```text
client/
  src/                 # React 页面（设置 / 提醒 / 网盘 / 笔记 / 书籍 / 音乐 / 知识星球 / 鱼池）、阅读器/播放器与离线缓存
    pages/             # 各功能页面组件与交互
    reminders.js       # 提醒数据规范化、农历/重复推算、预览与格式标签（lunar-javascript）
    musicPlayer.js     # 音乐全局播放器、自动缓存队列、歌词/睡眠定时
    music.js           # 曲库常量、LRC 解析与时间格式
    zsxq.js            # 知识星球富文本解析、文章 HTML 清洗与本地图片地址
    stock.js           # 鱼池 sidecar 规范化、行情时段与信号/导出辅助
    readerAi.js        # 阅读伴读划词/上下文提取与 PDF 当前页文字读取
  src-tauri/
    src/baidu.rs       # 百度 OAuth、令牌刷新、xpan API、分片上传下载、字节上传、流式下载
    src/book.rs        # 书籍列表、EPUB/PDF 缓存校验与离线读取
    src/ai.rs          # 本机 OpenAI 兼容 AI 配置、免费模型回退与阅读伴读对话
    src/zsxq.rs        # 知识星球直连 API、增量同步/历史回填、风控冷却、本地存储与 jtmedia 图片协议
    src/stock.rs       # 鱼池行情抓取（新浪/腾讯 GB18030 解析）
    src/music.rs       # 音乐列表、缓存、歌词、自动任务与 jtaudio Range 协议
    src/music_online.rs # LRCLIB / 网易云歌词与曲目信息匹配、在线全网搜索与音频解析下载
    src/music_service.rs # Android 前台音乐播放服务（通知栏/锁屏控制与保活）
    src/tts_service.rs # Android 系统 TTS / 云端音频朗读服务与通知栏控制
    src/update.rs      # 版本检查、更新包下载与安装
    src/update_service.rs # Android 更新下载前台服务（进度通知与后台保活）
    src/crypto.rs      # 笔记 AES-GCM + PBKDF2 加解密
    src/store.rs       # 本机配置/令牌/缓存存储
    src/cache.rs       # 本机缓存统计与清理（保留播放/阅读偏好）
    src/http.rs        # 统一的 reqwest 客户端构造（Android 根证书适配）
    src/task_service.rs # 通用后台任务句柄（任务通知、进度、取消与前台服务保活）
    src/reader_selection.rs # Android 阅读页划词菜单控制
    src/lib.rs         # Tauri 命令与插件注册
    src/main.rs        # 桌面端入口
    tauri.conf.json    # updater 公钥与 latest.json endpoints
  scripts/
    make-update-manifest.mjs  # 生成 latest.json 更新清单
    set-version.mjs           # 发布前同步各端版本号
```

## 说明

- 旧版 `windows/` 原生客户端、`web/` 前端与 open-admin 后端已下线移除，Android/Windows 统一使用 `client/`。后台仅保留无端口 worker 容器（知识星球定时同步/回填与提醒邮件），数据统一保存在百度网盘（知识星球 `.db/知识星球/`，提醒 `.db/提醒/reminders.json`，鱼池 `.db/鱼池/stocks.json`），客户端仍可离线读取本机缓存；
- 音乐播放基于 WebView HTMLAudio 解码（APE/WMA 等无法解码的格式会在曲库标出 ⚠ 并在播放前提示），Android 已接入原生前台服务（通知栏/锁屏媒体控制、WakeLock、后台保活），音频焦点仍由系统 WebView 自身处理；音质识别基于 lofty 读取音频属性，均衡器为 Web Audio 可选后处理，不改变源文件。
