package com.jt.workbench

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

enum class TransferKind {
    UPLOAD,
    DOWNLOAD,
}

/**
 * 文件上传 / 下载期间的前台服务通知。
 *
 * <p>使用 dataSync 类型前台服务 + Ongoing 进度通知 + 短时 WakeLock，
 * 让书籍、音乐、笔记附件等所有传输任务在切后台/锁屏时保持进程存活并展示进度。</p>
 */
class TransferService : Service() {

    companion object {
        private const val ACTION_START = "com.jt.workbench.transfer.START"
        private const val ACTION_UPDATE = "com.jt.workbench.transfer.UPDATE"
        private const val ACTION_FINISH = "com.jt.workbench.transfer.FINISH"

        private const val EXTRA_KIND = "kind"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_TEXT = "text"
        private const val EXTRA_PERCENT = "percent"
        private const val EXTRA_ERROR = "error"
        private const val EXTRA_CLEAR = "clear"

        private const val CHANNEL_ID = "jt_transfer"
        private const val NOTIFICATION_ID = 4301
    }

    private var foreground = false
    private var lastKind = TransferKind.DOWNLOAD.name
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        val kind = intent?.getStringExtra(EXTRA_KIND)?.takeIf { it.isNotBlank() } ?: lastKind
        lastKind = kind
        val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "文件传输" }
        val text = intent?.getStringExtra(EXTRA_TEXT).orEmpty()
        when (action) {
            ACTION_START, ACTION_UPDATE -> {
                val percent = if (intent.hasExtra(EXTRA_PERCENT)) {
                    intent.getFloatExtra(EXTRA_PERCENT, Float.NaN).takeUnless { it.isNaN() }
                } else {
                    null
                }
                acquireWakeLock()
                val notification = buildProgressNotification(kind, title, text, percent)
                if (!foreground) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(
                            NOTIFICATION_ID,
                            notification,
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                        )
                    } else {
                        startForeground(NOTIFICATION_ID, notification)
                    }
                    foreground = true
                } else {
                    getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
                }
            }
            ACTION_FINISH -> {
                val error = intent.getBooleanExtra(EXTRA_ERROR, false)
                val clear = intent.getBooleanExtra(EXTRA_CLEAR, false)
                releaseWakeLock()
                if (foreground) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    foreground = false
                }
                val manager = getSystemService(NotificationManager::class.java)
                if (clear) {
                    manager?.cancel(NOTIFICATION_ID)
                } else {
                    manager?.notify(NOTIFICATION_ID, buildResultNotification(title, text, error))
                }
                stopSelf()
            }
            else -> {
                if (!foreground) stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        releaseWakeLock()
        super.onDestroy()
    }

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "上传下载任务",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "书籍、音乐、附件等上传下载进度，后台保持任务继续运行"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun openAppIntent(): PendingIntent {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        } ?: Intent()
        return PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun buildProgressNotification(
        kind: String,
        title: String,
        text: String,
        percent: Float?,
    ): Notification {
        val icon = if (kind == TransferKind.UPLOAD.name) {
            android.R.drawable.stat_sys_upload
        } else {
            android.R.drawable.stat_sys_download
        }
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(icon)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openAppIntent())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
        if (percent != null) {
            builder.setProgress(100, percent.toInt().coerceIn(0, 100), false)
        } else {
            builder.setProgress(0, 0, true)
        }
        return builder.build()
    }

    private fun buildResultNotification(title: String, text: String, error: Boolean): Notification {
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(if (error) android.R.drawable.stat_notify_error else android.R.drawable.stat_sys_download_done)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openAppIntent())
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setCategory(if (error) Notification.CATEGORY_ERROR else Notification.CATEGORY_STATUS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .build()
    }

    private fun acquireWakeLock() {
        try {
            if (wakeLock?.isHeld == true) return
            val pm = getSystemService(PowerManager::class.java) ?: return
            val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:transfer")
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

/** 供各业务页面调用的前台服务通知入口，统一进度通知与保活。 */
object TransferNotifications {
    fun start(
        context: Context,
        kind: TransferKind,
        title: String,
        text: String,
        percent: Float? = null,
    ) {
        val intent = Intent(context, TransferService::class.java)
            .setAction("com.jt.workbench.transfer.START")
            .putExtra("kind", kind.name)
            .putExtra("title", title)
            .putExtra("text", text)
        if (percent != null) intent.putExtra("percent", percent)
        runCatching { context.startForegroundService(intent) }
    }

    fun update(
        context: Context,
        kind: TransferKind,
        title: String,
        text: String,
        percent: Float? = null,
    ) {
        val intent = Intent(context, TransferService::class.java)
            .setAction("com.jt.workbench.transfer.UPDATE")
            .putExtra("kind", kind.name)
            .putExtra("title", title)
            .putExtra("text", text)
        if (percent != null) intent.putExtra("percent", percent)
        runCatching { context.startService(intent) }
    }

    fun finish(
        context: Context,
        title: String,
        text: String,
        error: Boolean = false,
        clear: Boolean = false,
    ) {
        val intent = Intent(context, TransferService::class.java)
            .setAction("com.jt.workbench.transfer.FINISH")
            .putExtra("title", title)
            .putExtra("text", text)
            .putExtra("error", error)
            .putExtra("clear", clear)
        runCatching { context.startService(intent) }
    }
}
