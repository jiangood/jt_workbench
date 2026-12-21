# jt-workbench 跨端客户端（Tauri 2 + React + Vite）

面向 Linux / Windows / Android 的个人客户端，**不依赖工作台服务端**，数据以百度网盘为中心：

- 无用户、角色、机构、菜单权限、任务日志等后台功能；
- 无登录账号体系，每台设备直接完成百度网盘 OAuth 授权；
- 百度应用配置、令牌保存在本机应用数据目录（配置文件 0600 权限）；
- 网盘、笔记正文与索引直接调用百度网盘 xpan API；
- 笔记保留本机缓存，可在网盘不可用时查看已同步内容；
- 需要后端的功能（定时任务等）后续统一改为客户端按钮手动触发。

## 第一阶段已实现

- 设置页：百度 AppKey / SecretKey / 产品名称 / 回调地址配置，本机授权、手动回调授权、清除授权；
- 网盘页：列目录、返回上级、刷新、新建文件夹、上传文件（分片上传）、下载、重命名、删除、文本文件预览；
- 笔记页：直接从百度网盘 `笔记/.jt/index.json` 和 Markdown 文件读写；目录、加星、回收站、搜索、本机缓存；
- 加密笔记解锁与保存：兼容逐笔记 `encryptedData` 和整文件 `v1:` AES-GCM 加密格式。

## 百度授权配置

1. 在百度网盘开放平台创建应用，获取 AppKey / SecretKey；产品名称固定为 `个人工作台`（对应网盘 `/apps/个人工作台`），回调地址固定为 `http://127.0.0.1:17890/callback`，在设置页底部只读显示；
2. 在开放平台登记回调地址，例如：`http://127.0.0.1:17890/callback`；
3. 启动客户端，进入「设置」填写并保存；
4. 点击「开始百度授权」，浏览器完成授权后自动回调本机完成授权；
   - 若使用其他回调地址，可在「设置」里点击「打开授权页」，把回调后的完整 URL 或 code 粘贴回客户端完成授权。

## 开发与构建

前置：Node.js 22+、Rust stable（Linux 需 WebKitGTK 4.1 开发库）。

```bash
cd client
npm install --registry=https://registry.npmmirror.com
npm run dev            # Quasar/Vite 开发服务，127.0.0.1:1420
npm run tauri dev      # 启动桌面客户端（会自动拉起 npm run dev）

npm run build          # 构建前端 dist
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri build -- --debug --no-bundle
```

发布打包：

```bash
# Linux / Windows 当前平台
npm run tauri build

# Android（需要 Android SDK / NDK，后续阶段补齐）
npm run tauri android init
npm run tauri android dev
```

## 目录

```text
client/
  src/                 # React 页面（设置 / 网盘 / 笔记）
  src-tauri/
    src/baidu.rs       # 百度 OAuth、令牌刷新、xpan API、分片上传下载
    src/crypto.rs      # 笔记 AES-GCM + PBKDF2 加解密（兼容服务端 v1 格式）
    src/store.rs       # 本机配置/令牌/缓存存储
    src/lib.rs         # Tauri 命令注册
    tauri.conf.json
```

## 说明

- 原 `windows/`、`android/` 原生客户端与 `python/` 服务端仍保留在仓库中，待跨端客户端功能补齐后再下线；
- 旧版 `client/` 的 WebView 嵌入服务端方案已被本目录替代。
