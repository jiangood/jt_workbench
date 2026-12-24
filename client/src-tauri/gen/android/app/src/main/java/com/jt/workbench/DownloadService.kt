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
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException

/** 一个需要下载的文件；urls 按顺序作为镜像重试，支持 .part 断点续传。 */
data class DownloadFileSpec(
    val name: String,
    val urls: List<String>,
    val size: Long = -1L,
    val sha256: String? = null,
)

/** 通用后台下载任务：由业务侧描述，具体传输、通知和保活由 DownloadService 负责。 */
data class DownloadTaskSpec(
    val id: String,
    val title: String,
    val destDir: String,
    val files: List<DownloadFileSpec>,
    val completionTitle: String = title,
    val completionText: String = "下载完成",
    val failureTitle: String = "下载失败",
    val cleanDestination: Boolean = false,
)

enum class DownloadStatus {
    QUEUED,
    DOWNLOADING,
    COMPLETED,
    FAILED,
    CANCELLED,
}

data class DownloadSnapshot(
    val id: String,
    val status: DownloadStatus,
    val received: Long,
    val total: Long,
    val percent: Int,
    val fileIndex: Int,
    val fileCount: Int,
    val error: String = "",
)

interface DownloadListener {
    fun onDownloadState(snapshot: DownloadSnapshot)
}

/** 校验文件 SHA-256；未提供期望值时只做存在性假设 */
internal fun verifyFileSha256(file: File, expected: String?): Boolean {
    if (expected.isNullOrBlank()) return file.isFile
    return try {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        actual.equals(expected.trim(), ignoreCase = true)
    } catch (_: Exception) {
        false
    }
}

/**
 * 通用后台下载服务。
 *
 * <p>使用 dataSync 前台服务保持进程存活，任务与朗读、应用更新等业务解耦：业务只提交
 * 任务并监听状态，离开页面、停止朗读或切到后台都不会中断正在进行的下载。支持多镜像、
 * .part 断点续传、大小/可选 SHA-256 校验、通知栏进度与取消、完成/失败通知。</p>
 *
 * <p>任务按提交顺序串行执行；状态与监听器保存在进程内单例中，进程被杀后未完成的
 * .part 文件仍保留，下次提交同一任务会从断点继续。</p>
 */
class DownloadService : Service() {
    companion object {
        private const val ACTION_START = "com.jt.workbench.download.START"
        private const val ACTION_CANCEL_TASK = "com.jt.workbench.download.CANCEL_TASK"
        private const val EXTRA_TASK_ID = "taskId"

        private const val CHANNEL_ID = "jt_download"
        private const val NOTIFICATION_ID_PROGRESS = 4301
        private const val NOTIFICATION_ID_RESULT = 4302
        private const val TAG = "JtDownload"
        private const val CONNECT_TIMEOUT_MS = 20_000
        private const val READ_TIMEOUT_MS = 30_000

        private val lock = Any()
        private val mainHandler = Handler(Looper.getMainLooper())
        private val tasks = LinkedHashMap<String, ManagedTask>()
        private val queue = ArrayDeque<String>()
        private var activeId: String? = null

        @Volatile
        private var instance: DownloadService? = null

        private class ManagedTask(
            val spec: DownloadTaskSpec,
            var status: DownloadStatus = DownloadStatus.QUEUED,
            var received: Long = 0L,
            var total: Long = 0L,
            var fileIndex: Int = 0,
            var error: String = "",
            var lastNotifyPercent: Int = -1,
            var lastNotifyAt: Long = 0L,
            val cancelled: AtomicBoolean = AtomicBoolean(false),
            val listeners: MutableList<DownloadListener> = mutableListOf(),
        ) {
            @Volatile
            var activeConnection: HttpURLConnection? = null
        }

        private data class TaskResult(
            val status: DownloadStatus,
            val error: String = "",
        )

        /** 提交任务；若同 id 任务正在排队/下载则复用并附带监听器。 */
        fun enqueue(
            context: Context,
            spec: DownloadTaskSpec,
            listener: DownloadListener? = null,
        ): DownloadSnapshot {
            require(spec.id.isNotBlank()) { "下载任务缺少 id" }
            require(spec.files.isNotEmpty()) { "下载任务缺少文件" }
            var start = false
            val snapshot: DownloadSnapshot
            synchronized(lock) {
                val existing = tasks[spec.id]
                if (existing != null &&
                    (existing.status == DownloadStatus.QUEUED || existing.status == DownloadStatus.DOWNLOADING)
                ) {
                    if (listener != null && listener !in existing.listeners) {
                        existing.listeners.add(listener)
                    }
                    snapshot = snapshotOf(existing)
                } else {
                    val managed = ManagedTask(spec).apply {
                        total = spec.files.sumOf { if (it.size > 0L) it.size else 0L }
                    }
                    if (listener != null) managed.listeners.add(listener)
                    tasks[spec.id] = managed
                    queue.addLast(spec.id)
                    start = true
                    snapshot = snapshotOf(managed)
                }
            }
            if (listener != null) {
                mainHandler.post { listener.onDownloadState(snapshot) }
            }
            if (start) startService(context, true)
            return snapshot
        }

        fun addListener(id: String, listener: DownloadListener) {
            val snapshot = synchronized(lock) {
                val managed = tasks[id] ?: return@synchronized null
                if (listener !in managed.listeners) managed.listeners.add(listener)
                snapshotOf(managed)
            }
            if (snapshot != null) {
                mainHandler.post { listener.onDownloadState(snapshot) }
            }
        }

        fun removeListener(id: String, listener: DownloadListener) {
            synchronized(lock) {
                tasks[id]?.listeners?.remove(listener)
            }
        }

        fun status(id: String): DownloadSnapshot? = synchronized(lock) {
            tasks[id]?.let { snapshotOf(it) }
        }

        fun cancel(context: Context, id: String) {
            var needWake = false
            var connToClose: HttpURLConnection? = null
            synchronized(lock) {
                val managed = tasks[id] ?: return
                if (managed.status != DownloadStatus.QUEUED &&
                    managed.status != DownloadStatus.DOWNLOADING
                ) {
                    return
                }
                managed.cancelled.set(true)
                connToClose = managed.activeConnection
                if (managed.status == DownloadStatus.QUEUED) {
                    queue.remove(id)
                    managed.status = DownloadStatus.CANCELLED
                    needWake = true
                }
            }
            // 中断阻塞中的 read，让取消尽快生效
            try {
                connToClose?.disconnect()
            } catch (_: Exception) {
            }
            val snapshot = synchronized(lock) { tasks[id]?.let { snapshotOf(it) } }
            if (snapshot != null && snapshot.status == DownloadStatus.CANCELLED) {
                notifyListeners(snapshot)
            }
            if (needWake && instance != null) startService(context, false)
        }

        private fun startService(context: Context, foreground: Boolean) {
            val intent = Intent(context, DownloadService::class.java).setAction(ACTION_START)
            try {
                if (foreground && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (e: Exception) {
                Log.w(TAG, "启动后台下载服务失败", e)
            }
        }

        private fun snapshotOf(managed: ManagedTask): DownloadSnapshot {
            val total = managed.total
            val percent = when {
                managed.status == DownloadStatus.COMPLETED -> 100
                total > 0L -> ((managed.received * 100L) / total).toInt().coerceIn(0, 100)
                else -> 0
            }
            return DownloadSnapshot(
                id = managed.spec.id,
                status = managed.status,
                received = managed.received.coerceAtLeast(0L),
                total = total,
                percent = percent,
                fileIndex = managed.fileIndex,
                fileCount = managed.spec.files.size,
                error = managed.error,
            )
        }

        private fun notifyListeners(snapshot: DownloadSnapshot) {
            val listeners = synchronized(lock) {
                tasks[snapshot.id]?.listeners?.toList().orEmpty()
            }
            listeners.forEach { listener ->
                try {
                    listener.onDownloadState(snapshot)
                } catch (_: Exception) {
                }
            }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "jt-download").apply { isDaemon = true }
    }

    private var foreground = false
    private var workerRunning = false
    private var currentId: String? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        createChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_CANCEL_TASK -> {
                val id = intent.getStringExtra(EXTRA_TASK_ID).orEmpty()
                if (id.isNotBlank()) cancel(this, id)
            }
            ACTION_START -> main.post { processNext() }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        instance = null
        releaseWakeLock()
        val interruptedSnapshot = synchronized(lock) {
            val id = activeId
            val managed = if (id != null) tasks[id] else null
            val snapshot = if (managed != null && managed.status == DownloadStatus.DOWNLOADING) {
                managed.status = DownloadStatus.FAILED
                managed.error = "后台下载被中断"
                snapshotOf(managed)
            } else {
                null
            }
            activeId = null
            snapshot
        }
        if (interruptedSnapshot != null) notifyListeners(interruptedSnapshot)
        try {
            executor.shutdownNow()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private fun processNext() {
        if (workerRunning) return
        val next = synchronized(lock) {
            var found: ManagedTask? = null
            while (queue.isNotEmpty() && found == null) {
                val id = queue.removeFirst()
                val managed = tasks[id]
                if (managed != null && managed.status == DownloadStatus.QUEUED) {
                    managed.status = DownloadStatus.DOWNLOADING
                    managed.error = ""
                    activeId = id
                    found = managed
                }
            }
            if (found == null) activeId = null
            found
        }
        if (next == null) {
            stopIfIdle()
            return
        }
        currentId = next.spec.id
        if (!ensureForeground(next)) {
            completeTask(next, TaskResult(DownloadStatus.FAILED, "无法启动后台下载服务"))
            main.post { processNext() }
            return
        }
        acquireWakeLock()
        reportProgress(next, next.received, next.fileIndex, force = true)
        workerRunning = true
        executor.execute {
            val result = runTask(next)
            main.post {
                workerRunning = false
                completeTask(next, result)
                processNext()
            }
        }
    }

    private fun stopIfIdle() {
        if (workerRunning) return
        val hasPending = synchronized(lock) {
            queue.any { id -> tasks[id]?.status == DownloadStatus.QUEUED }
        }
        if (hasPending) return
        releaseWakeLock()
        if (foreground) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foreground = false
        }
        currentId = null
        stopSelf()
    }

    private fun completeTask(managed: ManagedTask, result: TaskResult) {
        val snapshot: DownloadSnapshot
        synchronized(lock) {
            managed.status = result.status
            managed.error = result.error
            if (result.status == DownloadStatus.COMPLETED) {
                managed.received = managed.total
                managed.fileIndex = managed.spec.files.lastIndex.coerceAtLeast(0)
            }
            if (activeId == managed.spec.id) activeId = null
            snapshot = snapshotOf(managed)
        }
        releaseWakeLock()
        if (foreground) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foreground = false
        }
        currentId = null
        notifyListeners(snapshot)
        when (result.status) {
            DownloadStatus.COMPLETED -> notifyResult(
                buildResultNotification(managed.spec, success = true, message = managed.spec.completionText)
            )
            DownloadStatus.FAILED -> notifyResult(
                buildResultNotification(
                    managed.spec,
                    success = false,
                    message = result.error.ifBlank { "下载失败" },
                )
            )
            else -> Unit
        }
    }

    private fun runTask(managed: ManagedTask): TaskResult {
        val spec = managed.spec
        val base = filesDir.canonicalFile
        val dir = File(base, spec.destDir).canonicalFile
        if (dir != base && !dir.path.startsWith(base.path + File.separator)) {
            return TaskResult(DownloadStatus.FAILED, "下载目录无效")
        }
        if (!dir.isDirectory && !dir.mkdirs()) {
            return TaskResult(DownloadStatus.FAILED, "无法创建下载目录")
        }
        if (spec.cleanDestination) {
            val keep = spec.files.flatMap { listOf(it.name, it.name + ".part") }.toSet()
            try {
                dir.listFiles()?.forEach { file ->
                    if (file.isFile && file.name !in keep) file.delete()
                }
            } catch (_: Exception) {
            }
        }
        val total = spec.files.sumOf { if (it.size > 0L) it.size else 0L }
        synchronized(lock) {
            managed.total = total
        }
        if (total <= 0L) reportProgress(managed, 0L, 0, force = true)
        var doneBefore = 0L
        for ((index, entry) in spec.files.withIndex()) {
            if (managed.cancelled.get()) return TaskResult(DownloadStatus.CANCELLED)
            val target = File(dir, entry.name).canonicalFile
            if (!target.path.startsWith(dir.path + File.separator)) {
                return TaskResult(DownloadStatus.FAILED, "下载文件名无效：${entry.name}")
            }
            if (entry.size > 0L && target.isFile && target.length() == entry.size &&
                verifyFileSha256(target, entry.sha256)
            ) {
                doneBefore += entry.size
                reportProgress(managed, doneBefore, index, force = true)
                continue
            }
            target.parentFile?.mkdirs()
            if (target.exists()) target.delete()
            val part = File(target.path + ".part")
            // 上次进程在写完后、重命名前被终止：.part 已是完整文件，校验通过直接落盘
            if (entry.size > 0L && part.isFile && part.length() == entry.size) {
                if (verifyFileSha256(part, entry.sha256)) {
                    if (target.exists()) target.delete()
                    if (part.renameTo(target)) {
                        doneBefore += entry.size
                        reportProgress(managed, doneBefore, index, force = true)
                        continue
                    }
                }
                part.delete()
            }
            var saved = false
            var lastError = "下载失败"
            reportProgress(managed, doneBefore, index, force = true)
            val maxRounds = 2
            for (round in 0 until maxRounds) {
                if (saved) break
                if (managed.cancelled.get()) return TaskResult(DownloadStatus.CANCELLED)
                if (round > 0) {
                    try {
                        Thread.sleep(500L)
                    } catch (_: InterruptedException) {
                        return TaskResult(DownloadStatus.CANCELLED)
                    }
                    Log.w(TAG, "重试下载 ${entry.name}（第 ${round + 1} 轮）")
                }
                for (url in entry.urls) {
                    if (managed.cancelled.get()) return TaskResult(DownloadStatus.CANCELLED)
                    if (entry.size > 0L && part.isFile && part.length() > entry.size) part.delete()
                    val existing = if (part.isFile) part.length() else 0L
                    reportProgress(managed, doneBefore + existing, index, force = true)
                    var conn: HttpURLConnection? = null
                    try {
                        conn = (URL(url).openConnection() as HttpURLConnection).apply {
                            connectTimeout = CONNECT_TIMEOUT_MS
                            readTimeout = READ_TIMEOUT_MS
                            instanceFollowRedirects = true
                            setRequestProperty(
                                "User-Agent",
                                if (url.contains("baidu", ignoreCase = true)) "pan.baidu.com" else "jt-workbench-android",
                            )
                            setRequestProperty("Accept-Encoding", "identity")
                            if (existing > 0L) setRequestProperty("Range", "bytes=$existing-")
                        }
                        managed.activeConnection = conn
                        val code = conn.responseCode
                        if (code == HttpURLConnection.HTTP_NOT_FOUND ||
                            code == HttpURLConnection.HTTP_GONE ||
                            code == 416
                        ) {
                            // 416：残留 .part 已无法续传（或服务端不支持该区间），清掉后从头下载
                            if (code == 416) {
                                Log.w(TAG, "续传 ${entry.name} 范围无效（HTTP 416），丢弃残片重试")
                                part.delete()
                            }
                            lastError = describeHttpCode(code)
                            Log.w(TAG, "下载 ${entry.name} 失败：$lastError（$url）")
                            continue
                        }
                        if (code != HttpURLConnection.HTTP_OK && code != 206) {
                            lastError = describeHttpCode(code)
                            Log.w(TAG, "下载 ${entry.name} 失败：$lastError（$url）")
                            continue
                        }
                        val append = code == 206 && existing > 0L
                        if (append && contentRangeStart(conn.getHeaderField("Content-Range")) != existing) {
                            // 续传起点与服务端返回不一致时丢弃残片，避免拼出损坏文件
                            Log.w(TAG, "续传 ${entry.name} 起始位置不一致，丢弃残片重试")
                            part.delete()
                            lastError = "续传位置不一致"
                            continue
                        }
                        var current = if (append) existing else 0L
                        FileOutputStream(part, append).use { out ->
                            conn.inputStream.use { input ->
                                val buffer = ByteArray(64 * 1024)
                                while (true) {
                                    if (managed.cancelled.get()) return TaskResult(DownloadStatus.CANCELLED)
                                    val count = input.read(buffer)
                                    if (count < 0) break
                                    out.write(buffer, 0, count)
                                    current += count
                                    reportProgress(managed, doneBefore + current, index)
                                }
                            }
                        }
                        val length = part.length()
                        if (entry.size > 0L && length != entry.size) {
                            lastError = "文件大小不符（可能下载不完整）"
                            Log.w(TAG, "下载 ${entry.name} 大小不符：$length != ${entry.size}")
                            if (length > entry.size) part.delete()
                            continue
                        }
                        if (length <= 0L) {
                            lastError = "下载文件为空"
                            continue
                        }
                        if (!verifyFileSha256(part, entry.sha256)) {
                            lastError = "文件校验失败（内容损坏）"
                            Log.w(TAG, "下载 ${entry.name} SHA-256 校验失败")
                            part.delete()
                            continue
                        }
                        if (target.exists()) target.delete()
                        if (part.renameTo(target)) {
                            doneBefore += if (entry.size > 0L) entry.size else length
                            reportProgress(managed, doneBefore, index, force = true)
                            saved = true
                            break
                        }
                        lastError = "保存文件失败"
                    } catch (e: Exception) {
                        if (managed.cancelled.get()) return TaskResult(DownloadStatus.CANCELLED)
                        lastError = describeException(e)
                        Log.w(TAG, "下载 ${entry.name} 失败（$url）", e)
                    } finally {
                        if (managed.activeConnection === conn) {
                            managed.activeConnection = null
                        }
                        try {
                            conn?.disconnect()
                        } catch (_: Exception) {
                        }
                    }
                }
            }
            if (!saved) {
                return TaskResult(DownloadStatus.FAILED, "${entry.name}：$lastError")
            }
        }
        return if (modelFilesComplete(spec, dir)) {
            TaskResult(DownloadStatus.COMPLETED)
        } else {
            TaskResult(DownloadStatus.FAILED, "下载文件不完整")
        }
    }

    private fun modelFilesComplete(spec: DownloadTaskSpec, dir: File): Boolean =
        spec.files.all { entry ->
            val file = File(dir, entry.name)
            file.isFile && (entry.size <= 0L || file.length() == entry.size) &&
                verifyFileSha256(file, entry.sha256)
        }

    /** 解析 Content-Range 起始字节，如 `bytes 123-456/789` */
    private fun contentRangeStart(value: String?): Long? {
        val text = value?.trim().orEmpty()
        if (!text.startsWith("bytes ", ignoreCase = true)) return null
        val range = text.substring(6).trim().substringBefore('/').trim()
        return range.substringBefore('-').trim().toLongOrNull()
    }

    private fun describeHttpCode(code: Int): String = when (code) {
        403 -> "下载源拒绝访问（HTTP 403）"
        404, 410 -> "下载文件不存在（HTTP $code）"
        416 -> "续传位置无效（HTTP 416）"
        429 -> "下载请求过于频繁（HTTP 429）"
        in 500..599 -> "下载服务器异常（HTTP $code）"
        else -> "下载源返回异常（HTTP $code）"
    }

    private fun describeException(e: Exception): String = when (e) {
        is UnknownHostException -> "网络不可用或无法解析下载地址"
        is SocketTimeoutException -> "连接下载服务器超时"
        is SSLException -> "安全连接失败"
        is ConnectException -> "无法连接下载服务器"
        is IOException -> "网络连接中断"
        else -> e.message?.takeIf { it.isNotBlank() } ?: "网络错误"
    }

    private fun reportProgress(
        managed: ManagedTask,
        received: Long,
        fileIndex: Int,
        force: Boolean = false,
    ) {
        val now = System.currentTimeMillis()
        val snapshot: DownloadSnapshot
        synchronized(lock) {
            managed.received = received.coerceAtLeast(0L)
            managed.fileIndex = fileIndex.coerceIn(0, managed.spec.files.lastIndex.coerceAtLeast(0))
            val percent = snapshotOf(managed).percent
            val interval = if (percent != managed.lastNotifyPercent) 200L else 700L
            if (!force && now - managed.lastNotifyAt < interval) return
            managed.lastNotifyPercent = percent
            managed.lastNotifyAt = now
            snapshot = snapshotOf(managed)
        }
        mainHandler.post {
            notifyListeners(snapshot)
            val svc = instance ?: return@post
            if (svc.foreground && svc.currentId == snapshot.id) {
                svc.notifyProgress(snapshot)
            }
        }
    }

    /* ---------------- 通知 ---------------- */

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "后台下载",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "离线语音模型与应用更新等后台下载进度"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun notificationBuilder(): Notification.Builder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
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

    private fun cancelIntent(taskId: String): PendingIntent {
        val intent = Intent(this, DownloadService::class.java)
            .setAction(ACTION_CANCEL_TASK)
            .putExtra(EXTRA_TASK_ID, taskId)
        return PendingIntent.getService(
            this,
            taskId.hashCode(),
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun buildProgressNotification(snapshot: DownloadSnapshot): Notification {
        val spec = synchronized(lock) { tasks[snapshot.id]?.spec } ?: return buildResultNotificationFallback()
        val total = snapshot.total
        val status = if (total > 0L) {
            val index = (snapshot.fileIndex + 1).coerceAtMost(snapshot.fileCount)
            val filePart = if (snapshot.fileCount > 1) " ($index/${snapshot.fileCount})" else ""
            "${snapshot.percent}%${filePart} · ${formatBytes(snapshot.received)} / ${formatBytes(total)}"
        } else {
            formatBytes(snapshot.received)
        }
        val cancel = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
            "取消",
            cancelIntent(snapshot.id),
        ).build()
        val builder = notificationBuilder()
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(spec.title)
            .setContentText("正在下载 $status")
            .setContentIntent(openAppIntent())
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(cancel)
        if (total > 0L) {
            builder.setProgress(100, snapshot.percent, false)
        } else {
            builder.setProgress(0, 0, true)
        }
        return builder.build()
    }

    private fun buildResultNotificationFallback(): Notification =
        notificationBuilder()
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("后台下载")
            .setContentText("下载任务已结束")
            .setContentIntent(openAppIntent())
            .setAutoCancel(true)
            .build()

    private fun buildResultNotification(
        spec: DownloadTaskSpec,
        success: Boolean,
        message: String,
    ): Notification {
        val builder = notificationBuilder()
            .setSmallIcon(
                if (success) android.R.drawable.stat_sys_download_done
                else android.R.drawable.stat_notify_error
            )
            .setContentTitle(if (success) spec.completionTitle else spec.failureTitle)
            .setContentText(message)
            .setContentIntent(openAppIntent())
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setCategory(
                if (success) Notification.CATEGORY_STATUS else Notification.CATEGORY_ERROR
            )
            .setVisibility(Notification.VISIBILITY_PUBLIC)
        return builder.build()
    }

    private fun notifyProgress(snapshot: DownloadSnapshot) {
        try {
            getSystemService(NotificationManager::class.java)
                ?.notify(NOTIFICATION_ID_PROGRESS, buildProgressNotification(snapshot))
        } catch (_: Exception) {
        }
    }

    private fun notifyResult(notification: Notification) {
        try {
            getSystemService(NotificationManager::class.java)
                ?.notify(NOTIFICATION_ID_RESULT, notification)
        } catch (_: Exception) {
        }
    }

    private fun ensureForeground(managed: ManagedTask): Boolean {
        val snapshot = synchronized(lock) { snapshotOf(managed) }
        val notification = buildProgressNotification(snapshot)
        if (foreground) {
            try {
                getSystemService(NotificationManager::class.java)
                    ?.notify(NOTIFICATION_ID_PROGRESS, notification)
            } catch (_: Exception) {
            }
            return true
        }
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID_PROGRESS,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(NOTIFICATION_ID_PROGRESS, notification)
            }
            foreground = true
            true
        } catch (e: Exception) {
            Log.w(TAG, "启动后台下载前台服务失败", e)
            foreground = false
            false
        }
    }

    private fun formatBytes(bytes: Long): String {
        if (bytes < 1024L) return "$bytes B"
        val kb = bytes / 1024.0
        if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
        val mb = kb / 1024.0
        if (mb < 1024.0) return String.format(Locale.US, "%.1f MB", mb)
        return String.format(Locale.US, "%.2f GB", mb / 1024.0)
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        try {
            val power = getSystemService(PowerManager::class.java) ?: return
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jt-workbench:download").apply {
                setReferenceCounted(false)
                acquire(30 * 60 * 1000L)
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.takeIf { it.isHeld }?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }
}
