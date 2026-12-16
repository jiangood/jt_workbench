# Android 客户端（WebView 壳）

个人自用的 Android 客户端：加载线上 Web 工作台，补齐原生上传、下载、附件打开、返回键、安全区等能力。不打包前端资源，Web/后端照常发布。

## 参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `appUrl` / `APP_URL` | `https://jt.soulsoup.cn` | 线上地址，必须 HTTPS；`-PappUrl=...` 或环境变量覆盖 |
| `versionName` | 读取根 `pom.xml` | 与后端版本保持一致 |
| `versionCode` | `major*1000000 + minor*1000 + patch` | 例：2.0.127 → 2000127 |

`compileSdk/targetSdk 36`（Android 16），`minSdk 36`：**只支持 Android 16 及以上**。

## 本地构建

需要 JDK 21 和 Android SDK 36：

```bash
cd android
./gradlew :app:assembleRelease -PappUrl=https://你的域名
```

产物：`android/app/build/outputs/apk/release/app-release.apk`。

签名配置读取 `android/keystore.properties`（已 gitignore）：

```properties
storeFile=.keystore/jtworkbench.jks
storePassword=...
keyAlias=jtworkbench
keyPassword=...
```

`storeFile` 相对 `android/` 解析，也可以写绝对路径。**keystore 必须备份**，换了签名无法覆盖安装。

## GitHub Actions（推荐）

`.github/workflows/android.yml` 在 push `vX.Y.Z` tag 时自动触发，与 `release.yml` 并行：

1. 版本号取自 tag（去掉 `v`），服务地址取仓库变量 `APP_URL`；
2. APK 构建完成后作为 artifact 上传，并附加到 `release.yml` 创建的同一个 `vX.Y.Z` Release；
3. 也可 Actions → `android-apk` → Run workflow 手动出包（此时 `version_name` 留空读取 `pom.xml`）。

需要的 Repository secrets：

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

Repository variable：`APP_URL`。

## 已实现

- 自动检查更新：启动时必查、正常每 15 分钟最多一次、失败 5 分钟后重试；阅读页「更多 → 检查更新」可手动触发。应用直接查询 GitHub Releases 并下载 APK，下载后校验 SHA-256，再调起系统安装器；不经过工作台后端
- 听书：系统原生 TTS 朗读书籍 / 知识星球专栏，支持从当前段落开始、自动续读下一章、0.8x–2x 语速、标准/增强/强力音量、暂停/继续/停止；优先走媒体音量流并支持音量增强，前台服务保证锁屏后继续朗读，通知栏可暂停/继续/停止；边听边看时用背景色高亮当前句并滚动跟随
- Cookie 持久化登录，冷启动免登录；退出时 flush
- `<input type=file>` 上传（笔记附件、知识星球文件、EPUB 等，支持多选）
- 直链下载走系统 `DownloadManager`，自动带 Cookie 和 `X-Browser-Fingerprint`
- blob 下载（股票导出等）通过注入脚本 + `WebMessageListener` 分块保存到系统下载目录
- 同源 `/file/...` 附件：图片/文本在 WebView 打开，其他下载后用系统应用打开
- 外链交系统浏览器；同域链接留在 WebView
- 返回键 / 预测性返回、双击退出
- edge-to-edge 安全区（状态栏、导航栏、刘海、输入法）
- 断网/SSL 错误原生重试页

## 排查

- 自动更新首次会请求「安装未知应用」权限，授予后返回应用会自动继续下载；更新包会校验 SHA-256。
- 听书提示「未安装语音引擎 / 缺少中文语音包」：到系统设置 → 语言和输入法 → 文字转语音输出，选择/安装系统语音引擎并下载中文语音；应用已声明 Android 11+ 所需的 TTS 服务查询。
- 听书声音偏小：先确认系统媒体音量，再在阅读页「更多 → 音量」选择「增强 / 强力」；应用内听书已显式走媒体音量流并支持软件增益，音量增强不可用时按原音量继续播放，合成或播放失败时回退为系统直读。
- Debug 包可用 `chrome://inspect` 调试 WebView（release 关闭了调试）。
- 下载失败先确认线上是 HTTPS、Cookie 未过期、目标地址允许 `DownloadManager` 携带 Cookie。
- 若附件无法打开，通常是系统没有对应查看器（尤其 PDF），安装一个文件/PDF 应用即可。
