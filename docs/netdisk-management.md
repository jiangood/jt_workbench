# 网盘管理

客户端直接调用百度网盘 xpan API 管理 `/apps/<产品名称>` 应用目录下的文件：

- 列出目录、返回上级、新建文件夹、重命名、删除、文本文件预览；
- 大文件分片上传（4MB 分片）、下载（支持 Range/断点）；
- 点击 `.epub`/`.pdf` 使用客户端内置阅读器打开，整本离线缓存到应用数据目录；
- 应用 JSON 数据统一放在 `.db/`：`.db/笔记/index.json`、`.db/书籍/book-progress.json`、`.db/知识星球/config.json`、`.db/知识星球/meta.json`、`.db/知识星球/topics/<group>.json`、`.db/提醒/reminders.json`、`.db/鱼池/stocks.json`；兼容旧版 `工作台数据/` 与分散在 `笔记/.jt/`、`书籍/.jt/`、`知识星球/.jt/`、`提醒/.jt/`、`鱼池/.jt/` 的路径读取，写入统一落到 `.db/`。
- 内容目录：书籍 `书籍/`、`书籍/已读完/`；音乐 `音乐/`；笔记 `笔记/`；知识星球图片 `知识星球图片/`。
- 旧 Web 端 `/netdisk` 与旧 Windows 客户端盘符挂载已随旧后端/Windows 客户端下线。
