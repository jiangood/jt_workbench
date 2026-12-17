# 桌面与 Android 统一客户端（Tauri 2）

`client/` 是 Windows 桌面端与 Android 端共用的 Tauri 2 客户端：

- 前端构建产物 `web/dist` 由 Tauri 内嵌，运行时由 `https://tauri.localhost` 提供，不再从远端加载 JS/CSS/字体；
- 接口、附件、下载仍直连线上服务（构建期 `JT_API_BASE`，默认 `https://jt.soulsoup.cn`），不再起本地反向代理；
- 页面脚本前注入 `window.__OPEN_ADMIN_API_BASE__`，open-admin 前端据此把 `HttpClient`、`UrlContext`、附件与下载地址指向线上源站；
- 后端 `application-prod.yml` 已配置 `sys.allowed-origins: [https://jt.soulsoup.cn, https://tauri.localhost]` 与 `server.servlet.session.cookie.same-site: none` + `secure: true`。

## 结构

```text
client/
  src-tauri/                  # Tauri 应用（Rust）
    src/lib.rs                # 启动与插件注册
    plugins/jt-shell/         # 自建插件：JS 桥 + Android 原生能力
      bridge.js               # 注入脚本：运行时 API 地址、听书/下载桥、链接处理
      src/lib.rs              # Rust 命令与 mobile_call 转发
      android/                # 复用的 Kotlin 原生能力（TTS/更新/下载/文件预览）
    gen/android/              # Tauri Android 工程（已提交，含签名配置）
  scripts/set-version.mjs     # CI 同步版本号到 client/web
```

## 本地构建

前置条件：

- Rust stable（含 Windows 目标；Android 还需 `rustup target add aarch64-linux-android`）
- Node.js 24
- Android：JDK 21、Android SDK 36、NDK 30（`ANDROID_HOME`、`ANDROID_NDK_HOME`/`NDK_HOME`、`JAVA_HOME`）
- Windows：WebView2 Runtime（Win11 自带）

```bash
# 依赖（web 前端 + client CLI）
cd web && npm ci
cd ../client && npm ci

# Windows 安装包（NSIS）
cd client
npm run tauri build -- --ci --bundles nsis

# Android release APK（仅 arm64-v8a）
cd client
npx tauri android build --ci --apk --target aarch64
```

Android 签名读取 `client/src-tauri/gen/android/keystore.properties`（CI 由 secrets 生成，本文件不入库）：

```properties
storeFile=/absolute/path/to/jtworkbench.jks
storePassword=...
keyAlias=jtworkbench
keyPassword=...
```

包名固定 `com.jt.workbench`，签名与旧版 Android 客户端相同，可直接覆盖安装旧 APK；`versionCode` 由版本号按 `major*1000000 + minor*1000 + patch` 计算。

## 两端能力

- Windows：内嵌前端、系统浏览器打开外链、WebView2 下载/选文件、单窗口；更新检测使用 Tauri Updater（签名校验 `latest.json`，启动 6 秒后静默检查，首页右上角「检查更新」可手动检查）；发现新版本时弹窗确认后打开 GitHub Release 发布页面，由用户自行下载安装包并安装。
- Android：本地 WebView 加载内嵌前端；Kotlin 插件提供听书（前台服务/媒体音量/通知栏/音量增强）、`DownloadManager` 直链下载、blob 分块保存到下载目录、`/file` 预览与系统应用打开、外链跳转、GitHub Release 自动更新（`dataSync` 前台服务后台下载，通知栏进度/取消，最小化或锁屏不中断，校验 SHA-256 后提示安装）、POST 通知权限、第三方 Cookie 允许（跨源登录必需）。
- 第三方 Cookie：`JtShellPlugin.load()` 中显式 `CookieManager.setAcceptThirdPartyCookies(webView, true)`；`https://tauri.localhost` → `https://jt.soulsoup.cn` 的会话 Cookie 依赖此设置。

## CI

`.github/workflows/clients.yml`：push `v*` tag 时并行构建 Windows 安装包和 Android APK，并附加到同一 GitHub Release；`workflow_dispatch` 可手动出包（不附加 Release）。构建前由 `client/scripts/set-version.mjs` 从 tag / `pom.xml` 同步版本号。Windows 更新签名依赖仓库 secrets `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，对应公钥已写入 `src-tauri/tauri.conf.json`；私钥务必离线备份。
