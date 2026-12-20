# 网盘管理（多端）与 Windows 盘符挂载

网盘管理基于现有百度网盘存储后端（`storage.store-type: BAIDU` + 已完成授权），操作范围为 `/apps/<产品名称>` 应用目录下的全部文件与文件夹。

## 后端接口

权限码定义在 `resources/menu-jt.yml`（菜单「网盘」，`netdisk:read` / `netdisk:edit`）：

| 接口 | 权限 | 说明 |
| --- | --- | --- |
| `GET /api/netdisk/list?dir=` | `netdisk:read` | 列出目录（`dir` 为相对应用根目录的路径，空为根） |
| `GET /api/netdisk/stat?path=` | `netdisk:read` | 查询文件/目录信息，不存在返回 `data: null` |
| `POST /api/netdisk/mkdir` `{dir, name}` | `netdisk:edit` | 新建文件夹（同名拒绝） |
| `POST /api/netdisk/rename` `{path, name}` | `netdisk:edit` | 重命名（同目录，同名拒绝） |
| `POST /api/netdisk/delete` `{paths: [...]}` | `netdisk:edit` | 删除文件/文件夹（自适应同步/异步删除） |
| `POST /api/netdisk/upload/prepare` `{dir, filename, size, overwrite?}` | `netdisk:edit` | 创建分片上传会话（默认同名拒绝，`overwrite` 仅供挂载写回等覆盖场景） |
| `POST /api/netdisk/upload/chunk?uploadId=&index=` | `netdisk:edit` | 上传 4MB 分片（原始二进制 body） |
| `POST /api/netdisk/upload/complete` `{uploadId}` | `netdisk:edit` | 合并并写回百度网盘 |
| `POST /api/netdisk/upload/abort` `{uploadId}` | `netdisk:edit` | 放弃上传并清理会话 |
| `GET/HEAD /api/netdisk/download?path=&inline=` | `netdisk:read` | 流式下载/在线读取，支持 `Range` |

## 客户端

- **Web**：`/netdisk` 页面支持目录浏览、新建文件夹、多文件分片上传、下载、重命名、删除。
- **Android**：首页采用「功能区 + 网盘」布局（无底部导航）：顶部功能区提供音乐、书籍、笔记、提醒、设置入口，点击进入对应页面并可返回首页；下方为完整网盘文件管理，进入 `音乐`/`书籍` 等文件夹按普通文件管理处理。网盘采用扁平列表与面包屑/返回上级，顶部只保留「上传」与「更多」菜单（新建文件夹、刷新），行内「更多」仅保留重命名/删除；上传支持 SAF 多选（前台服务 `TransferService` 通知保活，服务端分片上传）。点击 `.epub` 文件直接用内置阅读器打开（支持 `知识星球` 目录自动生成的星球 EPUB，按网盘文件版本自动更新本地缓存），其他文件下载到系统选择位置。
- **Windows**：侧栏以「网盘」为主页面（保留笔记/提醒/设置），进入 `书籍` 文件夹默认展示书籍视图，顶部可切换为网盘视图；`音乐` 等目录按普通网盘文件夹管理（不再内置音乐播放）。网盘视图采用扁平列表，顶部只保留「上传文件」与「更多」菜单（下载/重命名/删除、新建文件夹、挂载到盘符、文件夹同步、刷新），右键菜单保留常用操作；上传支持分片与进度显示，并支持「挂载到盘符」与「文件夹同步…」。文件夹同步为单向镜像（云端为准）：选择网盘文件夹与本地文件夹后扫描差异，下载新增/变更文件、删除本地多余文件与目录，本地修改会被云端版本覆盖；同步状态记录在 `%LOCALAPPDATA%\JtWorkbench\folder-sync`。双击或右键「阅读」`.epub` 文件用内置阅读器打开，其余文件继续下载。

## Windows 盘符挂载（WinFsp）

- 使用开源 [WinFsp](https://winfsp.dev/) 的用户态文件系统（NuGet `winfsp.net`）将百度网盘应用目录映射为本地盘符（如 `X:`），无需 WebView/rclone。
- 首次使用前需安装 WinFsp 驱动（挂载对话框提供下载页链接；检测 `%SystemRoot%\System32\winfsp-x64.dll`）。
- 读写行为：目录/文件信息实时调用 `/api/netdisk/*`；读取首次下载到 `%LOCALAPPDATA%\JtWorkbench\netdisk-mount` 缓存；写入先落本地临时文件，Flush/Cleanup 时通过 4MB 分片上传覆盖回网盘。新建文件重命名在未上传时仅更新本地路径，关闭时按新文件名上传。
- 退出登录、会话失效或关闭应用时自动卸载全部盘符。
