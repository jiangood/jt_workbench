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
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * 历史存储迁移后台服务。
 *
 * <p>使用 dataSync 前台服务 + WakeLock 运行并发迁移任务，切后台/锁屏后继续执行；
 * 通知栏展示总体进度（已完成/总数、总体百分比）与当前并发任务，并支持一键停止。
 * 停止或进程中断后再次开始会从本地断点（.part 文件与上传分片状态）继续。</p>
 */
class StorageMigrationService : Service() {

    companion object {
        const val ACTION_START = "com.jt.workbench.storage_migration.START"
        const val ACTION_STOP = "com.jt.workbench.storage_migration.STOP"

        private const val CHANNEL_ID = "jt_storage_migration"
        private const val NOTIFICATION_ID = 4401

        fun start(context: Context) {
            val intent = Intent(context, StorageMigrationService::class.java)
                .setAction(ACTION_START)
            runCatching { context.startForegroundService(intent) }
        }

        fun stop(context: Context) {
            val intent = Intent(context, StorageMigrationService::class.java)
                .setAction(ACTION_STOP)
            runCatching { context.startService(intent) }
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null
    private var foreground = false
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopMigration()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                if (job?.isActive == true) return START_NOT_STICKY
                beginMigration()
                return START_NOT_STICKY
            }
        }
        if (job == null && !foreground) stopSelf()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (StorageMigrationRunner.state.value.running) {
            StorageMigrationRunner.state.value = StorageMigrationRunner.state.value.copy(
                running = false,
                activeTasks = emptyList(),
                overallProgress = null,
                message = "迁移服务已停止；再次开始会从断点继续",
            )
        }
        job?.cancel()
        job = null
        releaseWakeLock()
        scope.cancel()
        super.onDestroy()
    }

    private fun beginMigration() {
        val initial = StorageMigrationState(running = true, message = "准备开始迁移…")
        StorageMigrationRunner.state.value = initial
        ensureForeground(buildProgressNotification(initial))
        acquireWakeLock()
        job = scope.launch {
            try {
                val outcome = StorageMigrationRunner.run(applicationContext) { snapshot ->
                    if (foreground) {
                        notify(buildProgressNotification(snapshot))
                    } else {
                        ensureForeground(buildProgressNotification(snapshot))
                    }
                }
                when (outcome) {
                    is StorageMigrationOutcome.Completed -> finishWithResult(
                        title = if (outcome.hasFailed) "历史存储迁移完成（有失败）" else "历史存储迁移完成",
                        text = outcome.message,
                        error = outcome.hasFailed,
                    )
                    is StorageMigrationOutcome.Unauthorized -> finishWithResult(
                        title = "历史存储迁移已停止",
                        text = outcome.message,
                        error = true,
                        clear = true,
                    )
                    is StorageMigrationOutcome.Interrupted -> finishWithResult(
                        title = "历史存储迁移已中断",
                        text = outcome.message,
                        error = true,
                    )
                    is StorageMigrationOutcome.Stopped -> finishWithResult(
                        title = "历史存储迁移已停止",
                        text = outcome.message,
                        clear = true,
                    )
                }
            } catch (_: CancellationException) {
                finishWithResult(
                    title = "历史存储迁移已停止",
                    text = StorageMigrationRunner.state.value.message ?: "已停止",
                    clear = true,
                )
            } catch (e: Throwable) {
                val message = e.message ?: "迁移失败"
                StorageMigrationRunner.state.value = StorageMigrationRunner.state.value.copy(
                    running = false,
                    activeTasks = emptyList(),
                    overallProgress = null,
                    message = "迁移中断：$message；再次开始会从断点继续",
                    error = message,
                )
                finishWithResult("历史存储迁移已中断", message, error = true)
            } finally {
                job = null
            }
        }
    }

    private fun stopMigration() {
        val current = job
        if (current != null && current.isActive) {
            current.cancel()
            return
        }
        job = null
        releaseWakeLock()
        if (foreground) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foreground = false
        }
        getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
        stopSelf()
    }

    private fun finishWithResult(
        title: String,
        text: String,
        error: Boolean = false,
        clear: Boolean = false,
    ) {
        releaseWakeLock()
        val manager = getSystemService(NotificationManager::class.java)
        if (foreground) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foreground = false
        }
        if (clear) {
            manager?.cancel(NOTIFICATION_ID)
        } else {
            manager?.notify(NOTIFICATION_ID, buildResultNotification(title, text, error))
        }
        stopSelf()
    }

    /* ---------------- 通知 ---------------- */

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "历史存储迁移",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "历史存储迁移后台运行进度与完成提示"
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
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun stopPendingIntent(): PendingIntent =
        PendingIntent.getService(
            this,
            1,
            Intent(this, StorageMigrationService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    private fun progressText(state: StorageMigrationState): String {
        val parts = ArrayList<String>()
        if (state.totalTasks != null && state.totalTasks > 0) {
            parts += "完成 ${state.processed}/${state.totalTasks}"
        }
        if (state.failed > 0) parts += "失败 ${state.failed}"
        if (state.skipped > 0) parts += "跳过 ${state.skipped}"
        val active = state.activeTasks
        if (active.isNotEmpty()) {
            val summary = active.take(2).joinToString("、") { item ->
                listOfNotNull(
                    item.filename.take(18),
                    item.stage,
                    item.percent?.let { "$it%" },
                ).joinToString(" ")
            }
            val more = if (active.size > 2) " 等 ${active.size} 个" else ""
            parts += "并发 $summary$more"
        } else if (!state.message.isNullOrBlank()) {
            parts += state.message
        }
        return parts.joinToString(" · ").ifBlank { state.message ?: "准备开始迁移…" }
    }

    private fun buildProgressNotification(state: StorageMigrationState): Notification {
        val percent = state.overallProgress
        val title = if (percent != null && state.totalTasks != null && state.totalTasks > 0) {
            val value = (percent * 100f).toInt().coerceIn(0, 100)
            "历史存储迁移 $value%（${state.attempted}/${state.totalTasks}）"
        } else {
            "历史存储迁移"
        }
        val text = progressText(state)
        val stop = stopPendingIntent()
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(openAppIntent())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                    "停止",
                    stop,
                ).build(),
            )
        if (percent != null) {
            builder.setProgress(100, (percent * 100f).toInt().coerceIn(0, 100), false)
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
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(openAppIntent())
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setCategory(if (error) Notification.CATEGORY_ERROR else Notification.CATEGORY_STATUS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .build()
    }

    /* ---------------- 常亮锁 ---------------- */

    private fun acquireWakeLock() {
        try {
            if (wakeLock?.isHeld == true) return
            val pm = getSystemService(PowerManager::class.java) ?: return
            val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:storageMigration")
            lock.setReferenceCounted(false)
            lock.acquire(6 * 60 * 60 * 1000L)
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
