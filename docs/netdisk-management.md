# 网盘管理

客户端直接调用百度网盘 xpan API 管理 `/apps/<产品名称>` 应用目录下的文件：

- 列出目录、返回上级、新建文件夹、重命名、删除、文本文件预览；
- 大文件分片上传（4MB 分片）、下载（支持 Range/断点）；
- 点击 `.epub`/`.pdf` 使用客户端内置阅读器打开，整本离线缓存到应用数据目录；
- 应用 JSON 数据统一放在 `.db/`：`.db/笔记/index.json`、`.db/书籍/book-progress.json`、`.db/知识星球/config.json`、`.db/知识星球/meta.json`、`.db/知识星球/topics/<group>/<YYYY-MM>.json`、`.db/提醒/reminders.json`、`.db/鱼池/stocks.json`；兼容旧版 `工作台数据/` 与分散在 `笔记/.jt/`、`书籍/.jt/`、`知识星球/.jt/`、`提醒/.jt/`、`鱼池/.jt/` 的路径读取，写入统一落到 `.db/`。
- 书籍封面抽取后同步到 `.db/书籍/covers/<书籍ID>__<版本>.jpg`，本机缓存按需回读，保证电脑端与移动端封面一致。
- 服务端发布 Android APK / Windows 安装包时会同时分片备份到 `应用/android/<APK 文件名>`、`应用/windows/<安装包文件名>`，并写入 `应用/android/latest.json`、`应用/windows/latest.json` 发布元数据，清理上一版本副本；网盘未授权或备份失败不影响服务端本地发布（响应 `netdisk.uploaded` 标记结果）。
- 客户端更新来源支持选择「百度网盘」：读取网盘 `应用/android/latest.json` 或 `应用/windows/latest.json`，再从同目录分片下载安装包（校验 SHA256；Windows 额外校验 Tauri 更新签名）。
- 内容目录：书籍 `书籍/`、`书籍/已读完/`；音乐 `音乐/`；笔记 `笔记/`；知识星球图片 `知识星球图片/`。
