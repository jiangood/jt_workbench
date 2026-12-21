# jt-workbench 跨端客户端（Tauri 2 + React + Vite）

面向 Linux / Windows / Android 的个人客户端，**不依赖工作台服务端**，数据以百度网盘为中心：

- 无用户、角色、机构、菜单权限、任务日志等后台功能；
- 无登录账号体系，每台设备直接完成百度网盘 OAuth 授权；
- 百度应用配置、令牌保存在本机应用数据目录（配置文件 0600 权限）；
- 网盘、笔记正文与索引直接调用百度网盘 xpan API；
- 笔记保留本机缓存，可在网盘不可用时查看已同步内容；
- 需要后端的功能（定时任务等）后续统一改为客户端按钮手动触发。

## 第一阶段已实现

- 设置页：AppKey / SecretKey 配置（产品名称与应用目录只读固定），设备码授权与清除授权；
- 网盘页：列目录、返回上级、刷新、新建文件夹、上传文件（分片上传）、下载、重命名、删除、文本文件预览；
- 笔记页：直接从百度网盘 `笔记/.jt/index.json` 和 Markdown 文件读写；目录、加星、回收站、搜索、本机缓存；
- 加密笔记解锁与保存：兼容逐笔记 `encryptedData` 和整文件 `v1:` AES-GCM 加密格式；
- 版本更新：设置页自动检查 / 手动检查新版本；桌面端使用 Tauri 官方 `tauri-plugin-updater`（签名校验 `latest.json`，Windows 启动 NSIS 安装程序，Linux 自动安装 deb / 替换 AppImage 后重启），Android 打开发布页下载 APK。

## 百度授权配置

1. 在百度网盘开放平台创建应用，获取 AppKey / SecretKey；产品名称固定为 `个人工作台`（对应网盘 `/apps/个人工作台`）；
2. Android / Windows 客户端已切换为 **设备码授权（Device Code）**，无需配置授权回调地址，也不依赖工作台服务端；
3. 启动客户端进入「设置」，只填写 AppKey / SecretKey 并保存；
4. 点击「开始百度授权」，客户端会展示用户码/二维码并自动打开百度授权页，用手机百度/网盘扫码或输入用户码完成授权即可；客户端自动轮询换取令牌。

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

版本更新与签名：

- 桌面端使用 `tauri-plugin-updater`，配置位于 `src-tauri/tauri.conf.json` 的 `plugins.updater`，默认读取 GitHub Release 最新版的 `latest.json`（`gh-proxy.com` 作为备用地址）；
- 更新包签名使用仓库 secrets `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，对应公钥写入 `tauri.conf.json`；**请勿随意更换密钥**，否则已安装客户端将无法验证后续更新；
- `.github/workflows/clients.yml` 构建 Windows / Linux 安装包时生成 `.sig` 签名，`manifest` 作业通过 `client/scripts/make-update-manifest.mjs` 汇总为 `latest.json` 并附加到 Release；
- Android 不支持 Tauri Updater，设置页检查 GitHub Release 后由浏览器下载 APK。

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
    src/update.rs      # Android GitHub Release 版本检查（桌面端走 tauri-plugin-updater）
    src/lib.rs         # Tauri 命令与插件注册
    tauri.conf.json    # 含 updater 公钥与 latest.json endpoints
  scripts/
    make-update-manifest.mjs  # 生成 latest.json 更新清单
```

## 说明

- 原 `windows/`、`android/` 原生客户端与 `python/` 服务端仍保留在仓库中，待跨端客户端功能补齐后再下线；
- 旧版 `client/` 的 WebView 嵌入服务端方案已被本目录替代。
