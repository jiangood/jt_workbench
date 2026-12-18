package com.jt.workbench

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.util.Locale
import java.util.concurrent.TimeUnit

/** 应用更新包下载状态，供下载服务与设置页面共享。 */
data class UpdateDownloadState(
    val active: Boolean = false,
    val percent: Float? = null,
    val received: Long = 0L,
    val total: Long = -1L,
    val version: String? = null,
    val apkPath: String? = null,
    val completed: Boolean = false,
    val error: String? = null,
)

object UpdateDownloadTracker {
    val state = MutableStateFlow(UpdateDownloadState())

    fun reset() {
        if (!state.value.active) {
            state.value = UpdateDownloadState()
        }
    }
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

/**
 * 应用更新包后台下载服务。
 *
 * <p>使用前台服务 + 进度通知栏，切后台/锁屏/最小化后仍持续下载；通知栏显示进度并支持取消，
 * 下载完成后可直接点击通知栏安装。</p>
 */
class UpdateDownloadService : Service() {

    companion object {
        const val ACTION_START = "com.jt.workbench.update.START"
        const val ACTION_CANCEL = "com.jt.workbench.update.CANCEL"
        const val EXTRA_URL = "url"
        const val EXTRA_VERSION = "version"
        const val EXTRA_TARGET = "target"

        private const val CHANNEL_ID = "jt_update_download"
        private const val NOTIFICATION_ID = 4201

        fun start(context: Context, url: String, version: String, target: File) {
            val intent = Intent(context, UpdateDownloadService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_URL, url)
                .putExtra(EXTRA_VERSION, version)
                .putExtra(EXTRA_TARGET, target.absolutePath)
            context.startForegroundService(intent)
        }

        fun cancel(context: Context) {
            val intent = Intent(context, UpdateDownloadService::class.java)
                .setAction(ACTION_CANCEL)
            context.startService(intent)
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null
    private var foreground = false
    private var wakeLock: PowerManager.WakeLock? = null

    private val http by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(180, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_CANCEL -> {
                cancelDownload()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                val url = intent.getStringExtra(EXTRA_URL)
                val version = intent.getStringExtra(EXTRA_VERSION)
                val target = intent.getStringExtra(EXTRA_TARGET)
                if (url.isNullOrBlank() || version.isNullOrBlank() || target.isNullOrBlank()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                startDownload(url, version, File(target))
                return START_NOT_STICKY
            }
        }
        if (job == null && !foreground) stopSelf()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        job?.cancel()
        job = null
        releaseWakeLock()
        scope.cancel()
        super.onDestroy()
    }

    private fun startDownload(url: String, version: String, target: File) {
        job?.cancel()
        UpdateDownloadTracker.state.value = UpdateDownloadState(active = true, version = version)
        ensureForeground(buildProgressNotification(version, null, 0L, -1L))
        acquireWakeLock()

        val current = scope.launch {
            val part = File(target.parentFile, target.name + ".part")
            try {
                target.parentFile?.mkdirs()
                part.delete()
                val request = Request.Builder()
                    .url(url)
                    .header("User-Agent", "JtWorkbench-Android/${BuildConfig.VERSION_NAME}")
                    .build()
                http.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) error("下载失败（HTTP ${response.code}）")
                    val body = response.body ?: error("下载失败")
                    val total = body.contentLength().takeIf { it > 0 } ?: -1L
                    var received = 0L
                    var lastNotify = 0L
                    fun report(force: Boolean) {
                        val now = System.currentTimeMillis()
                        if (!force && now - lastNotify < 250) return
                        lastNotify = now
                        val percent = if (total > 0) (received * 100f / total).coerceIn(0f, 100f) else null
                        UpdateDownloadTracker.state.value = UpdateDownloadState(
                            active = true,
                            percent = percent,
                            received = received,
                            total = total,
                            version = version,
                        )
                        if (foreground) {
                            notify(buildProgressNotification(version, percent, received, total))
                        }
                    }
                    report(true)
                    body.byteStream().use { input ->
                        part.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            while (true) {
                                if (!isActive) throw CancellationException("cancelled")
                                val read = input.read(buffer)
                                if (read < 0) break
                                output.write(buffer, 0, read)
                                received += read
                                report(false)
                            }
                        }
                    }
                    report(true)
                }
                if (!part.renameTo(target)) error("保存更新包失败")
                finishWithSuccess(version, target)
            } catch (_: CancellationException) {
                part.delete()
            } catch (e: Throwable) {
                part.delete()
                fail(version, e.message ?: "下载失败")
            } finally {
                if (job === coroutineContext[Job]) job = null
            }
        }
        job = current
    }

    private fun cancelDownload() {
        job?.cancel()
        job = null
        UpdateDownloadTracker.state.value = UpdateDownloadState()
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
        stopSelf()
    }

    private fun finishWithSuccess(version: String, apk: File) {
        UpdateDownloadTracker.state.value = UpdateDownloadState(
            version = version,
            apkPath = apk.absolutePath,
            completed = true,
        )
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        notify(buildDoneNotification(version, apk))
        stopSelf()
    }

    private fun fail(version: String, message: String) {
        UpdateDownloadTracker.state.value = UpdateDownloadState(version = version, error = message)
        releaseWakeLock()
        stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        notify(buildErrorNotification(version, message))
        stopSelf()
    }

    /* ---------------- 通知 ---------------- */

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "应用更新下载",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "应用更新包下载进度与完成提示"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun ensureForeground(notification: Notification) {
        if (foreground) {
            notify(notification)
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        foreground = true
    }

    private fun notify(notification: Notification) {
        getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
    }

    private fun openAppIntent(): PendingIntent {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        } ?: Intent()
        return PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
    }

    private fun installPendingIntent(apk: File): PendingIntent {
        val intent = try {
            val uri: Uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apk)
            Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        } catch (_: Throwable) {
            null
        }
        if (intent == null) return openAppIntent()
        return PendingIntent.getActivity(
            this,
            1,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
    }

    private fun buildProgressNotification(
        version: String,
        percent: Float?,
        received: Long,
        total: Long,
    ): Notification {
        val cancel = PendingIntent.getService(
            this,
            2,
            Intent(this, UpdateDownloadService::class.java).setAction(ACTION_CANCEL),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("正在下载更新 $version")
            .setContentText(downloadStatus(received, total))
            .setContentIntent(openAppIntent())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "取消",
                    cancel
                ).build()
            )
        if (percent != null) {
            builder.setProgress(100, percent.toInt().coerceIn(0, 100), false)
        } else {
            builder.setProgress(0, 0, true)
        }
        return builder.build()
    }

    private fun buildDoneNotification(version: String, apk: File): Notification {
        val install = installPendingIntent(apk)
        val contentIntent = if (canRequestPackageInstalls()) {
            install
        } else {
            // 未授权安装未知来源时先回到应用内设置页引导
            openAppIntent()
        }
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("更新 $version 下载完成")
            .setContentText(if (canRequestPackageInstalls()) "点击安装新版本" else "点击返回应用授权后安装")
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_STATUS)
        if (canRequestPackageInstalls()) {
            builder.addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.stat_sys_download_done),
                    "立即安装",
                    install
                ).build()
            )
        }
        return builder.build()
    }

    private fun buildErrorNotification(version: String, message: String): Notification {
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("更新 $version 下载失败")
            .setContentText(message)
            .setContentIntent(openAppIntent())
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_ERROR)
            .build()
    }

    private fun canRequestPackageInstalls(): Boolean =
        packageManager.canRequestPackageInstalls()

    /* ---------------- 常亮锁 ---------------- */

    private fun acquireWakeLock() {
        try {
            val pm = getSystemService(PowerManager::class.java) ?: return
            releaseWakeLock()
            val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:updateDownload")
            lock.setReferenceCounted(false)
            lock.acquire(2 * 60 * 60 * 1000L)
            wakeLock = lock
        } catch (_: Throwable) {
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Throwable) {
        }
        wakeLock = null
    }
}
