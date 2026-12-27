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
import android.util.Log

/**
 * 通用后台任务前台服务（dataSync）。
 *
 * <p>由 Rust 侧耗时任务（同步、批量整理、在线下载、整本缓存、大文件传输等）驱动：
 * 服务本身不执行业务逻辑，只负责在前台服务形态下保活进程、使用短时 WakeLock、
 * 展示每个任务的进度通知与取消按钮，并把取消状态提供给 Rust 侧轮询。</p>
 *
 * <p>支持多个任务并发：当前选中的任务占用固定前台通知，其余任务各自使用独立通知；
 * 前台任务结束后自动切换下一个任务，全部结束后停止服务。</p>
 */
class BackgroundTaskService : Service() {
  companion object {
    private const val ACTION_START = "com.jt.workbench.task.START"
    private const val ACTION_CANCEL = "com.jt.workbench.task.CANCEL"
    private const val EXTRA_TASK_ID = "taskId"
    private const val CHANNEL_ID = "jt_tasks"
    private const val FG_NOTIF_ID = 4400
    private const val TAG = "JtTask"

    private val lock = Any()
    private val tasks = LinkedHashMap<String, ManagedTask>()
    private val cancelRequested = HashSet<String>()
    private var nextNotifId = 4410

    @Volatile
    private var instance: BackgroundTaskService? = null

    @Volatile
    var appInForeground: Boolean = true

    private data class ManagedTask(
      val id: String,
      val notifId: Int,
      var title: String,
      var message: String,
      var percent: Int?,
      var cancellable: Boolean = true,
      val startedAt: Long = System.currentTimeMillis(),
    )

    fun start(
      context: Context,
      id: String,
      title: String,
      message: String,
      percent: Int? = null,
      cancellable: Boolean = true,
    ) {
      val normalizedId = id.trim()
      if (normalizedId.isEmpty()) return
      synchronized(lock) {
        cancelRequested.remove(normalizedId)
        val existing = tasks[normalizedId]
        if (existing != null) {
          existing.title = title.ifBlank { existing.title }
          existing.message = message
          existing.percent = percent
          existing.cancellable = cancellable
        } else {
          tasks[normalizedId] = ManagedTask(
            normalizedId,
            nextNotifId++,
            title.ifBlank { "后台任务" },
            message,
            percent,
            cancellable,
          )
        }
      }
      val svc = instance
      if (svc != null) {
        svc.mainHandler.post { svc.syncNotifications() }
      } else {
        requestStart(context)
      }
    }

    /** 更新任务进度并返回原生通知栏是否请求取消。 */
    fun update(context: Context, id: String, message: String, percent: Int?): Boolean {
      val normalizedId = id.trim()
      if (normalizedId.isEmpty()) return false
      val known = synchronized(lock) {
        val task = tasks[normalizedId]
        if (task != null) {
          task.message = message
          task.percent = percent
          true
        } else {
          false
        }
      }
      if (known) {
        val svc = instance
        if (svc != null) {
          svc.mainHandler.post { svc.refreshTask(normalizedId) }
        }
      }
      return synchronized(lock) { cancelRequested.contains(normalizedId) }
    }

    fun isCancelled(id: String): Boolean {
      val normalizedId = id.trim()
      if (normalizedId.isEmpty()) return false
      return synchronized(lock) { cancelRequested.contains(normalizedId) }
    }

    fun finish(context: Context, id: String, message: String, success: Boolean) {
      val normalizedId = id.trim()
      if (normalizedId.isEmpty()) return
      val finished = synchronized(lock) {
        cancelRequested.remove(normalizedId)
        tasks.remove(normalizedId)
      }
      val svc = instance
      if (svc != null) {
        svc.mainHandler.post { svc.onTaskFinished(finished, message, success) }
      } else if (finished != null) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (!appInForeground) {
          createChannel(context)
          val text = message.ifBlank { if (success) "任务已完成" else "任务失败" }
          manager?.notify(
            finished.notifId,
            buildResultNotification(context, finished.title, text, success),
          )
        } else {
          manager?.cancel(finished.notifId)
        }
      }
    }

    private fun requestStart(context: Context) {
      val intent = Intent(context, BackgroundTaskService::class.java).setAction(ACTION_START)
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      } catch (e: Exception) {
        Log.w(TAG, "启动后台任务服务失败", e)
      }
    }

    private fun createChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val manager = context.getSystemService(NotificationManager::class.java) ?: return
      if (manager.getNotificationChannel(CHANNEL_ID) != null) return
      val channel = NotificationChannel(
        CHANNEL_ID,
        "后台任务",
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = "同步、整理、下载与离线缓存等后台任务进度"
        setShowBadge(false)
      }
      manager.createNotificationChannel(channel)
    }

    private fun openAppIntent(context: Context): PendingIntent {
      val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      } ?: Intent()
      return PendingIntent.getActivity(
        context,
        0,
        launchIntent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    private fun cancelIntent(context: Context, taskId: String): PendingIntent {
      val intent = Intent(context, BackgroundTaskService::class.java)
        .setAction(ACTION_CANCEL)
        .putExtra(EXTRA_TASK_ID, taskId)
      return PendingIntent.getService(
        context,
        taskId.hashCode(),
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    private fun buildProgressNotification(
      context: Context,
      task: ManagedTask,
      cancelled: Boolean,
    ): Notification {
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
      }
      builder
        .setSmallIcon(android.R.drawable.stat_sys_download)
        .setContentTitle(task.title)
        .setContentText(if (cancelled) "正在取消…" else task.message)
        .setContentIntent(openAppIntent(context))
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setCategory(Notification.CATEGORY_PROGRESS)
        .setVisibility(Notification.VISIBILITY_PUBLIC)
      val percent = task.percent
      if (percent != null) {
        builder.setProgress(100, percent.coerceIn(0, 100), false)
      } else {
        builder.setProgress(0, 0, true)
      }
      if (task.cancellable && !cancelled) {
        val action = Notification.Action.Builder(
          Icon.createWithResource(context, android.R.drawable.ic_menu_close_clear_cancel),
          "取消",
          cancelIntent(context, task.id),
        ).build()
        builder.addAction(action)
      }
      return builder.build()
    }

    private fun buildResultNotification(
      context: Context,
      title: String,
      message: String,
      success: Boolean,
    ): Notification {
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
      }
      return builder
        .setSmallIcon(
          if (success) android.R.drawable.stat_sys_download_done else android.R.drawable.stat_notify_error,
        )
        .setContentTitle(title)
        .setContentText(message)
        .setContentIntent(openAppIntent(context))
        .setAutoCancel(true)
        .setOnlyAlertOnce(true)
        .setCategory(if (success) Notification.CATEGORY_STATUS else Notification.CATEGORY_ERROR)
        .setVisibility(Notification.VISIBILITY_PUBLIC)
        .build()
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var foreground = false
  private var startForegroundPending = false
  private var foregroundTaskId: String? = null
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
    createChannel(this)
    clearStaleTaskNotifications()
  }

  private fun clearStaleTaskNotifications() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    try {
      for (entry in manager.activeNotifications) {
        val notification = entry.notification
        if (notification.channelId != CHANNEL_ID) continue
        // 只清理遗留的进行中进度通知；已完成的普通通知保留给用户查看或手动清除。
        if (notification.flags and Notification.FLAG_ONGOING_EVENT != 0) {
          manager.cancel(entry.id)
        }
      }
    } catch (e: Exception) {
      Log.w(TAG, "清理遗留任务通知失败", e)
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_CANCEL -> {
        val id = intent.getStringExtra(EXTRA_TASK_ID)?.trim().orEmpty()
        if (id.isNotBlank()) {
          val known = synchronized(lock) {
            tasks.containsKey(id).also { if (it) cancelRequested.add(id) }
          }
          if (known) refreshTask(id)
        }
      }
      else -> {
        if (!foreground) startForegroundPending = true
        syncNotifications()
      }
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    if (instance === this) instance = null
    releaseWakeLock()
    super.onDestroy()
  }

  private fun activeSnapshots(): List<ManagedTask> = synchronized(lock) {
    tasks.values.map { it.copy() }
  }

  private fun snapshot(id: String): ManagedTask? = synchronized(lock) {
    tasks[id]?.copy()
  }

  private fun isCancelled(id: String): Boolean = synchronized(lock) {
    cancelRequested.contains(id)
  }

  private fun placeholderNotification(): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle("后台任务")
      .setContentText("正在准备…")
      .setContentIntent(openAppIntent(this))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(Notification.CATEGORY_PROGRESS)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .build()
  }

  private fun syncNotifications() {
    val list = activeSnapshots()
    if (list.isEmpty()) {
      // 任务可能在服务启动前就已结束；startForegroundService 后仍必须调用一次 startForeground。
      if (startForegroundPending && !foreground) {
        try {
          val notification = placeholderNotification()
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
              FG_NOTIF_ID,
              notification,
              ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
          } else {
            startForeground(FG_NOTIF_ID, notification)
          }
          foreground = true
        } catch (e: Exception) {
          Log.w(TAG, "进入后台任务前台服务失败", e)
        }
      }
      startForegroundPending = false
      stopIfIdle()
      return
    }
    val manager = getSystemService(NotificationManager::class.java)
    if (foregroundTaskId == null || list.none { it.id == foregroundTaskId }) {
      val next = list.first()
      foregroundTaskId = next.id
      if (foreground) {
        manager?.cancel(next.notifId)
      }
      val notification = buildProgressNotification(this, next, isCancelled(next.id))
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          startForeground(
            FG_NOTIF_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
          )
        } else {
          startForeground(FG_NOTIF_ID, notification)
        }
        foreground = true
      } catch (e: Exception) {
        Log.w(TAG, "无法进入后台任务前台服务", e)
        foregroundTaskId = null
      }
    } else {
      refreshTask(foregroundTaskId!!)
    }
    startForegroundPending = false
    if (foreground) acquireWakeLock()
    for (task in list) {
      if (task.id == foregroundTaskId) continue
      manager?.notify(task.notifId, buildProgressNotification(this, task, isCancelled(task.id)))
    }
  }

  private fun refreshTask(id: String) {
    val task = snapshot(id) ?: return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    val notification = buildProgressNotification(this, task, isCancelled(id))
    if (id == foregroundTaskId && foreground) {
      manager.notify(FG_NOTIF_ID, notification)
    } else if (id != foregroundTaskId) {
      manager.notify(task.notifId, notification)
    }
  }

  private fun onTaskFinished(task: ManagedTask?, message: String, success: Boolean) {
    if (task == null) {
      stopIfIdle()
      return
    }
    val manager = getSystemService(NotificationManager::class.java)
    val text = message.ifBlank { if (success) "任务已完成" else "任务失败" }
    if (!appInForeground) {
      manager?.notify(task.notifId, buildResultNotification(this, task.title, text, success))
    } else {
      // 前台模式下不展示完成通知，但必须清掉该任务独立的后台进度通知，避免残留卡在通知栏。
      manager?.cancel(task.notifId)
    }

    val remaining = activeSnapshots()
    if (task.id == foregroundTaskId) {
      foregroundTaskId = null
      if (remaining.isNotEmpty()) {
        val next = remaining.first()
        foregroundTaskId = next.id
        manager?.cancel(next.notifId)
        val notification = buildProgressNotification(this, next, isCancelled(next.id))
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
              FG_NOTIF_ID,
              notification,
              ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
          } else {
            startForeground(FG_NOTIF_ID, notification)
          }
          foreground = true
        } catch (e: Exception) {
          Log.w(TAG, "切换后台任务前台通知失败", e)
        }
      } else {
        if (foreground) {
          stopForeground(STOP_FOREGROUND_REMOVE)
          foreground = false
        }
        releaseWakeLock()
        stopSelf()
      }
    }
    if (remaining.isEmpty() && foreground) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      foreground = false
      releaseWakeLock()
      stopSelf()
      return
    }
    syncNotifications()
  }

  private fun stopIfIdle() {
    val hasActive = synchronized(lock) { tasks.isNotEmpty() }
    if (hasActive) return
    if (foreground) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      foreground = false
    }
    foregroundTaskId = null
    releaseWakeLock()
    stopSelf()
  }

  private fun acquireWakeLock() {
    try {
      if (wakeLock?.isHeld == true) return
      val pm = getSystemService(PowerManager::class.java) ?: return
      val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:task")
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
