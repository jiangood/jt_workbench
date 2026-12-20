package com.jt.workbench.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.jt.workbench.BuildConfig
import com.jt.workbench.StorageMigrationRunner
import com.jt.workbench.UpdateDownloadService
import com.jt.workbench.UpdateDownloadTracker
import com.jt.workbench.migrationFormatBytes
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
fun SettingsScreen(
    api: JtApi,
    user: UserInfo,
    onLogout: () -> Unit,
    onBack: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var updateMessage by remember { mutableStateOf<String?>(null) }
    var updateIsError by remember { mutableStateOf(false) }
    var updateUrl by remember { mutableStateOf<String?>(null) }
    var updateVersion by remember { mutableStateOf<String?>(null) }
    var checking by remember { mutableStateOf(false) }
    var preparingDownload by remember { mutableStateOf(false) }
    var readyApk by remember { mutableStateOf<File?>(null) }
    var installMessage by remember { mutableStateOf<String?>(null) }
    var installIsError by remember { mutableStateOf(false) }
    var confirmLogout by remember { mutableStateOf(false) }
    val downloadState by UpdateDownloadTracker.state.collectAsState()
    val migrationState by StorageMigrationRunner.state.collectAsState()
    val requestTransferNotifications = rememberTransferNotificationRequester()
    val canMigrate = user.hasPermission("sys-config:update")
    val downloading = downloadState.active || preparingDownload
    val downloadPercent = if (downloadState.active) downloadState.percent else null
    val notifyPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}

    val http = remember {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(180, TimeUnit.SECONDS)
            .build()
    }

    LaunchedEffect(downloadState.active, downloadState.completed, downloadState.error) {
        if (downloadState.active) {
            preparingDownload = false
            readyApk = null
        } else if (downloadState.completed) {
            preparingDownload = false
            readyApk = downloadState.apkPath?.let { File(it) }
        } else if (downloadState.error != null) {
            preparingDownload = false
        }
    }

    val shownInstallMessage = when {
        downloadState.active -> downloadStatus(downloadState.received, downloadState.total)
        downloadState.error != null -> downloadState.error
        downloadState.completed -> "下载完成，点击「立即安装」"
        else -> installMessage
    }
    val shownInstallIsError = when {
        downloadState.active || downloadState.completed -> false
        downloadState.error != null -> true
        else -> installIsError
    }
    val currentReadyApk = readyApk
        ?: if (downloadState.completed) downloadState.apkPath?.let { File(it) } else null

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "设置", onBack = onBack)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            SettingsCard(title = "账号") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier
                            .size(48.dp)
                            .background(MaterialTheme.colorScheme.primaryContainer, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        val displayName = user.name.ifBlank { user.account }
                        val initial = displayName.trim().take(1).uppercase()
                        if (initial.isNotBlank()) {
                            Text(
                                initial,
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.Bold,
                                color = MaterialTheme.colorScheme.onPrimaryContainer,
                            )
                        } else {
                            Icon(
                                Icons.Outlined.Person,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onPrimaryContainer,
                            )
                        }
                    }
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            user.name.ifBlank { user.account.ifBlank { "未设置名称" } },
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (user.name.isNotBlank() && user.account.isNotBlank()) {
                            Text(
                                user.account,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Text(
                            "登录状态长期保持；退出登录或连续 180 天未使用后需要重新登录。",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
            }

            SettingsCard(title = "服务与版本") {
                Text(
                    "服务地址",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(BuildConfig.API_BASE, style = MaterialTheme.typography.bodyMedium)
                Spacer(Modifier.height(8.dp))
                Text(
                    "当前版本：${BuildConfig.VERSION_NAME}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    "个人工作台 Android 客户端 · 笔记、书籍、音乐与提醒",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            if (canMigrate) {
                SettingsCard(title = "历史存储迁移（临时）") {
                    Text(
                        "使用手机网络在后台并发（${StorageMigrationRunner.CONCURRENCY} 个任务，独立线程预取任务队列）把旧存储文件下载并直传百度网盘，不占用服务器带宽；支持断线续传，切到后台或锁屏后继续运行。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(8.dp))
                    val totalTasks = migrationState.totalTasks
                    val overall = migrationState.overallProgress
                    if (migrationState.running || overall != null) {
                        if (overall != null) {
                            LinearProgressIndicator(
                                progress = { overall.coerceIn(0f, 1f) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        } else {
                            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                        }
                        Spacer(Modifier.height(6.dp))
                    }
                    if (totalTasks != null && totalTasks > 0) {
                        val percent = overall?.let { (it * 100f).toInt().coerceIn(0, 100) }
                            ?: ((migrationState.attempted * 100) / totalTasks).coerceIn(0, 100)
                        Text(
                            "总体进度：${migrationState.attempted} / $totalTasks（$percent%）",
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                    if (!migrationState.message.isNullOrBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            migrationState.message ?: "",
                            style = MaterialTheme.typography.bodySmall,
                            color = if (migrationState.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    val activeTasks = migrationState.activeTasks
                    if (activeTasks.isNotEmpty()) {
                        Spacer(Modifier.height(6.dp))
                        activeTasks.take(StorageMigrationRunner.CONCURRENCY).forEach { task ->
                            val detail = buildString {
                                append(task.filename.take(28))
                                append(" · ")
                                append(task.stage)
                                val percent = task.percent
                                if (percent != null) {
                                    append(" $percent%")
                                } else if (task.bytes > 0L) {
                                    append(" ${migrationFormatBytes(task.bytes)}")
                                }
                            }
                            Text(
                                detail,
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                            )
                        }
                    }
                    if (migrationState.processed > 0 || migrationState.failed > 0 || migrationState.skipped > 0) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            buildString {
                                append("已完成 ${migrationState.processed} · 跳过 ${migrationState.skipped} · 失败 ${migrationState.failed}")
                                if (migrationState.completedBytes > 0L) {
                                    append(" · 已传输 ${migrationFormatBytes(migrationState.completedBytes)}")
                                }
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            enabled = !migrationState.running,
                            onClick = {
                                requestTransferNotifications()
                                StorageMigrationRunner.start(context)
                            },
                            modifier = Modifier.weight(1f),
                        ) { Text(if (migrationState.done) "重新检查迁移" else "开始迁移") }
                        if (migrationState.running) {
                            OutlinedButton(
                                onClick = { StorageMigrationRunner.stop(context) },
                                modifier = Modifier.weight(1f),
                            ) { Text("停止") }
                        }
                    }
                }
            }

            SettingsCard(title = "应用更新") {
                if (updateMessage != null) {
                    StatusBanner(
                        message = updateMessage ?: "",
                        isError = updateIsError,
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                }
                if (shownInstallMessage != null) {
                    StatusBanner(
                        message = shownInstallMessage,
                        isError = shownInstallIsError,
                        modifier = Modifier.padding(bottom = 8.dp),
                    )
                }
                if (downloading) {
                    val percent = downloadPercent
                    if (percent != null) {
                        LinearProgressIndicator(
                            progress = { percent / 100f },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    } else {
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                    Spacer(Modifier.height(8.dp))
                }
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        enabled = !checking && !downloading,
                        onClick = {
                            checking = true
                            updateIsError = false
                            updateMessage = "正在检查更新…"
                            updateUrl = null
                            UpdateDownloadTracker.reset()
                            readyApk = null
                            installMessage = null
                            installIsError = false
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
                                        updateIsError = true
                                        updateMessage = "未找到发布版本"
                                    } else if (!isNewer(tag, BuildConfig.VERSION_NAME)) {
                                        updateMessage = "已是最新版本（$tag）"
                                    } else if (apkUrl.isNullOrBlank()) {
                                        updateIsError = true
                                        updateMessage = "发现新版本 $tag，但 Release 中没有 APK 资产"
                                        updateUrl = htmlUrl.takeIf { it.isNotBlank() }
                                    } else {
                                        updateMessage = "发现新版本 $tag"
                                        updateVersion = tag
                                        updateUrl = apkUrl
                                        val cached = File(File(context.cacheDir, "updates"), "jt-workbench-$tag.apk")
                                        if (cached.isFile && cached.length() > 0) {
                                            readyApk = cached
                                            installMessage = "已下载更新包，点击「立即安装」"
                                        }
                                    }
                                } catch (e: Throwable) {
                                    updateIsError = true
                                    updateMessage = e.message ?: "检查更新失败"
                                } finally {
                                    checking = false
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text(if (checking) "检查中…" else "检查更新") }

                    val url = updateUrl
                    val version = updateVersion
                    if (!url.isNullOrBlank() && version != null && currentReadyApk == null) {
                        Button(
                            enabled = !downloading,
                            onClick = {
                                preparingDownload = true
                                readyApk = null
                                installIsError = false
                                installMessage = "准备下载更新包…"
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                                    context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                                ) {
                                    runCatching { notifyPermission.launch(Manifest.permission.POST_NOTIFICATIONS) }
                                }
                                val dir = File(context.cacheDir, "updates").apply { mkdirs() }
                                val target = File(dir, "jt-workbench-$version.apk")
                                UpdateDownloadService.start(context, url, version, target)
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(if (downloading) "下载中…" else "下载更新") }
                    }

                    val apk = currentReadyApk
                    if (apk != null) {
                        Button(
                            onClick = {
                                try {
                                    if (!context.packageManager.canRequestPackageInstalls()) {
                                        installIsError = false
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
                                    installIsError = true
                                    installMessage = e.message ?: "无法调起安装器"
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("立即安装") }
                    }
                }
            }

            OutlinedButton(
                onClick = { confirmLogout = true },
                modifier = Modifier.fillMaxWidth().height(48.dp),
            ) {
                Text("退出登录", color = MaterialTheme.colorScheme.error)
            }
        }
    }

    if (confirmLogout) {
        AlertDialog(
            onDismissRequest = { confirmLogout = false },
            title = { Text("退出登录") },
            text = { Text("退出后需要重新输入账号密码登录，本地已下载的书籍与音乐缓存会保留。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmLogout = false
                    scope.launch {
                        runCatching { api.logout() }
                        onLogout()
                    }
                }) { Text("退出登录", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { confirmLogout = false }) { Text("取消") } },
        )
    }
}

@Composable
private fun SettingsCard(
    title: String,
    content: @Composable () -> Unit,
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
        shape = RoundedCornerShape(16.dp),
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Text(
                title,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(bottom = 8.dp),
            )
            content()
        }
    }
}
