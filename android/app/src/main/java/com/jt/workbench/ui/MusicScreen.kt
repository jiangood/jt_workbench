package com.jt.workbench.ui

import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.LibraryMusic
import androidx.compose.material.icons.outlined.SearchOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.jt.workbench.MusicPlayback
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.CachedMusic
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.LrcParser
import com.jt.workbench.data.MusicCache
import com.jt.workbench.data.MusicItem
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale
import kotlin.math.roundToInt

private val SUPPORTED_AUDIO_EXTS = setOf(
    "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "wma", "ape", "aif", "aiff",
)

private fun isSupportedAudioName(name: String): Boolean {
    if (name.startsWith(".")) return false
    val ext = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
    return ext in SUPPORTED_AUDIO_EXTS
}

private fun normalizeAudioFilename(name: String): String = name.trim().lowercase(Locale.ROOT)

private fun isDuplicateAudioError(error: Throwable): Boolean {
    val message = error.message.orEmpty()
    return message.contains("同名") && (message.contains("已存在") || message.contains("重复"))
}

internal fun formatClock(ms: Long): String {
    val total = (ms.coerceAtLeast(0L) / 1000L)
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s)
    else String.format(Locale.US, "%d:%02d", m, s)
}

internal fun formatDurationSeconds(seconds: Int?): String =
    if (seconds == null || seconds <= 0) "--:--" else formatClock(seconds * 1000L)

internal fun formatMusicSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    else -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

internal fun trackSubtitle(music: MusicItem): String =
    listOfNotNull(music.artist, music.album).filter { it.isNotBlank() }.joinToString(" · ").ifBlank { "未知歌手" }

private enum class MusicFilter(val label: String) {
    ALL("全部"),
    OFFLINE("已下载"),
    ONLINE("未下载"),
    LIKED("喜欢"),
}

@Composable
fun MusicScreen(
    api: JtApi,
    onUnauthorized: () -> Unit,
    canUpload: Boolean = false,
    onOpenPlayer: () -> Unit = {},
) {
    val context = LocalContext.current
    val cache = remember { MusicPlayback.cache }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val scope = rememberCoroutineScope()

    var tracks by remember { mutableStateOf<List<MusicItem>>(emptyList()) }
    var libraryTracks by remember { mutableStateOf<List<MusicItem>>(emptyList()) }
    var cacheInfo by remember { mutableStateOf<Map<String, CachedMusic?>>(emptyMap()) }
    var keyword by remember { mutableStateOf("") }
    var filter by remember { mutableStateOf(MusicFilter.ALL) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    var downloadingId by remember { mutableStateOf<String?>(null) }
    var downloadPercent by remember { mutableStateOf<Float?>(null) }
    var syncingAll by remember { mutableStateOf(false) }
    var syncStatus by remember { mutableStateOf<String?>(null) }
    var uploading by remember { mutableStateOf(false) }
    var uploadPercent by remember { mutableStateOf<Float?>(null) }
    var uploadName by remember { mutableStateOf<String?>(null) }
    var uploadStatus by remember { mutableStateOf<String?>(null) }
    var uploadStatusIsError by remember { mutableStateOf(false) }
    var uploadMenuOpen by remember { mutableStateOf(false) }
    var headerMenuOpen by remember { mutableStateOf(false) }
    var pendingRemoval by remember { mutableStateOf<MusicItem?>(null) }
    var lyricUploading by remember { mutableStateOf(false) }
    var autoRunning by remember { mutableStateOf(false) }
    var lyricStatus by remember { mutableStateOf<String?>(null) }
    val requestTransferNotification = rememberTransferNotificationRequester()

    val currentTrackId = MusicPlayback.currentTrack?.id
    val isPlaying = MusicPlayback.isPlaying
    val playerError = MusicPlayback.playerError

    fun load() {
        scope.launch {
            loading = true
            error = null
            try {
                val query = keyword.trim()
                val loaded = api.musicPage(query.takeIf { it.isNotEmpty() })
                val all = if (query.isEmpty()) loaded else api.musicPage(null)
                tracks = loaded
                libraryTracks = all
                MusicPlayback.updateQueue(all)
                cacheInfo = withContext(Dispatchers.IO) {
                    all.associate { it.id to cache.info(it.id) }
                }
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "加载音乐失败"
            } finally {
                loading = false
            }
        }
    }

    fun playTrack(music: MusicItem) {
        val cached = cacheInfo[music.id] ?: cache.info(music.id)
        val file = cache.audioFile(music.id)
        if (cached == null || file == null) {
            error = "请先同步下载《${music.title}》到本地后再播放"
            return
        }
        error = null
        MusicPlayback.clearNotice()
        requestTransferNotification()
        if (MusicPlayback.play(music, libraryTracks)) {
            onOpenPlayer()
        } else {
            error = MusicPlayback.notice ?: "播放失败"
        }
    }

    suspend fun downloadTrack(
        music: MusicItem,
        manageNotification: Boolean = true,
        notificationTitle: String = "正在下载音乐",
    ): Boolean {
        if (downloadingId != null || uploading) return false
        if (manageNotification) {
            requestTransferNotification()
            TransferNotifications.start(
                context,
                TransferKind.DOWNLOAD,
                notificationTitle,
                "《${music.title}》准备下载…",
            )
        }
        downloadingId = music.id
        downloadPercent = null
        error = null
        val ext = MusicCache.extensionOf(music.format, music.filename) ?: "audio"
        val temp = withContext(Dispatchers.IO) { cache.partialFile(music.id, music.version) }
        return try {
            val result = api.downloadMusicToFile(music.id, temp) { received, total ->
                val pct = if (total != null && total > 0L) {
                    (received * 100f / total).coerceIn(0f, 100f)
                } else {
                    null
                }
                mainHandler.post {
                    if (downloadingId == music.id) downloadPercent = pct
                    val suffix = pct?.let { "${it.roundToInt()}%" } ?: "下载中…"
                    TransferNotifications.update(
                        context,
                        TransferKind.DOWNLOAD,
                        notificationTitle,
                        "《${music.title}》 $suffix",
                        pct,
                    )
                }
            }
            val entry = withContext(Dispatchers.IO) { cache.commit(music.id, temp, result.version, ext) }
            cacheInfo = cacheInfo + (music.id to entry)
            if (music.hasLrc) {
                try {
                    val text = api.downloadMusicLrc(music.id)
                    if (text != null) {
                        withContext(Dispatchers.IO) { cache.commitLyric(music.id, text, music.lrcVersion) }
                    }
                } catch (_: Throwable) {
                    // 歌词下载失败不阻断音频同步，播放时会再次尝试
                }
            }
            if (manageNotification) {
                TransferNotifications.finish(context, "音乐下载完成", "《${music.title}》已同步到本地")
            }
            true
        } catch (e: UnauthorizedException) {
            if (manageNotification) {
                TransferNotifications.finish(context, "下载已中止", "《${music.title}》", clear = true)
            }
            onUnauthorized()
            false
        } catch (e: Throwable) {
            error = e.message ?: "同步下载失败"
            if (manageNotification) {
                TransferNotifications.finish(
                    context,
                    "音乐下载失败",
                    "《${music.title}》${e.message?.let { "：$it" } ?: ""}",
                    error = true,
                )
            }
            false
        } finally {
            downloadingId = null
            downloadPercent = null
        }
    }

    fun syncAll() {
        if (syncingAll || downloadingId != null || uploading) return
        val targets = libraryTracks.filter { track ->
            val cached = cacheInfo[track.id]
            cached == null || MusicCache.isStale(cached.version, track.version)
        }
        if (targets.isEmpty()) {
            syncStatus = "全部歌曲已同步到本地"
            return
        }
        requestTransferNotification()
        syncingAll = true
        syncStatus = "准备同步 ${targets.size} 首歌曲…"
        scope.launch {
            TransferNotifications.start(
                context,
                TransferKind.DOWNLOAD,
                "正在同步音乐",
                "准备同步 ${targets.size} 首歌曲…",
            )
            var okCount = 0
            var failedCount = 0
            try {
                for ((index, track) in targets.withIndex()) {
                    syncStatus = "正在同步 ${index + 1}/${targets.size}：${track.title}"
                    TransferNotifications.update(
                        context,
                        TransferKind.DOWNLOAD,
                        "正在同步音乐",
                        "${index + 1}/${targets.size} · ${track.title}",
                    )
                    if (downloadTrack(track, manageNotification = false, notificationTitle = "正在同步音乐")) {
                        okCount++
                    } else {
                        failedCount++
                    }
                }
            } finally {
                syncingAll = false
                syncStatus = if (failedCount > 0) {
                    "同步完成：成功 $okCount 首，失败 $failedCount 首"
                } else {
                    "同步完成：已下载 $okCount 首"
                }
                TransferNotifications.finish(
                    context,
                    if (okCount == 0 && failedCount > 0) "音乐同步失败" else "音乐同步完成",
                    syncStatus.orEmpty(),
                    error = okCount == 0 && failedCount > 0,
                )
            }
        }
    }

    fun removeCache(music: MusicItem) {
        MusicPlayback.stopIfCurrent(music.id)
        scope.launch {
            withContext(Dispatchers.IO) { cache.remove(music.id) }
            cacheInfo = cacheInfo + (music.id to null)
        }
    }

    LaunchedEffect(refreshKey, keyword) {
        if (keyword.isNotBlank()) delay(300)
        load()
    }

    fun startUpload(uris: List<Uri>, treeUri: Uri? = null) {
        if (uploading) return
        requestTransferNotification()
        uploading = true
        uploadPercent = null
        uploadStatus = null
        uploadStatusIsError = false
        scope.launch {
            var finishedNotification = false
            var okCount = 0
            var skippedCount = 0
            var failedCount = 0
            var firstError: String? = null
            val existingNames = libraryTracks.mapNotNull { track ->
                track.filename?.trim()?.takeIf { it.isNotEmpty() }?.let(::normalizeAudioFilename)
            }.toMutableSet()
            val resolver = context.contentResolver
            val dir = File(context.cacheDir, "uploads").apply { mkdirs() }
            try {
                TransferNotifications.start(
                    context,
                    TransferKind.UPLOAD,
                    "正在上传音乐",
                    "正在读取文件…",
                )
                val picked = withContext(Dispatchers.IO) {
                    if (treeUri != null) {
                        collectDocumentFilesFromTree(context, treeUri, ::isSupportedAudioName)
                    } else {
                        uris.map { uri ->
                            val name = queryDisplayName(resolver, uri)
                                ?: uri.lastPathSegment?.substringAfterLast('/')
                                ?: "audio.mp3"
                            uri to name
                        }
                    }
                }
                if (picked.isEmpty()) {
                    uploadStatus = "文件夹中没有可上传的音频文件"
                    uploadStatusIsError = true
                    TransferNotifications.finish(context, "无可上传文件", uploadStatus.orEmpty(), error = true)
                    finishedNotification = true
                    return@launch
                }
                for ((index, item) in picked.withIndex()) {
                    val (uri, name) = item
                    val normalizedName = normalizeAudioFilename(name)
                    if (normalizedName.isNotEmpty() && normalizedName in existingNames) {
                        skippedCount++
                        continue
                    }
                    var temp: File? = null
                    try {
                        uploadName = if (picked.size > 1) "${index + 1}/${picked.size} · $name" else name
                        uploadPercent = 0f
                        TransferNotifications.update(
                            context,
                            TransferKind.UPLOAD,
                            "正在上传音乐",
                            "${index + 1}/${picked.size} · $name",
                            0f,
                        )
                        temp = File(dir, "${System.currentTimeMillis()}_${name.replace(Regex("[^A-Za-z0-9._-]"), "_")}")
                        val target = temp
                        withContext(Dispatchers.IO) {
                            resolver.openInputStream(uri)?.use { input ->
                                target.outputStream().use { output -> input.copyTo(output) }
                            } ?: throw ApiException("读取音频文件失败")
                        }
                        api.uploadMusic(name, target) { received, total ->
                            if (total > 0L) {
                                val pct = (received * 100f / total).coerceIn(0f, 100f)
                                mainHandler.post {
                                    uploadPercent = pct
                                    TransferNotifications.update(
                                        context,
                                        TransferKind.UPLOAD,
                                        "正在上传音乐",
                                        "${index + 1}/${picked.size} · $name ${pct.roundToInt()}%",
                                        pct,
                                    )
                                }
                            }
                        }
                        okCount++
                        if (normalizedName.isNotEmpty()) existingNames.add(normalizedName)
                    } catch (e: UnauthorizedException) {
                        TransferNotifications.finish(context, "上传已中止", "登录已失效", clear = true)
                        finishedNotification = true
                        onUnauthorized()
                        return@launch
                    } catch (e: Throwable) {
                        if (isDuplicateAudioError(e)) {
                            skippedCount++
                            if (normalizedName.isNotEmpty()) existingNames.add(normalizedName)
                        } else {
                            failedCount++
                            if (firstError == null) firstError = e.message ?: "上传失败"
                        }
                    } finally {
                        runCatching { temp?.delete() }
                    }
                }
                uploadStatus = when {
                    okCount == 0 && failedCount == 0 && skippedCount > 0 ->
                        "所选歌曲均已在音乐库中，已跳过同名 $skippedCount 首"
                    else -> {
                        val parts = buildList {
                            if (okCount > 0) add("成功 $okCount 首")
                            if (skippedCount > 0) add("跳过同名 $skippedCount 首")
                            if (failedCount > 0) add("失败 $failedCount 首")
                        }
                        if (okCount == 0 && skippedCount == 0) {
                            "上传失败：${firstError ?: "未知错误"}"
                        } else {
                            "上传完成：${parts.joinToString("，")}${firstError?.takeIf { failedCount > 0 }?.let { "（$it）" } ?: ""}"
                        }
                    }
                }
                uploadStatusIsError = okCount == 0 && failedCount > 0
                TransferNotifications.finish(
                    context,
                    if (okCount > 0) "音乐上传完成" else if (failedCount > 0) "音乐上传失败" else "音乐上传结束",
                    uploadStatus.orEmpty(),
                    error = okCount == 0 && failedCount > 0,
                )
                finishedNotification = true
                if (okCount > 0) refreshKey++
            } catch (e: UnauthorizedException) {
                if (!finishedNotification) {
                    TransferNotifications.finish(context, "上传已中止", "登录已失效", clear = true)
                    finishedNotification = true
                }
                onUnauthorized()
            } catch (e: Throwable) {
                uploadStatus = "上传失败：${e.message ?: "未知错误"}"
                uploadStatusIsError = true
                if (!finishedNotification) {
                    TransferNotifications.finish(context, "音乐上传失败", uploadStatus.orEmpty(), error = true)
                    finishedNotification = true
                }
            } finally {
                uploading = false
                uploadPercent = null
                uploadName = null
            }
        }
    }

    val uploadPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        if (uris.isEmpty() || uploading) return@rememberLauncherForActivityResult
        startUpload(uris)
    }

    val folderPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenDocumentTree()
    ) { uri ->
        if (uri == null || uploading) return@rememberLauncherForActivityResult
        runCatching {
            context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startUpload(emptyList(), treeUri = uri)
    }

    fun runAutoTask(metadata: Boolean, target: MusicItem?) {
        if (autoRunning || lyricUploading || uploading || syncingAll || downloadingId != null) return
        val label = if (metadata) "自动编辑元数据" else "自动搜索歌词"
        val subject = target?.let { "《${it.title}》" } ?: "正在处理音乐曲库…"
        requestTransferNotification()
        autoRunning = true
        error = null
        lyricStatus = "正在$label：$subject"
        scope.launch {
            TransferNotifications.start(context, TransferKind.UPLOAD, "正在$label", subject)
            try {
                val result = if (metadata) {
                    api.autoMusicMetadata(target?.id, overwrite = target != null)
                } else {
                    api.autoMusicLyrics(target?.id, overwrite = target != null)
                }
                val summary = buildString {
                    append("$label 完成：成功 ${result.success} 首")
                    if (result.skipped > 0) append("，跳过 ${result.skipped} 首")
                    if (result.failed > 0) append("，失败 ${result.failed} 首")
                }
                val detail = result.failures.take(2).joinToString("；") { "${it.title}：${it.message}" }
                lyricStatus = if (detail.isNotBlank()) "$summary（$detail）" else summary
                TransferNotifications.finish(
                    context,
                    if (result.success > 0) "$label 完成" else "$label 结束",
                    lyricStatus.orEmpty(),
                    error = result.success == 0 && result.failed > 0,
                )
                if (result.success > 0) {
                    refreshKey++
                    if (metadata && currentTrackId != null && target?.id == currentTrackId) {
                        libraryTracks.firstOrNull { it.id == currentTrackId }?.let { MusicPlayback.refreshLyric(it) }
                    }
                }
            } catch (e: UnauthorizedException) {
                lyricStatus = null
                TransferNotifications.finish(context, "$label 已中止", "登录已失效", clear = true)
                onUnauthorized()
            } catch (e: Throwable) {
                lyricStatus = "$label 失败：${e.message ?: "未知错误"}"
                TransferNotifications.finish(context, "$label 失败", lyricStatus.orEmpty(), error = true)
            } finally {
                autoRunning = false
            }
        }
    }

    val lyricPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        if (uris.isEmpty() || lyricUploading || autoRunning) return@rememberLauncherForActivityResult
        requestTransferNotification()
        scope.launch {
            lyricUploading = true
            lyricStatus = "正在上传歌词…"
            TransferNotifications.start(context, TransferKind.UPLOAD, "正在上传歌词", "正在读取歌词文件…")
            try {
                val items = withContext(Dispatchers.IO) {
                    val resolver = context.contentResolver
                    uris.map { uri ->
                        var name = "lyric.lrc"
                        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                            if (cursor.moveToFirst()) {
                                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                                if (idx >= 0) name = cursor.getString(idx) ?: name
                            }
                        }
                        val bytes = resolver.openInputStream(uri)?.use { it.readBytes() } ?: ByteArray(0)
                        name to bytes
                    }
                }
                TransferNotifications.update(
                    context,
                    TransferKind.UPLOAD,
                    "正在上传歌词",
                    "正在上传 ${items.size} 个歌词文件…",
                )
                val result = api.uploadMusicLyricsBatch(items)
                lyricStatus = if (result.failures.isEmpty()) {
                    "歌词上传完成：成功 ${result.success} 首"
                } else {
                    val detail = result.failures.take(2).joinToString("；") { "${it.filename}：${it.message}" }
                    "歌词上传完成：成功 ${result.success} 首，失败 ${result.failures.size} 个（$detail）"
                }
                TransferNotifications.finish(
                    context,
                    if (result.success > 0) "歌词上传完成" else "歌词上传失败",
                    lyricStatus.orEmpty(),
                    error = result.success == 0 && result.failures.isNotEmpty(),
                )
                if (result.success > 0) refreshKey++
            } catch (e: UnauthorizedException) {
                TransferNotifications.finish(context, "歌词上传已中止", "登录已失效", clear = true)
                onUnauthorized()
            } catch (e: Throwable) {
                lyricStatus = "歌词上传失败：${e.message ?: "未知错误"}"
                TransferNotifications.finish(context, "歌词上传失败", lyricStatus.orEmpty(), error = true)
            } finally {
                lyricUploading = false
            }
        }
    }

    val cachedCount = libraryTracks.count { cacheInfo[it.id] != null }
    val cachedBytes = libraryTracks.sumOf { cacheInfo[it.id]?.size ?: 0L }
    val visibleTracks = tracks.filter { music ->
        when (filter) {
            MusicFilter.ALL -> true
            MusicFilter.OFFLINE -> cacheInfo[music.id] != null
            MusicFilter.ONLINE -> cacheInfo[music.id] == null
            MusicFilter.LIKED -> music.id in MusicPlayback.likedIds
        }
    }
    val busy = syncingAll || uploading || downloadingId != null || autoRunning || lyricUploading

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "音乐") {
            if (canUpload) {
                Box {
                    FilledTonalButton(
                        onClick = { uploadMenuOpen = true },
                        enabled = !busy,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Filled.UploadFile, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(if (uploading) "上传中" else "上传")
                    }
                    DropdownMenu(
                        expanded = uploadMenuOpen,
                        onDismissRequest = { uploadMenuOpen = false },
                    ) {
                        DropdownMenuItem(
                            text = { Text("选择文件（可多选）") },
                            leadingIcon = { Icon(Icons.Filled.UploadFile, contentDescription = null) },
                            onClick = {
                                uploadMenuOpen = false
                                uploadPicker.launch(arrayOf("audio/*", "*/*"))
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("选择文件夹（全选上传）") },
                            leadingIcon = { Icon(Icons.Outlined.Folder, contentDescription = null) },
                            onClick = {
                                uploadMenuOpen = false
                                folderPicker.launch(null)
                            },
                        )
                    }
                }
            }
            Box {
                IconButton(onClick = { headerMenuOpen = true }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多操作")
                }
                DropdownMenu(expanded = headerMenuOpen, onDismissRequest = { headerMenuOpen = false }) {
                    if (canUpload) {
                        DropdownMenuItem(
                            text = { Text(if (lyricUploading) "歌词上传中…" else "上传歌词") },
                            leadingIcon = { Icon(Icons.Filled.MusicNote, contentDescription = null) },
                            enabled = !lyricUploading && !uploading && !syncingAll && downloadingId == null && !autoRunning,
                            onClick = {
                                headerMenuOpen = false
                                lyricPicker.launch(arrayOf("*/*"))
                            },
                        )
                        DropdownMenuItem(
                            text = { Text(if (autoRunning) "自动处理中…" else "自动匹配全部歌词") },
                            leadingIcon = { Icon(Icons.Filled.MusicNote, contentDescription = null) },
                            enabled = !lyricUploading && !uploading && !syncingAll && downloadingId == null && !autoRunning && libraryTracks.isNotEmpty(),
                            onClick = {
                                headerMenuOpen = false
                                runAutoTask(metadata = false, target = null)
                            },
                        )
                        DropdownMenuItem(
                            text = { Text(if (autoRunning) "自动处理中…" else "自动编辑全部元数据") },
                            leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                            enabled = !lyricUploading && !uploading && !syncingAll && downloadingId == null && !autoRunning && libraryTracks.isNotEmpty(),
                            onClick = {
                                headerMenuOpen = false
                                runAutoTask(metadata = true, target = null)
                            },
                        )
                    }
                    DropdownMenuItem(
                        text = { Text(if (syncingAll) "同步中…" else "同步全部") },
                        leadingIcon = { Icon(Icons.Filled.Sync, contentDescription = null) },
                        enabled = !busy && libraryTracks.isNotEmpty(),
                        onClick = {
                            headerMenuOpen = false
                            syncAll()
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("刷新") },
                        leadingIcon = { Icon(Icons.Filled.Refresh, contentDescription = null) },
                        enabled = !loading,
                        onClick = {
                            headerMenuOpen = false
                            refreshKey++
                        },
                    )
                }
            }
        }
        OutlinedTextField(
            value = keyword,
            onValueChange = { keyword = it },
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            singleLine = true,
            shape = RoundedCornerShape(14.dp),
            placeholder = { Text("搜索歌名、歌手或专辑") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            trailingIcon = {
                if (keyword.isNotBlank()) {
                    IconButton(onClick = { keyword = "" }) {
                        Icon(Icons.Filled.Close, contentDescription = "清空搜索")
                    }
                }
            },
        )

        val notice = playerError ?: MusicPlayback.notice
        val bannerError = error ?: notice ?: uploadStatus?.takeIf { uploadStatusIsError }
        val message = when {
            bannerError != null -> bannerError
            uploading -> uploadName?.let { name ->
                val pct = uploadPercent
                if (pct != null) "正在上传《$name》 ${pct.roundToInt()}%" else "正在准备上传《$name》…"
            } ?: "正在上传音乐…"
            lyricUploading -> "正在上传歌词…"
            autoRunning -> lyricStatus ?: "正在自动处理音乐…"
            else -> syncStatus ?: lyricStatus ?: uploadStatus
        }
        if (message != null) {
            val canDismissNotice = error == null && notice != null
            StatusBanner(
                message = message,
                isError = bannerError != null,
                actionLabel = if (canDismissNotice) "知道了" else null,
                onAction = if (canDismissNotice) ({ MusicPlayback.clearNotice() }) else null,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }
        if (uploading) {
            val pct = uploadPercent
            if (pct != null) {
                LinearProgressIndicator(
                    progress = { pct / 100f },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                )
            } else {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                )
            }
        }

        if (libraryTracks.isNotEmpty()) {
            val missingCount = (libraryTracks.size - cachedCount).coerceAtLeast(0)
            Surface(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surface,
                tonalElevation = 1.dp,
            ) {
                Row(
                    modifier = Modifier.padding(start = 12.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(10.dp)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.LibraryMusic,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onPrimaryContainer,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "本地可播放 $cachedCount / ${libraryTracks.size} 首",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = if (missingCount > 0) {
                                "已占用 ${formatMusicSize(cachedBytes)} · 待同步 $missingCount 首"
                            } else {
                                "已占用 ${formatMusicSize(cachedBytes)} · 全部可离线播放"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (missingCount > 0) {
                        TextButton(
                            onClick = { syncAll() },
                            enabled = !busy,
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Filled.Sync,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(if (syncingAll) "同步中" else "同步")
                        }
                    }
                }
            }
            if (tracks.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    MusicFilter.entries.forEach { item ->
                        val count = when (item) {
                            MusicFilter.ALL -> tracks.size
                            MusicFilter.OFFLINE -> tracks.count { cacheInfo[it.id] != null }
                            MusicFilter.ONLINE -> tracks.count { cacheInfo[it.id] == null }
                            MusicFilter.LIKED -> tracks.count { it.id in MusicPlayback.likedIds }
                        }
                        FilterChip(
                            selected = filter == item,
                            onClick = { filter = item },
                            label = { Text("${item.label} $count") },
                        )
                    }
                }
            }
        }

        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            when {
                tracks.isEmpty() && loading -> LoadingState("正在加载音乐…")
                tracks.isEmpty() && !loading -> {
                    if (keyword.isNotBlank()) {
                        EmptyState(
                            icon = Icons.Outlined.SearchOff,
                            title = "没有找到匹配的音乐",
                            description = "换个关键词试试，或清空搜索条件",
                            actionLabel = "清空搜索",
                            onAction = { keyword = "" },
                        )
                    } else {
                        EmptyState(
                            icon = Icons.Outlined.LibraryMusic,
                            title = "音乐库为空",
                            description = if (canUpload) {
                                "点击右上角「上传」选择多个音频或整个文件夹，同步下载到本地后离线播放"
                            } else {
                                "请在 Web 管理页上传音乐，再回到这里同步下载后离线播放"
                            },
                            actionLabel = if (canUpload) (if (uploading) "上传中…" else "上传音乐") else null,
                            onAction = if (canUpload) {
                                {
                                    if (!uploading && !syncingAll && downloadingId == null) {
                                        uploadMenuOpen = true
                                    }
                                }
                            } else {
                                null
                            },
                        )
                    }
                }
                visibleTracks.isEmpty() -> {
                    val title = when (filter) {
                        MusicFilter.OFFLINE -> "还没有下载到本地的歌曲"
                        MusicFilter.ONLINE -> "没有待同步的歌曲"
                        MusicFilter.LIKED -> "还没有喜欢的歌曲"
                        MusicFilter.ALL -> "没有可显示的音乐"
                    }
                    val description = when (filter) {
                        MusicFilter.OFFLINE -> "点击歌曲右侧的下载按钮，同步后即可离线播放"
                        MusicFilter.ONLINE -> "当前曲库中的歌曲都已同步到本地"
                        MusicFilter.LIKED -> "在歌曲菜单或播放页点击爱心即可收藏到这里"
                        MusicFilter.ALL -> null
                    }
                    EmptyState(
                        icon = when (filter) {
                            MusicFilter.LIKED -> Icons.Filled.FavoriteBorder
                            MusicFilter.OFFLINE, MusicFilter.ONLINE -> Icons.Filled.Download
                            MusicFilter.ALL -> Icons.Outlined.LibraryMusic
                        },
                        title = title,
                        description = description,
                        actionLabel = "查看全部",
                        onAction = { filter = MusicFilter.ALL },
                    )
                }
                else -> LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 16.dp),
                ) {
                    items(visibleTracks, key = { it.id }) { music ->
                        val cached = cacheInfo[music.id]
                        val stale = cached != null && MusicCache.isStale(cached.version, music.version)
                        val downloading = downloadingId == music.id
                        val isCurrent = currentTrackId == music.id
                        val liked = music.id in MusicPlayback.likedIds
                        var menuOpen by remember(music.id) { mutableStateOf(false) }
                        Card(
                            modifier = Modifier
                                .fillMaxWidth()
                                .then(
                                    if (isCurrent) {
                                        Modifier.border(1.dp, MaterialTheme.colorScheme.primary, RoundedCornerShape(12.dp))
                                    } else {
                                        Modifier
                                    }
                                )
                                .clickable(enabled = !downloading) {
                                    if (cached != null) {
                                        if (isCurrent) onOpenPlayer() else playTrack(music)
                                    } else if (!busy) {
                                        scope.launch { downloadTrack(music) }
                                    }
                                },
                            colors = CardDefaults.cardColors(
                                containerColor = if (isCurrent) {
                                    MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f)
                                } else {
                                    MaterialTheme.colorScheme.surface
                                },
                            ),
                            elevation = CardDefaults.cardElevation(defaultElevation = if (isCurrent) 2.dp else 1.dp),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box {
                                    MusicArtwork(
                                        track = music,
                                        modifier = Modifier.size(48.dp),
                                        cornerRadius = 12.dp,
                                        iconSize = 22.dp,
                                    )
                                    if (isCurrent) {
                                        Box(
                                            modifier = Modifier
                                                .align(Alignment.BottomEnd)
                                                .size(18.dp)
                                                .background(MaterialTheme.colorScheme.primary, CircleShape),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Icon(
                                                imageVector = Icons.Filled.GraphicEq,
                                                contentDescription = "当前歌曲",
                                                tint = MaterialTheme.colorScheme.onPrimary,
                                                modifier = Modifier.size(12.dp),
                                            )
                                        }
                                    }
                                }
                                Spacer(Modifier.width(12.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = music.title,
                                        style = MaterialTheme.typography.titleMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = if (isCurrent) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = trackSubtitle(music),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Spacer(Modifier.height(3.dp))
                                    val statusText = when {
                                        cached == null -> "未同步"
                                        stale -> "有新版本"
                                        else -> "已下载 ${formatMusicSize(cached.size)}"
                                    }
                                    val metaText = buildString {
                                        if (!music.format.isNullOrBlank()) {
                                            append(music.format.uppercase(Locale.ROOT)).append(" · ")
                                        }
                                        append(formatDurationSeconds(music.duration))
                                        if (music.hasLrc) append(" · LRC")
                                    }
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        if (liked) {
                                            Icon(
                                                imageVector = Icons.Filled.Favorite,
                                                contentDescription = "已喜欢",
                                                tint = MaterialTheme.colorScheme.error,
                                                modifier = Modifier.size(12.dp),
                                            )
                                            Spacer(Modifier.width(4.dp))
                                        }
                                        Text(
                                            text = "$statusText · $metaText",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = when {
                                                stale -> MaterialTheme.colorScheme.tertiary
                                                cached != null -> MaterialTheme.colorScheme.primary
                                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                                            },
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (downloading) {
                                        Spacer(Modifier.height(6.dp))
                                        val pct = downloadPercent
                                        if (pct != null) {
                                            LinearProgressIndicator(
                                                progress = { pct / 100f },
                                                modifier = Modifier.fillMaxWidth(),
                                            )
                                        } else {
                                            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                                        }
                                        Spacer(Modifier.height(2.dp))
                                        Text(
                                            pct?.let { "同步中 ${it.roundToInt()}%" } ?: "同步中…",
                                            style = MaterialTheme.typography.labelSmall,
                                        )
                                    }
                                }
                                Spacer(Modifier.width(4.dp))
                                if (downloading) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(26.dp),
                                        strokeWidth = 3.dp,
                                    )
                                } else {
                                    IconButton(
                                        onClick = {
                                            when {
                                                cached == null -> scope.launch { downloadTrack(music) }
                                                stale -> scope.launch { downloadTrack(music) }
                                                isCurrent -> MusicPlayback.togglePlayPause()
                                                else -> playTrack(music)
                                            }
                                        },
                                        enabled = if (cached == null || stale) !busy else true,
                                    ) {
                                        Icon(
                                            imageVector = when {
                                                cached == null -> Icons.Filled.Download
                                                stale -> Icons.Filled.Refresh
                                                isCurrent && isPlaying -> Icons.Filled.Pause
                                                else -> Icons.Filled.PlayArrow
                                            },
                                            contentDescription = when {
                                                cached == null -> "同步下载到本地"
                                                stale -> "更新本地音乐"
                                                isCurrent && isPlaying -> "暂停"
                                                else -> "播放"
                                            },
                                        )
                                    }
                                    Box {
                                        IconButton(onClick = { menuOpen = true }) {
                                            Icon(Icons.Filled.MoreVert, contentDescription = "歌曲操作")
                                        }
                                        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                            DropdownMenuItem(
                                                text = { Text(if (liked) "取消喜欢" else "喜欢") },
                                                leadingIcon = {
                                                    Icon(
                                                        imageVector = if (liked) Icons.Filled.Favorite else Icons.Filled.FavoriteBorder,
                                                        contentDescription = null,
                                                    )
                                                },
                                                onClick = {
                                                    menuOpen = false
                                                    MusicPlayback.toggleLiked(music.id)
                                                },
                                            )
                                            if (canUpload) {
                                                DropdownMenuItem(
                                                    text = { Text("自动搜索歌词") },
                                                    leadingIcon = { Icon(Icons.Filled.MusicNote, contentDescription = null) },
                                                    enabled = !busy,
                                                    onClick = {
                                                        menuOpen = false
                                                        runAutoTask(metadata = false, target = music)
                                                    },
                                                )
                                                DropdownMenuItem(
                                                    text = { Text("自动编辑元数据") },
                                                    leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                                                    enabled = !busy,
                                                    onClick = {
                                                        menuOpen = false
                                                        runAutoTask(metadata = true, target = music)
                                                    },
                                                )
                                            }
                                            if (cached != null) {
                                                if (stale) {
                                                    DropdownMenuItem(
                                                        text = { Text("更新本地缓存") },
                                                        leadingIcon = { Icon(Icons.Filled.Refresh, contentDescription = null) },
                                                        enabled = !busy,
                                                        onClick = {
                                                            menuOpen = false
                                                            scope.launch { downloadTrack(music) }
                                                        },
                                                    )
                                                }
                                                DropdownMenuItem(
                                                    text = { Text("删除本地缓存", color = MaterialTheme.colorScheme.error) },
                                                    leadingIcon = {
                                                        Icon(
                                                            Icons.Filled.DeleteOutline,
                                                            contentDescription = null,
                                                            tint = MaterialTheme.colorScheme.error,
                                                        )
                                                    },
                                                    onClick = {
                                                        menuOpen = false
                                                        pendingRemoval = music
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    val removing = pendingRemoval
    if (removing != null) {
        AlertDialog(
            onDismissRequest = { pendingRemoval = null },
            title = { Text("删除本地缓存") },
            text = { Text("确定删除《${removing.title}》的本地缓存吗？删除后需要重新同步下载才能播放。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingRemoval = null
                    removeCache(removing)
                }) { Text("删除", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = {
                TextButton(onClick = { pendingRemoval = null }) { Text("取消") }
            },
        )
    }
}

/** 常驻在各主页面底部的迷你播放条：展示播放进度与当前歌词，点击进入完整播放页。 */
@Composable
internal fun MusicMiniPlayerBar(
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val track = MusicPlayback.currentTrack ?: return
    val isPlaying = MusicPlayback.isPlaying
    val duration = MusicPlayback.durationMs
    val position = MusicPlayback.positionMs
    val lyricLines = MusicPlayback.lyricLines
    val lyricIndex = if (lyricLines.isEmpty()) -1 else LrcParser.currentIndex(lyricLines, position)
    val subtitle = lyricLines.getOrNull(lyricIndex)?.text ?: trackSubtitle(track)
    Surface(
        modifier = modifier.fillMaxWidth().clickable(onClick = onOpen),
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 3.dp,
        shadowElevation = 4.dp,
    ) {
        Column {
            if (duration > 0L) {
                LinearProgressIndicator(
                    progress = { (position.toFloat() / duration).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().height(2.dp),
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                MusicArtwork(
                    track = track,
                    modifier = Modifier.size(40.dp),
                    cornerRadius = 10.dp,
                    iconSize = 20.dp,
                )
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        track.title,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        subtitle,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (lyricLines.isNotEmpty() && lyricIndex >= 0) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                IconButton(onClick = { MusicPlayback.togglePlayPause() }) {
                    Icon(
                        if (isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                        contentDescription = if (isPlaying) "暂停" else "播放",
                    )
                }
                IconButton(onClick = { MusicPlayback.playSibling(1) }) {
                    Icon(Icons.Filled.SkipNext, contentDescription = "下一首")
                }
            }
        }
    }
}
