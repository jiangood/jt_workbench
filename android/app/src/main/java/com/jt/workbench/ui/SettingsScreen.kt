package com.jt.workbench.ui

import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.jt.workbench.BuildConfig
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UserInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.concurrent.TimeUnit

private const val RELEASES_API = "https://api.github.com/repos/jiangood/jt_workbench/releases/latest"

private fun versionParts(value: String): List<Int> =
    value.trim().removePrefix("v").substringBefore('-').split('.').mapNotNull { it.toIntOrNull() }

private fun isNewer(latest: String, current: String): Boolean {
    val a = versionParts(latest)
    val b = versionParts(current)
    for (i in 0 until maxOf(a.size, b.size)) {
        val x = a.getOrElse(i) { 0 }
        val y = b.getOrElse(i) { 0 }
        if (x != y) return x > y
    }
    return false
}

private fun formatBytes(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    if (mb < 1024) return String.format(Locale.US, "%.1f MB", mb)
    return String.format(Locale.US, "%.2f GB", mb / 1024.0)
}

private fun downloadStatus(received: Long, total: Long): String =
    if (total > 0) {
        val percent = (received * 100 / total).coerceIn(0, 100)
        "正在下载更新包… $percent%（${formatBytes(received)} / ${formatBytes(total)}）"
    } else {
        "正在下载更新包… ${formatBytes(received)}"
    }

@Composable
fun SettingsScreen(api: JtApi, user: UserInfo, onLogout: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var updateMessage by remember { mutableStateOf<String?>(null) }
    var updateUrl by remember { mutableStateOf<String?>(null) }
    var updateVersion by remember { mutableStateOf<String?>(null) }
    var checking by remember { mutableStateOf(false) }
    var downloading by remember { mutableStateOf(false) }
    var downloadPercent by remember { mutableStateOf<Float?>(null) }
    var readyApk by remember { mutableStateOf<File?>(null) }
    var installMessage by remember { mutableStateOf<String?>(null) }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }

    val http = remember {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(180, TimeUnit.SECONDS)
            .build()
    }

    Column(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("设置", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("当前账号", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.height(4.dp))
                Text(user.name.ifBlank { user.account }, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                if (user.account.isNotBlank()) {
                    Text(user.account, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("服务地址", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.height(4.dp))
                Text(BuildConfig.API_BASE, style = MaterialTheme.typography.bodyMedium)
                Spacer(Modifier.height(10.dp))
                Text("客户端版本 ${BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.height(4.dp))
                Text(
                    "登录状态长期保持；退出登录或连续 180 天未使用后需要重新登录。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        Card(modifier = Modifier.fillMaxWidth()) {
            Column(modifier = Modifier.padding(16.dp)) {
                Text("应用更新", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.height(4.dp))
                if (updateMessage != null) {
                    Text(updateMessage ?: "", style = MaterialTheme.typography.bodySmall)
                }
                if (installMessage != null) {
                    Text(installMessage ?: "", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
                }
                if (downloading) {
                    Spacer(Modifier.height(8.dp))
                    val percent = downloadPercent
                    if (percent != null) {
                        LinearProgressIndicator(
                            progress = { percent / 100f },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    } else {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                }
                Spacer(Modifier.height(8.dp))
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        enabled = !checking && !downloading,
                        onClick = {
                            checking = true
                            updateMessage = "正在检查更新…"
                            updateUrl = null
                            readyApk = null
                            installMessage = null
                            scope.launch {
                                try {
                                    val result = withContext(Dispatchers.IO) {
                                        val request = Request.Builder()
                                            .url(RELEASES_API)
                                            .header("Accept", "application/vnd.github+json")
                                            .header("User-Agent", "JtWorkbench-Android/${BuildConfig.VERSION_NAME}")
                                            .build()
                                        http.newCall(request).execute().use { response ->
                                            if (!response.isSuccessful) error("检查更新失败（HTTP ${response.code}）")
                                            val json = JSONObject(response.body?.string().orEmpty())
                                            val tag = json.optString("tag_name").trim()
                                            val assets = json.optJSONArray("assets")
                                            var apkUrl: String? = null
                                            if (assets != null) {
                                                for (i in 0 until assets.length()) {
                                                    val asset = assets.getJSONObject(i)
                                                    if (asset.optString("name").endsWith(".apk", ignoreCase = true)) {
                                                        apkUrl = asset.optString("browser_download_url")
                                                        break
                                                    }
                                                }
                                            }
                                            Triple(tag, apkUrl, json.optString("html_url"))
                                        }
                                    }
                                    val (tag, apkUrl, htmlUrl) = result
                                    if (tag.isBlank()) {
                                        updateMessage = "未找到发布版本"
                                    } else if (!isNewer(tag, BuildConfig.VERSION_NAME)) {
                                        updateMessage = "已是最新版本（$tag）"
                                    } else if (apkUrl.isNullOrBlank()) {
                                        updateMessage = "发现新版本 $tag，但 Release 中没有 APK 资产"
                                        updateUrl = htmlUrl.takeIf { it.isNotBlank() }
                                    } else {
                                        updateMessage = "发现新版本 $tag"
                                        updateVersion = tag
                                        updateUrl = apkUrl
                                    }
                                } catch (e: Throwable) {
                                    updateMessage = e.message ?: "检查更新失败"
                                } finally {
                                    checking = false
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text(if (checking) "检查中…" else "检查更新") }

                    val url = updateUrl
                    if (!url.isNullOrBlank() && updateVersion != null && readyApk == null) {
                        Button(
                            enabled = !downloading,
                            onClick = {
                                downloading = true
                                downloadPercent = null
                                installMessage = "正在下载更新包…"
                                scope.launch {
                                    try {
                                        val apk = withContext(Dispatchers.IO) {
                                            val dir = File(context.cacheDir, "updates").apply { mkdirs() }
                                            val target = File(dir, "jt-workbench-${updateVersion}.apk")
                                            val request = Request.Builder().url(url).header("User-Agent", "JtWorkbench-Android/${BuildConfig.VERSION_NAME}").build()
                                            http.newCall(request).execute().use { response ->
                                                if (!response.isSuccessful) error("下载失败（HTTP ${response.code}）")
                                                val body = response.body ?: error("下载失败")
                                                val total = body.contentLength().takeIf { it > 0 } ?: -1L
                                                var received = 0L
                                                var lastReport = 0L
                                                fun report(force: Boolean) {
                                                    val now = System.currentTimeMillis()
                                                    if (!force && now - lastReport < 100) return
                                                    lastReport = now
                                                    val percent = if (total > 0) {
                                                        (received * 100f / total).coerceIn(0f, 100f)
                                                    } else {
                                                        null
                                                    }
                                                    mainHandler.post {
                                                        downloadPercent = percent
                                                        installMessage = downloadStatus(received, total)
                                                    }
                                                }
                                                report(true)
                                                body.byteStream().use { input ->
                                                    target.outputStream().use { output ->
                                                        val buffer = ByteArray(64 * 1024)
                                                        while (true) {
                                                            val read = input.read(buffer)
                                                            if (read < 0) break
                                                            output.write(buffer, 0, read)
                                                            received += read
                                                            report(false)
                                                        }
                                                    }
                                                }
                                                report(true)
                                                target
                                            }
                                        }
                                        downloadPercent = null
                                        readyApk = apk
                                        installMessage = "下载完成，点击「立即安装」"
                                    } catch (e: Throwable) {
                                        downloadPercent = null
                                        installMessage = e.message ?: "下载失败"
                                    } finally {
                                        downloading = false
                                    }
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(if (downloading) "下载中…" else "下载更新") }
                    }

                    val apk = readyApk
                    if (apk != null) {
                        Button(
                            onClick = {
                                try {
                                    if (!context.packageManager.canRequestPackageInstalls()) {
                                        installMessage = "请在系统设置中允许本应用安装未知应用后返回再点击安装"
                                        val intent = Intent(
                                            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                            Uri.parse("package:${context.packageName}"),
                                        )
                                        context.startActivity(intent)
                                        return@Button
                                    }
                                    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
                                    val intent = Intent(Intent.ACTION_VIEW)
                                        .setDataAndType(uri, "application/vnd.android.package-archive")
                                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                                    context.startActivity(intent)
                                } catch (e: Throwable) {
                                    installMessage = e.message ?: "无法调起安装器"
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("立即安装") }
                    }
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Button(
            onClick = {
                scope.launch {
                    api.logout()
                    onLogout()
                }
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text("退出登录")
        }
    }
}
