package com.jt.workbench

import android.content.Context
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.StorageMigrationTask
import com.jt.workbench.data.TokenStore
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors

data class StorageMigrationActiveTask(
    val targetKey: String,
    val filename: String,
    val stage: String,
    val bytes: Long = 0L,
    val totalBytes: Long? = null,
    val fraction: Float = 0f,
) {
    val percent: Int?
        get() = totalBytes
            ?.takeIf { it > 0L }
            ?.let { ((bytes * 100L) / it).toInt().coerceIn(0, 100) }
}

data class StorageMigrationState(
    val running: Boolean = false,
    val totalTasks: Int? = null,
    val processed: Int = 0,
    val failed: Int = 0,
    val skipped: Int = 0,
    val activeTasks: List<StorageMigrationActiveTask> = emptyList(),
    val overallProgress: Float? = null,
    val completedBytes: Long = 0L,
    val totalBytes: Long? = null,
    val message: String? = null,
    val error: String? = null,
    val done: Boolean = false,
) {
    val attempted: Int
        get() = processed + failed
    val activeCount: Int
        get() = activeTasks.size
}

internal sealed interface StorageMigrationOutcome {
    data class Completed(val message: String, val hasFailed: Boolean) : StorageMigrationOutcome
    data class Stopped(val message: String) : StorageMigrationOutcome
    data class Unauthorized(val message: String) : StorageMigrationOutcome
    data class Interrupted(val message: String) : StorageMigrationOutcome
}

private fun migrationFileToken(targetKey: String): String =
    MessageDigest.getInstance("SHA-256")
        .digest(targetKey.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }
        .take(32)

internal fun migrationFormatBytes(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    if (mb < 1024) return String.format(Locale.US, "%.1f MB", mb)
    return String.format(Locale.US, "%.2f GB", mb / 1024.0)
}

private const val STAGE_DOWNLOAD = "下载中"
private const val STAGE_UPLOAD = "上传到百度网盘"
private const val STAGE_REGISTER = "登记中"

private fun migrationTaskFraction(stage: String, bytes: Long, total: Long?): Float {
    val ratio = if (total != null && total > 0L) {
        (bytes.toFloat() / total.toFloat()).coerceIn(0f, 1f)
    } else {
        null
    }
    return when (stage) {
        STAGE_DOWNLOAD -> when {
            ratio != null -> 0.5f * ratio
            bytes > 0L -> 0.25f
            else -> 0f
        }
        STAGE_UPLOAD -> if (ratio != null) 0.5f + 0.5f * ratio else 0.5f
        STAGE_REGISTER -> 0.95f
        else -> 0f
    }
}

/**
 * 历史存储迁移执行器：在 [StorageMigrationService] 前台服务中并发执行下载旧对象并直传百度网盘。
 * 本地保留 .part 与上传会话状态，网络中断/应用被杀后可断点续传；任务失败不会阻塞其他并发任务。
 */
object StorageMigrationRunner {
    const val CONCURRENCY = 6
    private const val BATCH_LIMIT = 100
    val state = MutableStateFlow(StorageMigrationState())

    fun start(context: Context) {
        StorageMigrationService.start(context)
    }

    fun stop(context: Context) {
        StorageMigrationService.stop(context)
    }

    internal suspend fun run(
        context: Context,
        onUpdate: (StorageMigrationState) -> Unit,
    ): StorageMigrationOutcome {
        val appContext = context.applicationContext
        val dir = File(appContext.filesDir, "storage-migration").apply { mkdirs() }
        val api = JtApi(TokenStore(appContext))
        val lock = Any()
        val active = LinkedHashMap<String, StorageMigrationActiveTask>()
        val pendingTargets = LinkedHashSet<String>()
        val failedTargets = LinkedHashSet<String>()
        val wake = Channel<Unit>(Channel.CONFLATED)
        var processed = 0
        var failed = 0
        var skipped = 0
        var totalTasks: Int? = null
        var totalBytes: Long? = null
        var completedBytes = 0L
        var statusMessage = "准备开始迁移…"
        var lastNotifyAt = 0L

        fun snapshot(
            running: Boolean,
            done: Boolean = false,
            error: String? = null,
            message: String? = null,
        ): StorageMigrationState = synchronized(lock) {
            val activeList = active.values.toList()
            val inFlight = activeList.sumOf { it.fraction.toDouble() }.toFloat()
            val total = totalTasks
            val overall = if (total != null && total > 0) {
                ((processed + failed + inFlight) / total.toFloat()).coerceIn(0f, 1f)
            } else {
                null
            }
            StorageMigrationState(
                running = running,
                totalTasks = total,
                processed = processed,
                failed = failed,
                skipped = skipped,
                activeTasks = activeList,
                overallProgress = overall,
                completedBytes = completedBytes,
                totalBytes = totalBytes,
                message = message ?: statusMessage,
                error = error,
                done = done,
            )
        }

        fun publish(
            forceNotify: Boolean = false,
            running: Boolean = true,
            done: Boolean = false,
            error: String? = null,
            message: String? = null,
        ) {
            val next: StorageMigrationState
            val emit: Boolean
            synchronized(lock) {
                next = snapshot(running = running, done = done, error = error, message = message)
                state.value = next
                val now = System.currentTimeMillis()
                if (forceNotify || now - lastNotifyAt >= 500L) {
                    lastNotifyAt = now
                    emit = true
                } else {
                    emit = false
                }
            }
            if (emit) onUpdate(next)
        }

        fun setActive(
            task: StorageMigrationTask,
            stage: String,
            bytes: Long = 0L,
            total: Long? = task.size,
        ) {
            synchronized(lock) {
                active[task.targetKey] = StorageMigrationActiveTask(
                    targetKey = task.targetKey,
                    filename = task.filename,
                    stage = stage,
                    bytes = bytes,
                    totalBytes = total,
                    fraction = migrationTaskFraction(stage, bytes, total),
                )
            }
            publish()
        }

        suspend fun processTask(task: StorageMigrationTask) {
            val token = migrationFileToken(task.targetKey)
            val dataFile = File(dir, "$token.part")
            val uploadStateFile = File(dir, "$token.upload.json")
            try {
                if (task.skipUpload) {
                    setActive(task, STAGE_REGISTER, task.size ?: 0L, task.size ?: 0L)
                    api.migrationComplete(task, null)
                    runCatching { dataFile.delete() }
                    runCatching { uploadStateFile.delete() }
                    synchronized(lock) {
                        skipped += 1
                        processed += 1
                        active.remove(task.targetKey)
                        pendingTargets.remove(task.targetKey)
                        completedBytes += (task.size ?: 0L).coerceAtLeast(0L)
                        statusMessage = "已登记 ${task.filename}（服务端已有文件）"
                    }
                    wake.trySend(Unit)
                    publish(forceNotify = true)
                    return
                }
                val downloadUrl = task.downloadUrl
                if (downloadUrl.isNullOrBlank()) throw ApiException("缺少旧文件下载地址")
                setActive(task, STAGE_DOWNLOAD, 0L, task.size)
                api.downloadMigrationUrl(downloadUrl, dataFile, task.size) { received, total ->
                    setActive(task, STAGE_DOWNLOAD, received, total ?: task.size)
                }
                val downloadedSize = dataFile.length()
                if (task.size != null && task.size > 0L && downloadedSize != task.size) {
                    throw ApiException("下载文件大小不一致，稍后将续传")
                }
                setActive(task, STAGE_UPLOAD, 0L, downloadedSize)
                api.uploadStorageMigrationFile(task, dataFile, uploadStateFile) { sent, total ->
                    setActive(task, STAGE_UPLOAD, sent, total)
                }
                setActive(task, STAGE_REGISTER, downloadedSize, downloadedSize)
                api.migrationComplete(task, downloadedSize)
                runCatching { dataFile.delete() }
                runCatching { uploadStateFile.delete() }
                synchronized(lock) {
                    processed += 1
                    active.remove(task.targetKey)
                    pendingTargets.remove(task.targetKey)
                    completedBytes += downloadedSize
                    statusMessage = "已完成 ${task.filename}"
                }
                wake.trySend(Unit)
                publish(forceNotify = true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                throw e
            } catch (e: Throwable) {
                val msg = e.message ?: "未知错误"
                synchronized(lock) {
                    failed += 1
                    active.remove(task.targetKey)
                    pendingTargets.remove(task.targetKey)
                    if (failedTargets.add(task.targetKey)) {
                        while (failedTargets.size > 500) {
                            val first = failedTargets.first()
                            failedTargets.remove(first)
                        }
                    }
                    statusMessage = "失败：${task.filename}：$msg（已继续其他任务）"
                }
                wake.trySend(Unit)
                publish(forceNotify = true)
            }
        }

        try {
            val taskChannel = Channel<StorageMigrationTask>(capacity = BATCH_LIMIT * 2)
            val fetchDispatcher = Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, "storage-migration-fetch").apply { isDaemon = true }
            }.asCoroutineDispatcher()
            try {
                coroutineScope {
                    // 独立单线程预取任务队列，不占用迁移工作协程，避免批次切换时工作线程空等。
                    launch(fetchDispatcher) {
                        while (currentCoroutineContext().isActive) {
                            var closeNow = false
                            var exclude: List<String> = emptyList()
                            var markFetching = false
                            synchronized(lock) {
                                val total = totalTasks
                                closeNow = total != null && total > 0 &&
                                    pendingTargets.size + processed + failed >= total
                                if (!closeNow) {
                                    exclude = failedTargets.toList() + pendingTargets.toList()
                                    if (pendingTargets.isEmpty()) {
                                        statusMessage = "获取迁移任务中…"
                                        markFetching = true
                                    }
                                }
                            }
                            if (closeNow) {
                                taskChannel.close()
                                return@launch
                            }
                            if (markFetching) publish(forceNotify = true)
                            val batch = api.migrationNext(exclude, limit = BATCH_LIMIT)
                            if (batch.totalTasks != null) {
                                synchronized(lock) {
                                    if (totalTasks == null) {
                                        totalTasks = batch.totalTasks
                                        totalBytes = batch.totalBytes
                                    }
                                }
                            }
                            if (batch.tasks.isEmpty()) {
                                val pendingCount = synchronized(lock) { pendingTargets.size }
                                if (pendingCount == 0) {
                                    taskChannel.close()
                                    return@launch
                                }
                                withTimeoutOrNull(1000L) { wake.receive() }
                                continue
                            }
                            synchronized(lock) {
                                batch.tasks.forEach { pendingTargets.add(it.targetKey) }
                            }
                            for (task in batch.tasks) {
                                taskChannel.send(task)
                            }
                        }
                        taskChannel.close()
                    }
                    repeat(CONCURRENCY) {
                        launch {
                            for (task in taskChannel) {
                                processTask(task)
                            }
                        }
                    }
                }
            } finally {
                fetchDispatcher.close()
            }
            val hasFailed: Boolean
            val finalMessage: String
            synchronized(lock) {
                hasFailed = failed > 0
                finalMessage = if (failed > 0) {
                    "迁移结束：已处理 $processed，失败 $failed，跳过 $skipped"
                } else {
                    "迁移完成：已处理 $processed，跳过 $skipped"
                }
                statusMessage = finalMessage
            }
            publish(forceNotify = true, running = false, done = true, message = finalMessage)
            return StorageMigrationOutcome.Completed(finalMessage, hasFailed)
        } catch (e: CancellationException) {
            val stoppedMessage = synchronized(lock) {
                "已停止；再次开始会从断点继续（已处理 $processed，失败 $failed）"
            }
            state.value = snapshot(running = false, message = stoppedMessage)
            throw e
        } catch (e: UnauthorizedException) {
            val message = "登录已失效，请重新登录后继续"
            state.value = snapshot(running = false, error = "登录已失效", message = message)
            return StorageMigrationOutcome.Unauthorized(message)
        } catch (e: Throwable) {
            val msg = e.message ?: "迁移失败"
            val message = "迁移中断：$msg；再次开始会从断点继续"
            state.value = snapshot(running = false, error = msg, message = message)
            return StorageMigrationOutcome.Interrupted(message)
        }
    }
}
