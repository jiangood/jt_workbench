# 笔记（百度网盘）

笔记已完全由客户端管理，数据保存在百度网盘 `/apps/<应用名>/笔记/`：

- `笔记/.jt/index.json`：索引（`v` / `updatedAt` / `folders` / `notes`）。
- `笔记/<目录路径>/<标题>-<noteId前8位>.md`：
  - 明文模式：首行 `<!-- jt-note-meta: <base64(json)> -->`，其后为 Markdown 正文；
  - 加密模式：整文件 `v1:...` AES-GCM 密文，或保留逐笔记 `encryptedData` 密文。
- 客户端（`client/`）直接读取/写入网盘索引与 Markdown，本机应用数据目录保留缓存，支持离线查看；写操作优先直写网盘，失败回退本机缓存待联网同步。服务端 worker 不再提供笔记 API 或同步任务。
