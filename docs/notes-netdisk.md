# 笔记（百度网盘）

笔记已完全由客户端管理，笔记文件保存在百度网盘 `/apps/<应用名>/笔记/`，索引统一放在 `/apps/<应用名>/.db/笔记/index.json`：

- `.db/笔记/index.json`：索引（`v` / `updatedAt` / `folders` / `notes`）；`folders[]` 通过 `seq` 字段控制同级文件夹排序（升序）；首次读取兼容旧路径 `笔记/.jt/index.json` 并自动复制到新路径。
- `笔记/<目录路径>/<标题>-<noteId前8位>.md`：
  - 明文模式：首行 `<!-- jt-note-meta: <base64(json)> -->`，其后为 Markdown 正文；
  - 加密模式：整文件 `v1:...` AES-GCM 密文，或保留逐笔记 `encryptedData` 密文。
- 客户端（`client/`）读写网盘索引与 Markdown，本机应用数据目录保留缓存；打开页面优先读取本机缓存，手动点击「刷新」才同步网盘索引，写操作优先直写网盘，失败回退本机缓存待联网同步。
