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
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import java.io.File
import java.util.Locale

/**
 * Android 应用更新包后台下载保活服务。
 *
 * <p>实际下载由 Rust 侧在应用进程内执行，本服务负责以前台服务（dataSync）形式保持进程存活，
 * 显示进度通知，并在下载完成后提供可直接点击安装的通知。</p>
 */
class UpdateDownloadService : Service() {
  companion object {
    private const val ACTION_START = "com.jt.workbench.update.START"
    private const val ACTION_CANCEL = "com.jt.workbench.update.CANCEL"

    private const val EXTRA_VERSION = "version"

    private const val CHANNEL_ID = "jt_update_download"
    private const val NOTIFICATION_ID = 4203

    private val mainHandler = Handler(Looper.getMainLooper())

    @Volatile
    private var instance: UpdateDownloadService? = null

    @Volatile
    private var pendingProgress: Progress? = null

    @Volatile
    private var pendingTerminal: Terminal? = null

    @Volatile
    private var cancelRequested = false

    private data class Progress(val received: Long, val total: Long, val percent: Int?)

    private data class Terminal(val action: Int, val version: String, val value: String)

    private const val TERMINAL_FINISH = 1
    private const val TERMINAL_FAIL = 2
    private const val TERMINAL_STOP = 3

    fun start(context: Context, version: String) {
      val normalized = normalizeVersion(version)
      createChannel(context)
      pendingProgress = null
      pendingTerminal = null
      cancelRequested = false
      val intent = Intent(context, UpdateDownloadService::class.java)
        .setAction(ACTION_START)
        .putExtra(EXTRA_VERSION, normalized)
      runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      }
    }

    fun isCancelRequested(): Boolean = cancelRequested

    fun updateProgress(received: Long, total: Long, percent: Int?) {
      pendingProgress = Progress(received, total, percent?.takeIf { it >= 0 })
      val service = instance ?: return
      mainHandler.post { service.applyPendingProgress() }
    }

    fun finish(context: Context, version: String, apkPath: String, foregroundApp: Boolean = false) {
      pendingProgress = null
      val normalized = normalizeVersion(version)
      val service = instance
      if (service != null) {
        mainHandler.post { service.finishDownload(normalized, apkPath, !foregroundApp) }
      } else if (foregroundApp) {
        getNotificationManager(context)?.cancel(NOTIFICATION_ID)
      } else {
        pendingTerminal = Terminal(TERMINAL_FINISH, normalized, apkPath)
        createChannel(context)
        notify(context, buildDoneNotification(context, normalized, apkPath))
      }
    }

    fun cancelNotification(context: Context) {
      try {
        getNotificationManager(context)?.cancel(NOTIFICATION_ID)
      } catch (_: Throwable) {
        // ignore
      }
    }

    fun fail(context: Context, version: String, message: String) {
      pendingProgress = null
      val normalized = normalizeVersion(version)
      val service = instance
      if (service != null) {
        mainHandler.post { service.failDownload(normalized, message) }
      } else {
        pendingTerminal = Terminal(TERMINAL_FAIL, normalized, message)
        createChannel(context)
        notify(context, buildErrorNotification(context, normalized, message))
      }
    }

    fun stop(context: Context) {
      pendingProgress = null
      val service = instance
      if (service != null) {
        mainHandler.post { service.shutdown() }
      } else {
        pendingTerminal = Terminal(TERMINAL_STOP, "", "")
        getNotificationManager(context)?.cancel(NOTIFICATION_ID)
      }
    }

    fun dismiss(context: Context) {
      pendingProgress = null
      pendingTerminal = null
      val service = instance
      if (service != null) {
        mainHandler.post {
          // 正在下载的前台服务通知不能直接取消，等下载结束后由 finishDownload 替换/清理。
          if (!service.foreground) {
            getNotificationManager(context)?.cancel(NOTIFICATION_ID)
          }
        }
      } else {
        getNotificationManager(context)?.cancel(NOTIFICATION_ID)
      }
    }

    private fun normalizeVersion(raw: String): String =
      raw.trim().trimStart('v', 'V')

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

    private fun notificationBuilder(context: Context): Notification.Builder =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
      }

    private fun createChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val manager = getNotificationManager(context) ?: return
      val channel = NotificationChannel(
        CHANNEL_ID,
        "应用更新下载",
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = "应用更新包下载进度与完成提示"
        setShowBadge(false)
      }
      manager.createNotificationChannel(channel)
    }

    private fun getNotificationManager(context: Context): NotificationManager? =
      context.getSystemService(NotificationManager::class.java)

    private fun notify(context: Context, notification: Notification) {
      getNotificationManager(context)?.notify(NOTIFICATION_ID, notification)
    }

    private fun openAppIntent(context: Context): PendingIntent {
      val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
        ?.apply {
          flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        } ?: Intent()
      return PendingIntent.getActivity(
        context,
        0,
        launchIntent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    private fun canRequestPackageInstalls(context: Context): Boolean =
      Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
        context.packageManager.canRequestPackageInstalls()

    private fun installPendingIntent(context: Context, apkPath: String): PendingIntent? {
      val file = File(apkPath)
      if (!file.isFile) return null
      val intent = Intent(context, UpdateInstallActivity::class.java)
        .setAction(UpdateInstallActivity.ACTION_INSTALL)
        .putExtra(UpdateInstallActivity.EXTRA_APK_PATH, apkPath)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      return PendingIntent.getActivity(
        context,
        1,
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    private fun buildProgressNotification(
      context: Context,
      version: String,
      received: Long,
      total: Long,
      percent: Int?,
    ): Notification {
      val cancel = PendingIntent.getService(
        context,
        2,
        Intent(context, UpdateDownloadService::class.java).setAction(ACTION_CANCEL),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
      val title = if (version.isBlank()) "正在下载更新" else "正在下载更新 v$version"
      val builder = notificationBuilder(context)
        .setSmallIcon(android.R.drawable.stat_sys_download)
        .setContentTitle(title)
        .setContentText(downloadStatus(received, total))
        .setContentIntent(openAppIntent(context))
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_PROGRESS)
        .setVisibility(Notification.VISIBILITY_PUBLIC)
        .addAction(
          Notification.Action.Builder(
            Icon.createWithResource(context, android.R.drawable.ic_menu_close_clear_cancel),
            "取消",
            cancel,
          ).build(),
        )
      val value = percent ?: if (total > 0) {
        (received * 100 / total).toInt().coerceIn(0, 100)
      } else {
        null
      }
      if (value != null) {
        builder.setProgress(100, value, false)
      } else {
        builder.setProgress(0, 0, true)
      }
      return builder.build()
    }

    private fun buildCancelingNotification(context: Context, version: String): Notification {
      val title = if (version.isBlank()) "正在取消更新下载" else "正在取消更新 v$version 的下载"
      return notificationBuilder(context)
        .setSmallIcon(android.R.drawable.stat_sys_download)
        .setContentTitle(title)
        .setContentText("请稍候…")
        .setContentIntent(openAppIntent(context))
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_PROGRESS)
        .setProgress(0, 0, true)
        .build()
    }

    private fun buildDoneNotification(context: Context, version: String, apkPath: String): Notification {
      val canInstall = canRequestPackageInstalls(context)
      val install = if (canInstall) installPendingIntent(context, apkPath) else null
      val title = if (version.isBlank()) "更新下载完成" else "更新 v$version 下载完成"
      val text = when {
        install != null -> "点击立即安装新版本"
        canInstall -> "下载完成，请打开应用后在设置页安装"
        else -> "点击打开应用，授权「安装未知应用」后安装"
      }
      val builder = notificationBuilder(context)
        .setSmallIcon(android.R.drawable.stat_sys_download_done)
        .setContentTitle(title)
        .setContentText(text)
        .setContentIntent(install ?: openAppIntent(context))
        .setAutoCancel(true)
        .setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_STATUS)
        .setVisibility(Notification.VISIBILITY_PUBLIC)
      if (install != null) {
        builder.addAction(
          Notification.Action.Builder(
            Icon.createWithResource(context, android.R.drawable.stat_sys_download_done),
            "立即安装",
            install,
          ).build(),
        )
      }
      return builder.build()
    }

    private fun buildErrorNotification(context: Context, version: String, message: String): Notification {
      val title = if (version.isBlank()) "更新下载失败" else "更新 v$version 下载失败"
      return notificationBuilder(context)
        .setSmallIcon(android.R.drawable.stat_notify_error)
        .setContentTitle(title)
        .setContentText(message)
        .setContentIntent(openAppIntent(context))
        .setAutoCancel(true)
        .setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_ERROR)
        .build()
    }
  }

  private var foreground = false
  private var version = ""
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
    createChannel(this)
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_START -> {
        version = intent.getStringExtra(EXTRA_VERSION)?.takeIf { it.isNotBlank() } ?: ""
        val terminal = pendingTerminal
        pendingTerminal = null
        if (terminal != null) {
          when (terminal.action) {
            TERMINAL_FINISH -> {
              ensureForeground(buildDoneNotification(this, terminal.version, terminal.value))
              finishDownload(terminal.version, terminal.value)
            }
            TERMINAL_FAIL -> {
              ensureForeground(buildErrorNotification(this, terminal.version, terminal.value))
              failDownload(terminal.version, terminal.value)
            }
            else -> {
              ensureForeground(buildCancelingNotification(this, version))
              shutdown()
            }
          }
          return START_NOT_STICKY
        }
        ensureForeground(buildProgressNotification(this, version, 0L, -1L, null))
        acquireWakeLock()
        applyPendingProgress()
      }
      ACTION_CANCEL -> {
        cancelRequested = true
        if (foreground) {
          notify(this, buildCancelingNotification(this, version))
        }
        UpdateServicePlugin.emitCancel()
      }
      else -> if (!foreground) stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    releaseWakeLock()
    if (instance === this) instance = null
    super.onDestroy()
  }

  private fun applyPendingProgress() {
    val progress = pendingProgress ?: return
    if (!foreground) return
    notify(
      this,
      buildProgressNotification(
        this,
        version,
        progress.received,
        progress.total,
        progress.percent,
      ),
    )
  }

  private fun ensureForeground(notification: Notification) {
    if (foreground) {
      notify(this, notification)
      return
    }
    try {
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
    } catch (_: Exception) {
      foreground = false
      stopSelf()
    }
  }

  private fun finishDownload(version: String, apkPath: String, showNotification: Boolean = true) {
    releaseWakeLock()
    if (foreground) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      foreground = false
    }
    if (showNotification) {
      createChannel(this)
      notify(this, buildDoneNotification(this, version, apkPath))
    } else {
      cancelNotification(this)
    }
    stopSelf()
  }

  private fun failDownload(version: String, message: String) {
    releaseWakeLock()
    if (foreground) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      foreground = false
    }
    createChannel(this)
    notify(this, buildErrorNotification(this, version, message))
    stopSelf()
  }

  private fun shutdown() {
    releaseWakeLock()
    if (foreground) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      foreground = false
    }
    getNotificationManager(this)?.cancel(NOTIFICATION_ID)
    stopSelf()
  }

  private fun acquireWakeLock() {
    try {
      val pm = getSystemService(PowerManager::class.java) ?: return
      releaseWakeLock()
      val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:updateDownload")
      lock.setReferenceCounted(false)
      lock.acquire(2 * 60 * 60 * 1000L)
      wakeLock = lock
    } catch (_: Throwable) {
      // 获取常亮锁失败不影响前台服务运行
    }
  }

  private fun releaseWakeLock() {
    try {
      wakeLock?.let { if (it.isHeld) it.release() }
    } catch (_: Throwable) {
      // ignore
    }
    wakeLock = null
  }
}
