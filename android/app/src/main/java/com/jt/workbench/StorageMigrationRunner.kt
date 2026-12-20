package com.jt.workbench

import android.content.Context
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.StorageMigrationTask
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import java.security.MessageDigest
import java.util.Locale

data class StorageMigrationState(
    val running: Boolean = false,
    val processed: Int = 0,
    val failed: Int = 0,
    val skipped: Int = 0,
    val current: String = "",
    val stage: String = "",
    val progressBytes: Long = 0L,
    val totalBytes: Long? = null,
    val message: String? = null,
    val error: String? = null,
    val done: Boolean = false,
)

private fun migrationFileToken(targetKey: String): String =
    MessageDigest.getInstance("SHA-256")
        .digest(targetKey.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }
        .take(32)

private fun migrationFormatBytes(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    if (mb < 1024) return String.format(Locale.US, "%.1f MB", mb)
    return String.format(Locale.US, "%.2f GB", mb / 1024.0)
}

/**
 * 临时客户端迁移任务：在手机上直接从旧存储下载并直传百度网盘，绕过服务端带宽。
 * 本地保留 .part 与上传会话状态，网络中断/应用被杀后可断点续传。
 */
object StorageMigrationRunner {
    val state = MutableStateFlow(StorageMigrationState())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null

    private fun migrationDir(context: Context): File =
        File(context.applicationContext.filesDir, "storage-migration").apply { mkdirs() }

    fun start(context: Context, api: JtApi) {
        if (job?.isActive == true) return
        val appContext = context.applicationContext
        val dir = migrationDir(appContext)
        state.value = StorageMigrationState(running = true, message = "准备开始迁移…")
        TransferNotifications.start(appContext, TransferKind.UPLOAD, "历史存储迁移", "准备开始迁移…")
        job = scope.launch {
            val failedTargets = LinkedHashSet<String>()
            var processed = 0
            var failed = 0
            var skipped = 0
            var lastNotify = 0L

            fun updateNotification(text: String, percent: Float? = null) {
                TransferNotifications.update(appContext, TransferKind.UPLOAD, "历史存储迁移", text, percent)
            }

            fun publish(
                stage: String,
                current: String = state.value.current,
                bytes: Long = state.value.progressBytes,
                total: Long? = state.value.totalBytes,
                forceNotify: Boolean = false,
            ) {
                state.value = state.value.copy(
                    running = true,
                    processed = processed,
                    failed = failed,
                    skipped = skipped,
                    current = current,
                    stage = stage,
                    progressBytes = bytes,
                    totalBytes = total,
                    message = stage,
                    done = false,
                    error = null,
                )
                val now = System.currentTimeMillis()
                if (forceNotify || now - lastNotify >= 500L) {
                    lastNotify = now
                    val percent = if (total != null && total > 0L) (bytes * 100 / total).toFloat() else null
                    val title = if (current.isNotBlank()) "$current · $stage" else stage
                    val text = if (total != null && total > 0L) {
                        "${migrationFormatBytes(bytes)} / ${migrationFormatBytes(total)}"
                    } else {
                        "已处理 $processed，失败 $failed"
                    }
                    updateNotification("$title（$text）", percent)
                }
            }

            try {
                while (currentCoroutineContext().isActive) {
                    publish("获取任务中…","")
                    val batch = api.migrationNext(failedTargets.toList())
                    if (batch.tasks.isEmpty()) {
                        val message = if (failed > 0) {
                            "迁移结束：已处理 $processed，失败 $failed，跳过 $skipped"
                        } else {
                            "迁移完成：已处理 $processed，跳过 $skipped"
                        }
                        state.value = state.value.copy(
                            running = false,
                            processed = processed,
                            failed = failed,
                            skipped = skipped,
                            current = "",
                            stage = "",
                            progressBytes = 0L,
                            totalBytes = null,
                            message = message,
                            error = null,
                            done = true,
                        )
                        TransferNotifications.finish(
                            appContext,
                            if (failed > 0) "历史存储迁移完成（有失败）" else "历史存储迁移完成",
                            message,
                            error = failed > 0,
                        )
                        return@launch
                    }
                    for (task in batch.tasks) {
                        if (!currentCoroutineContext().isActive) break
                        try {
                            val dataFile = File(dir, "${migrationFileToken(task.targetKey)}.part")
                            val uploadStateFile = File(dir, "${migrationFileToken(task.targetKey)}.upload.json")
                            if (task.skipUpload) {
                                skipped += 1
                                publish("服务端已有文件，登记中…", task.filename)
                                api.migrationComplete(task, null)
                                runCatching { dataFile.delete() }
                                runCatching { uploadStateFile.delete() }
                            } else {
                                val downloadUrl = task.downloadUrl
                                if (downloadUrl.isNullOrBlank()) throw ApiException("缺少旧文件下载地址")
                                publish("下载旧文件", task.filename, 0L, task.size)
                                api.downloadMigrationUrl(downloadUrl, dataFile, task.size) { received, total ->
                                    val current = state.value
                                    state.value = current.copy(
                                        stage = "下载旧文件",
                                        current = task.filename,
                                        progressBytes = received,
                                        totalBytes = total ?: task.size,
                                        message = "下载 ${task.filename} ${migrationFormatBytes(received)}",
                                    )
                                    val now = System.currentTimeMillis()
                                    if (now - lastNotify >= 500L) {
                                        lastNotify = now
                                        val percent = if (total != null && total > 0L) (received * 100 / total).toFloat() else null
                                        updateNotification(
                                            "下载 ${task.filename} ${migrationFormatBytes(received)}",
                                            percent,
                                        )
                                    }
                                }
                                val downloadedSize = dataFile.length()
                                if (task.size != null && task.size > 0L && downloadedSize != task.size) {
                                    throw ApiException("下载文件大小不一致，稍后将续传")
                                }
                                publish("上传到百度网盘", task.filename, 0L, downloadedSize, forceNotify = true)
                                api.uploadStorageMigrationFile(task, dataFile, uploadStateFile) { sent, total ->
                                    val current = state.value
                                    state.value = current.copy(
                                        stage = "上传到百度网盘",
                                        current = task.filename,
                                        progressBytes = sent,
                                        totalBytes = total,
                                        message = "上传 ${task.filename} ${migrationFormatBytes(sent)}",
                                    )
                                    val now = System.currentTimeMillis()
                                    if (now - lastNotify >= 500L) {
                                        lastNotify = now
                                        val percent = if (total > 0L) (sent * 100 / total).toFloat() else null
                                        updateNotification(
                                            "上传 ${task.filename} ${migrationFormatBytes(sent)}",
                                            percent,
                                        )
                                    }
                                }
                                publish("登记完成", task.filename, downloadedSize, downloadedSize, forceNotify = true)
                                api.migrationComplete(task, downloadedSize)
                                runCatching { dataFile.delete() }
                                runCatching { uploadStateFile.delete() }
                            }
                            processed += 1
                            state.value = state.value.copy(
                                processed = processed,
                                failed = failed,
                                skipped = skipped,
                                current = "",
                                stage = "已完成 ${task.filename}",
                                message = "已处理 $processed，失败 $failed，跳过 $skipped",
                            )
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: UnauthorizedException) {
                            throw e
                        } catch (e: Throwable) {
                            failed += 1
                            failedTargets.add(task.targetKey)
                            if (failedTargets.size > 500) {
                                val first = failedTargets.first()
                                failedTargets.remove(first)
                            }
                            val msg = e.message ?: "未知错误"
                            state.value = state.value.copy(
                                failed = failed,
                                current = "",
                                message = "失败：${task.filename}：$msg；已继续下一个任务",
                                error = msg,
                            )
                            updateNotification("${task.filename} 失败，继续下一个任务")
                        }
                    }
                }
            } catch (e: CancellationException) {
                state.value = state.value.copy(
                    running = false,
                    current = "",
                    stage = "",
                    message = "已停止；再次开始会从断点继续（已处理 $processed，失败 $failed）",
                )
                TransferNotifications.finish(
                    appContext,
                    "历史存储迁移已停止",
                    "再次开始会从断点继续；已处理 $processed 个",
                    clear = true,
                )
                throw e
            } catch (e: UnauthorizedException) {
                state.value = state.value.copy(
                    running = false,
                    current = "",
                    stage = "",
                    message = "登录已失效，请重新登录后继续",
                    error = "登录已失效",
                )
                TransferNotifications.finish(
                    appContext,
                    "历史存储迁移已停止",
                    "登录已失效",
                    error = true,
                    clear = true,
                )
            } catch (e: Throwable) {
                val msg = e.message ?: "迁移失败"
                state.value = state.value.copy(
                    running = false,
                    current = "",
                    stage = "",
                    message = "迁移中断：$msg；再次开始会从断点继续",
                    error = msg,
                )
                TransferNotifications.finish(
                    appContext,
                    "历史存储迁移已中断",
                    "$msg；再次开始会从断点继续",
                    error = true,
                )
            } finally {
                job = null
            }
        }
    }

    fun stop() {
        job?.cancel()
    }
}
