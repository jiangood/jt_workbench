# 笔记网盘化与客户端 SQLite 说明

## 后端已提供的网盘导出

配置项（系统参数 → 笔记）：

- `note.encrypt-password`：网盘笔记文件加密密码（secret）。配置后写入网盘「笔记」目录的正文文件使用 AES-GCM（`v1:` 前缀，与旧加密笔记格式一致）加密；留空则写明文 Markdown。
- 存储后端需为百度网盘（`storage.store-type=BAIDU`）。

目录结构（相对于百度网盘 `/apps/<应用名>/`）：

- `笔记/.jt/index.json`：索引
  - `v` / `updatedAt`
  - `folders`: `[{id, name, parentId, seq}]`
  - `notes`: `{<noteId>: {id, title, folderId, readState, category, sourceType, sourceTopicId, sourceUrl, attachments, encrypted, encryptedData, starred, deletedAt, createTime, updateTime, file}}`
- `笔记/<目录路径>/<标题>-<noteId前8位>.md`：
  - 明文模式：首行 `<!-- jt-note-meta: <base64(json)> -->`，其后为 Markdown 正文；加密笔记正文为空，`encryptedData` 保留原逐笔记密文。
  - 加密模式（配置了 `note.encrypt-password`）：整个文件密文 `v1:...`，解密后为 `{"meta": {...}, "content": "..."}`。

同步行为：

- 笔记创建/更新/删除/恢复/彻底删除/清空回收站/加星、目录增删改后自动同步受影响文件与索引（失败只记日志，不阻断业务）。
- 标题或目录变化时自动移动文件（新路径写入后删除旧文件）；彻底删除与清空回收站只保留索引/文件清理。
- 应用启动（百度网盘已授权）后台任务 `_start_note_netdisk_export` 会先执行幂等导入（网盘 → 本地缓存，按笔记 `updateTime` 保护本地较新数据），再执行幂等全量导出（本地 → 网盘）。
- 手动触发导出：`POST /api/note/netdisk/sync`（`note:edit`）；手动恢复/重建本地缓存：`POST /api/note/netdisk/import`，可选 `{"replace": true}` 清理网盘中不存在的本地笔记/目录。
- 当前无加密笔记时可放心迁移；若以后存在逐笔记加密（`encryptedData`），导出时会原样保留密文，外层 `note.encrypt-password` 可再包一层加密。
- 读前同步：`/api/note/page`、`/info`、`/unlock`、`/folders` 读取前会检查网盘索引 `mtime/size`（`refresh_if_changed`），检测到其他端修改时先强制从网盘重新拉取索引与文件（绕过本地缓存）再更新本地缓存表，随后正常查询。

## 客户端 SQLite（Android/Windows 已实现本地缓存）

- Android：`data/NoteLocalStore.kt`（SQLiteOpenHelper，库 `jt_notes_cache.db`）；`JtApi` 读取笔记时先通过百度票据拉取 `笔记/.jt/index.json` 与 `.md` 写入本地库，按标题/正文做本地 LIKE 搜索与离线打开；网盘/后端均不可用时回退 SQLite 缓存。
- Windows：`JtWorkbench.Core/NoteLocalStore.cs`（Microsoft.Data.Sqlite，默认 `%LOCALAPPDATA%\\JtWorkbench\\notes-cache.db`）；`JtApiClient` 同样先同步网盘索引/文件，失败回退后端 API，再失败回退 SQLite 缓存。
- 写操作（新建/编辑/删除/加星/文件夹）优先直写网盘索引/Markdown（个人使用场景不做并发冲突合并；以最后写入为准），成功后更新本地 SQLite；网盘不可用/旧后端/加密笔记时回退现有后端 API；离线写暂不支持。
- 加密笔记（逐笔记密文或 `note.encrypt-password` 外层 `v1:` 密文）本地不解密，标记为加密并在打开时回退后端解锁 API。

## 客户端 SQLite 能解决什么

可以，但定位应是**可从网盘重建的本地派生缓存/索引**，不是新的真源（真源仍是网盘「笔记」文件 + 索引）：

1. 本地全文检索：SQLite FTS5 对标题/正文建索引，搜索无需请求后端。
2. 离线缓存与快速列表：缓存笔记元数据、正文、目录树，分页排序本地完成。
3. 同步元数据：记录 `id ↔ 网盘文件 key ↔ 版本(updatedAt/mtime/size)`、本地变更队列（dirty）与冲突基线。
4. 附件/图片索引：缓存 objectName、大小、本地文件路径。

不能替代后端/网盘的部分：

- 多端冲突合并仍需基于 `updatedAt`/设备 ID 的规则；SQLite 只是帮助检测冲突。
- 加密密码按当前设定在后端配置项中；若客户端直读加密文件，需要由后端授权接口下发（或客户端另存本地口令）。
- Web 不能直接使用 SQLite（可用 IndexedDB 或继续走后端/网盘票据代理）；Android 可用原生 SQLite/Room，Windows 可用 Microsoft.Data.Sqlite。

推荐同步流程：

1. 登录后取百度票据，直接拉取 `笔记/.jt/index.json` 与变更文件（或增量按 `updatedAt`）。
2. 写入本地 SQLite（`notes`/`folders`/`note_fts`/`sync_state`），按 `mtime/size/updatedAt` 判断是否重建。
3. 本地编辑先写 SQLite + 待同步队列，再通过网盘上传接口写回 Markdown 文件并更新索引；冲突按时间戳提示用户选择。
4. SQLite 损坏或新设备时清空本地库，从网盘重新拉取即可恢复。
