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
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Android 更新后台下载服务。
 *
 * <p>使用 dataSync 前台服务持有下载线程与唤醒锁，应用最小化、锁屏或 Activity 被回收后继续下载；
 * 通知栏展示进度并可取消。下载并校验完成后写入 ready 标记并发送「点击安装」通知，
 * 回到应用时由 [UpdateManager] 接管校验与系统安装器。</p>
 */
class UpdateService : Service() {

    companion object {
        private const val TAG = "JtUpdate"
        private const val CHANNEL_ID = "jt_update"
        private const val NOTIFICATION_ID = 4103
        private const val ACTION_START = "com.jt.workbench.update.START"
        private const val ACTION_CANCEL = "com.jt.workbench.update.CANCEL"
        private const val EXTRA_VERSION = "version"
        private const val EXTRA_SIZE = "size"
        private const val EXTRA_SHA256 = "sha256"
        private const val EXTRA_NOTES = "notes"
        private const val EXTRA_URL = "downloadUrl"
        private const val EXTRA_RELEASE_URL = "releaseUrl"
        private const val REQUEST_OPEN = 4103
        private const val REQUEST_CANCEL = 4104
        private const val WAKE_LOCK_MINUTES = 60L

        private val main = Handler(Looper.getMainLooper())
        private val listeners = CopyOnWriteArrayList<(UpdateSnapshot) -> Unit>()

        @Volatile
        private var snapshot: UpdateSnapshot? = null

        fun currentSnapshot(): UpdateSnapshot? = snapshot

        fun isDownloading(): Boolean = snapshot?.status?.isActive == true

        fun addListener(listener: (UpdateSnapshot) -> Unit) {
            if (!listeners.contains(listener)) listeners.add(listener)
        }

        fun removeListener(listener: (UpdateSnapshot) -> Unit) {
            listeners.remove(listener)
        }

        private fun publish(value: UpdateSnapshot) {
            snapshot = value
            val targets = listeners.toList()
            main.post {
                targets.forEach { listener ->
                    try {
                        listener(value)
                    } catch (e: Exception) {
                        Log.w(TAG, "更新状态回调失败", e)
                    }
                }
            }
        }

        fun start(context: Context, info: UpdateInfo) {
            val intent = Intent(context, UpdateService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_VERSION, info.version)
                putExtra(EXTRA_SIZE, info.size)
                putExtra(EXTRA_SHA256, info.sha256)
                putExtra(EXTRA_NOTES, info.notes)
                putExtra(EXTRA_URL, info.downloadUrl)
                putExtra(EXTRA_RELEASE_URL, info.releaseUrl)
            }
            context.startForegroundService(intent)
        }

        fun cancel(context: Context) {
            try {
                context.startService(
                    Intent(context, UpdateService::class.java).setAction(ACTION_CANCEL)
                )
            } catch (e: Exception) {
                Log.w(TAG, "取消更新失败", e)
            }
        }

        fun dismissNotification(context: Context) {
            try {
                context.getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
            } catch (_: Exception) {
            }
        }

        fun saveReady(context: Context, info: UpdateInfo) {
            context.getSharedPreferences(UPDATE_PREFS, Context.MODE_PRIVATE).edit()
                .putString(UPDATE_READY_KEY, info.toJson().toString())
                .apply()
        }

        fun readReady(context: Context): UpdateInfo? = try {
            val raw = context.getSharedPreferences(UPDATE_PREFS, Context.MODE_PRIVATE)
                .getString(UPDATE_READY_KEY, null)
            if (raw.isNullOrBlank()) null else updateInfoFromJson(JSONObject(raw))
        } catch (e: Exception) {
            Log.w(TAG, "读取待安装更新失败", e)
            null
        }

        fun clearReady(context: Context) {
            context.getSharedPreferences(UPDATE_PREFS, Context.MODE_PRIVATE).edit()
                .remove(UPDATE_READY_KEY)
                .apply()
        }
    }

    private class CancelledDownload : Exception()

    private val worker: ExecutorService = Executors.newSingleThreadExecutor()

    @Volatile
    private var cancelled = false

    @Volatile
    private var activeConnection: HttpURLConnection? = null

    @Volatile
    private var running = false

    @Volatile
    private var currentInfo: UpdateInfo? = null

    @Volatile
    private var lastPercent = -1

    private var foregroundStarted = false
    private var wakeLock: PowerManager.WakeLock? = null

    private val appVersion: String by lazy {
        try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
        } catch (_: Exception) {
            "0.0.0"
        }
    }

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val info = parseInfo(intent)
                if (info == null || info.downloadUrl.isBlank()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                if (running) {
                    if (currentInfo?.version == info.version && currentInfo?.downloadUrl == info.downloadUrl) {
                        return START_NOT_STICKY
                    }
                    Log.w(TAG, "已有更新下载任务，忽略新的下载请求")
                    return START_NOT_STICKY
                }
                begin(info)
            }
            ACTION_CANCEL -> cancelDownload()
            else -> if (!running) stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (running) {
            cancelled = true
            try {
                activeConnection?.disconnect()
            } catch (_: Exception) {
            }
            publish(
                UpdateSnapshot(
                    version = currentInfo?.version.orEmpty(),
                    status = UpdateStatus.CANCELLED,
                )
            )
        }
        finishForeground(keepNotification = false)
        releaseWakeLock()
        worker.shutdownNow()
        super.onDestroy()
    }

    private fun parseInfo(intent: Intent): UpdateInfo? {
        val version = intent.getStringExtra(EXTRA_VERSION)?.trim().orEmpty()
        val url = intent.getStringExtra(EXTRA_URL)?.trim().orEmpty()
        if (version.isBlank() || url.isBlank()) return null
        return UpdateInfo(
            version = version,
            size = intent.getLongExtra(EXTRA_SIZE, 0L),
            sha256 = intent.getStringExtra(EXTRA_SHA256)?.trim().orEmpty(),
            notes = intent.getStringExtra(EXTRA_NOTES).orEmpty(),
            downloadUrl = url,
            releaseUrl = intent.getStringExtra(EXTRA_RELEASE_URL)?.trim().orEmpty(),
        )
    }

    private fun begin(info: UpdateInfo) {
        cancelled = false
        lastPercent = -1
        currentInfo = info
        running = true
        val initial = UpdateSnapshot(
            version = info.version,
            status = UpdateStatus.DOWNLOADING,
            downloaded = 0L,
            total = info.size,
        )
        try {
            startForeground(
                NOTIFICATION_ID,
                buildProgressNotification(info, 0, 0L, info.size),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
            foregroundStarted = true
        } catch (e: Exception) {
            Log.w(TAG, "无法启动更新前台服务", e)
            running = false
            currentInfo = null
            publish(
                UpdateSnapshot(
                    version = info.version,
                    status = UpdateStatus.FAILED,
                    message = e.message ?: "无法在后台下载更新",
                )
            )
            stopSelf()
            return
        }
        publish(initial)
        acquireWakeLock()
        worker.execute { runDownload(info) }
    }

    private fun runDownload(info: UpdateInfo) {
        val dir = File(filesDir, "update").apply { mkdirs() }
        val finalFile = updateApkFile(this, info.version)
        val partFile = File(dir, finalFile.name + ".part")
        try {
            if (cancelled) throw CancelledDownload()
            partFile.delete()
            var connection: HttpURLConnection? = null
            try {
                connection = openUpdateConnection(
                    info.downloadUrl,
                    "application/octet-stream",
                    "$UPDATE_USER_AGENT_PREFIX/${appVersion}",
                    readTimeout = 60_000
                )
                activeConnection = connection
                if (cancelled) throw CancelledDownload()
                if (connection.responseCode !in 200..299) {
                    throw IOException("下载 APK 失败：HTTP ${connection.responseCode}")
                }
                val total = connection.contentLengthLong.takeIf { it > 0L } ?: info.size
                var downloaded = 0L
                var lastUpdate = 0L
                connection.inputStream.use { input ->
                    FileOutputStream(partFile).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            if (cancelled) throw CancelledDownload()
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            downloaded += read
                            val now = SystemClock.elapsedRealtime()
                            val percent = if (total > 0L) {
                                ((downloaded * 100) / total).toInt().coerceIn(0, 100)
                            } else {
                                0
                            }
                            if (now - lastUpdate >= 200L || percent != lastPercent || downloaded == total) {
                                lastUpdate = now
                                lastPercent = percent
                                publish(
                                    UpdateSnapshot(
                                        version = info.version,
                                        status = UpdateStatus.DOWNLOADING,
                                        downloaded = downloaded,
                                        total = total,
                                    )
                                )
                                notifyProgress(info, percent, downloaded, total)
                            }
                        }
                    }
                }
                if (cancelled) throw CancelledDownload()
                if (info.sha256.isNotBlank()) {
                    publish(
                        UpdateSnapshot(
                            version = info.version,
                            status = UpdateStatus.VERIFYING,
                            downloaded = downloaded,
                            total = total,
                        )
                    )
                    notifyVerifying(info)
                    val actual = sha256File(partFile)
                    if (!actual.equals(info.sha256, ignoreCase = true)) {
                        throw IllegalStateException("更新包校验失败")
                    }
                }
                if (finalFile.exists()) finalFile.delete()
                if (!partFile.renameTo(finalFile)) {
                    partFile.copyTo(finalFile, overwrite = true)
                    partFile.delete()
                }
                dir.listFiles()?.forEach { item ->
                    if (item != finalFile) {
                        try {
                            item.delete()
                        } catch (_: Exception) {
                        }
                    }
                }
                saveReady(this, info)
                notifyDone(info)
                finishForeground(keepNotification = true)
                publish(
                    UpdateSnapshot(
                        version = info.version,
                        status = UpdateStatus.DONE,
                        downloaded = downloaded,
                        total = total,
                    )
                )
            } finally {
                try {
                    connection?.disconnect()
                } catch (_: Exception) {
                }
                if (activeConnection === connection) activeConnection = null
            }
        } catch (_: CancelledDownload) {
            Log.i(TAG, "已取消更新下载")
            partFile.delete()
            finishForeground(keepNotification = false)
            publish(UpdateSnapshot(version = info.version, status = UpdateStatus.CANCELLED))
        } catch (e: Exception) {
            partFile.delete()
            if (cancelled) {
                Log.i(TAG, "已取消更新下载")
                finishForeground(keepNotification = false)
                publish(UpdateSnapshot(version = info.version, status = UpdateStatus.CANCELLED))
            } else {
                Log.w(TAG, "下载更新失败", e)
                val message = e.message ?: "请稍后重试"
                notifyFailed(info, message)
                finishForeground(keepNotification = true)
                publish(
                    UpdateSnapshot(
                        version = info.version,
                        status = UpdateStatus.FAILED,
                        message = message,
                    )
                )
            }
        } finally {
            activeConnection = null
            releaseWakeLock()
            running = false
            currentInfo = null
            stopSelf()
        }
    }

    private fun cancelDownload() {
        if (!running) {
            stopSelf()
            return
        }
        cancelled = true
        try {
            activeConnection?.disconnect()
        } catch (_: Exception) {
        }
    }

    private fun acquireWakeLock() {
        try {
            val manager = getSystemService(PowerManager::class.java) ?: return
            wakeLock = manager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "JtWorkbench:update"
            ).apply {
                setReferenceCounted(false)
                acquire(WAKE_LOCK_MINUTES * 60 * 1000L)
            }
        } catch (e: Exception) {
            Log.w(TAG, "获取更新唤醒锁失败", e)
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun finishForeground(keepNotification: Boolean) {
        if (!foregroundStarted) return
        foregroundStarted = false
        try {
            if (keepNotification) {
                stopForeground(STOP_FOREGROUND_DETACH)
            } else {
                stopForeground(STOP_FOREGROUND_REMOVE)
            }
        } catch (e: Exception) {
            Log.w(TAG, "停止更新前台服务失败", e)
        }
    }

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "应用更新",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "后台下载与安装应用更新"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun openAppIntent(): PendingIntent {
        val intent = (packageManager.getLaunchIntentForPackage(packageName) ?: Intent(Intent.ACTION_MAIN).apply {
            addCategory(Intent.CATEGORY_LAUNCHER)
            setPackage(packageName)
        }).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        return PendingIntent.getActivity(
            this,
            REQUEST_OPEN,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
    }

    private fun cancelActionIntent(): PendingIntent =
        PendingIntent.getService(
            this,
            REQUEST_CANCEL,
            Intent(this, UpdateService::class.java).setAction(ACTION_CANCEL),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

    private fun baseBuilder(title: String, text: String): Notification.Builder =
        Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openAppIntent())
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_PROGRESS)

    private fun buildProgressNotification(
        info: UpdateInfo,
        percent: Int,
        downloaded: Long,
        total: Long,
    ): Notification {
        val text = when {
            total > 0L -> "$percent% · ${formatUpdateSize(downloaded)} / ${formatUpdateSize(total)}"
            downloaded > 0L -> "已下载 ${formatUpdateSize(downloaded)}"
            else -> "正在准备下载…"
        }
        return baseBuilder("正在下载更新 ${info.version}", text)
            .setProgress(100, percent, total <= 0L)
            .setOngoing(true)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "取消",
                    cancelActionIntent()
                ).build()
            )
            .build()
    }

    private fun notifyProgress(info: UpdateInfo, percent: Int, downloaded: Long, total: Long) {
        try {
            getSystemService(NotificationManager::class.java)?.notify(
                NOTIFICATION_ID,
                buildProgressNotification(info, percent, downloaded, total)
            )
        } catch (e: Exception) {
            Log.w(TAG, "更新进度通知失败", e)
        }
    }

    private fun notifyVerifying(info: UpdateInfo) {
        val notification = baseBuilder("正在校验更新包 ${info.version}", "下载完成，正在校验文件…")
            .setProgress(0, 0, true)
            .setOngoing(true)
            .build()
        try {
            getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
        } catch (e: Exception) {
            Log.w(TAG, "更新校验通知失败", e)
        }
    }

    private fun notifyDone(info: UpdateInfo) {
        val notification = baseBuilder("新版本 ${info.version} 已下载", "点击返回应用并安装更新")
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setOngoing(false)
            .setAutoCancel(true)
            .build()
        try {
            getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
        } catch (e: Exception) {
            Log.w(TAG, "更新完成通知失败", e)
        }
    }

    private fun notifyFailed(info: UpdateInfo, message: String) {
        val notification = baseBuilder("更新下载失败 ${info.version}", "点击返回应用重试：$message")
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setOngoing(false)
            .setAutoCancel(true)
            .build()
        try {
            getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
        } catch (e: Exception) {
            Log.w(TAG, "更新失败通知失败", e)
        }
    }
}
