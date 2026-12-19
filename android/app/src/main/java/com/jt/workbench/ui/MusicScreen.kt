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
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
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
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.CachedMusic
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.LrcLine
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

private fun formatClock(ms: Long): String {
    val total = (ms.coerceAtLeast(0L) / 1000L)
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s)
    else String.format(Locale.US, "%d:%02d", m, s)
}

private fun formatDurationSeconds(seconds: Int?): String =
    if (seconds == null || seconds <= 0) "--:--" else formatClock(seconds * 1000L)

private fun formatMusicSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    else -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

private fun trackSubtitle(music: MusicItem): String =
    listOfNotNull(music.artist, music.album).filter { it.isNotBlank() }.joinToString(" · ").ifBlank { "未知歌手" }

@Composable
fun MusicScreen(
    api: JtApi,
    onUnauthorized: () -> Unit,
    canUpload: Boolean = false,
) {
    val context = LocalContext.current
    val cache = remember(context) { MusicCache(File(context.filesDir, "music")) }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val scope = rememberCoroutineScope()

    var tracks by remember { mutableStateOf<List<MusicItem>>(emptyList()) }
    var cacheInfo by remember { mutableStateOf<Map<String, CachedMusic?>>(emptyMap()) }
    var keyword by remember { mutableStateOf("") }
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
    var currentLyricLines by remember { mutableStateOf<List<LrcLine>>(emptyList()) }
    var showLyrics by remember { mutableStateOf(false) }
    var lyricUploading by remember { mutableStateOf(false) }
    var autoRunning by remember { mutableStateOf(false) }
    var lyricStatus by remember { mutableStateOf<String?>(null) }
    val lyricListState = rememberLazyListState()
    val requestTransferNotification = rememberTransferNotificationRequester()

    // 开源播放器：Media3 ExoPlayer，只读取已同步下载到本地的文件，不直接播放远端 URL。
    val player = remember { ExoPlayer.Builder(context).build() }
    var currentTrackId by remember { mutableStateOf<String?>(null) }
    var isPlaying by remember { mutableStateOf(false) }
    var positionMs by remember { mutableStateOf(0L) }
    var durationMs by remember { mutableStateOf(0L) }
    var dragging by remember { mutableStateOf(false) }
    var dragValue by remember { mutableStateOf(0f) }
    var playerError by remember { mutableStateOf<String?>(null) }

    DisposableEffect(player) {
        val listener = object : Player.Listener {
            override fun onIsPlayingChanged(playing: Boolean) {
                isPlaying = playing
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_ENDED) {
                    isPlaying = false
                    positionMs = durationMs
                }
            }

            override fun onPlayerError(playbackException: PlaybackException) {
                playerError = playbackException.message ?: "播放失败"
                isPlaying = false
            }
        }
        player.addListener(listener)
        onDispose {
            player.removeListener(listener)
            player.release()
        }
    }

    LaunchedEffect(currentTrackId) {
        while (currentTrackId != null) {
            val d = player.duration
            if (d != C.LENGTH_UNSET.toLong() && d > 0L) durationMs = d
            if (!dragging) positionMs = player.currentPosition.coerceAtLeast(0L)
            delay(500)
        }
    }

    fun load() {
        scope.launch {
            loading = true
            error = null
            try {
                val loaded = api.musicPage(keyword.takeIf { it.isNotBlank() })
                tracks = loaded
                cacheInfo = withContext(Dispatchers.IO) {
                    loaded.associate { it.id to cache.info(it.id) }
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

    fun loadLyricFor(music: MusicItem) {
        currentLyricLines = emptyList()
        if (!music.hasLrc) return
        scope.launch {
            try {
                val parsed = withContext(Dispatchers.IO) {
                    val version = music.lrcVersion
                    val cachedFile = cache.lyricFile(music.id)
                    val cachedVersion = cache.lyricVersion(music.id)
                    if (cachedFile != null && (version.isNullOrBlank() || cachedVersion == version)) {
                        LrcParser.parse(cachedFile.readText())
                    } else {
                        val text = api.downloadMusicLrc(music.id)
                        if (text != null) {
                            cache.commitLyric(music.id, text, version)
                            LrcParser.parse(text)
                        } else {
                            emptyList()
                        }
                    }
                }
                if (currentTrackId == music.id) currentLyricLines = parsed
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (_: Throwable) {
                if (currentTrackId == music.id) currentLyricLines = emptyList()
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
        playerError = null
        currentTrackId = music.id
        loadLyricFor(music)
        positionMs = 0L
        dragging = false
        durationMs = (music.duration ?: 0).toLong() * 1000L
        player.setMediaItem(MediaItem.fromUri(Uri.fromFile(file)))
        player.prepare()
        player.playWhenReady = true
    }

    fun togglePlayPause() {
        if (currentTrackId == null) return
        if (isPlaying) {
            player.pause()
        } else {
            if (player.playbackState == Player.STATE_ENDED) {
                player.seekTo(0L)
                positionMs = 0L
            }
            player.play()
        }
    }

    fun playSibling(offset: Int) {
        val id = currentTrackId ?: return
        val index = tracks.indexOfFirst { it.id == id }
        if (index < 0 || tracks.isEmpty()) return
        var step = 1
        while (step <= tracks.size) {
            val candidate = tracks[(index + offset * step).mod(tracks.size)]
            step++
            if (cache.audioFile(candidate.id) != null) {
                playTrack(candidate)
                return
            }
        }
        error = "没有其他已同步下载的歌曲可播放"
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
        val targets = tracks.filter { track ->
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
        if (currentTrackId == music.id) {
            player.stop()
            currentTrackId = null
            isPlaying = false
            positionMs = 0L
            durationMs = 0L
            currentLyricLines = emptyList()
        }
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
            val existingNames = tracks.mapNotNull { track ->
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
                        tracks.firstOrNull { it.id == currentTrackId }?.let { loadLyricFor(it) }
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

    val currentTrack = tracks.firstOrNull { it.id == currentTrackId }
    val currentLyricIndex = if (currentLyricLines.isEmpty()) -1 else LrcParser.currentIndex(currentLyricLines, positionMs)
    val currentLyricText = currentLyricLines.getOrNull(currentLyricIndex)?.text

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "音乐") {
            if (canUpload) {
                Box {
                    FilledTonalButton(
                        onClick = { uploadMenuOpen = true },
                        enabled = !uploading && !syncingAll && downloadingId == null && !autoRunning && !lyricUploading,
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
                            enabled = !lyricUploading && !uploading && !syncingAll && downloadingId == null && !autoRunning && tracks.isNotEmpty(),
                            onClick = {
                                headerMenuOpen = false
                                runAutoTask(metadata = false, target = null)
                            },
                        )
                        DropdownMenuItem(
                            text = { Text(if (autoRunning) "自动处理中…" else "自动编辑全部元数据") },
                            leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                            enabled = !lyricUploading && !uploading && !syncingAll && downloadingId == null && !autoRunning && tracks.isNotEmpty(),
                            onClick = {
                                headerMenuOpen = false
                                runAutoTask(metadata = true, target = null)
                            },
                        )
                    }
                    DropdownMenuItem(
                        text = { Text(if (syncingAll) "同步中…" else "同步全部") },
                        leadingIcon = { Icon(Icons.Filled.Sync, contentDescription = null) },
                        enabled = !syncingAll && !uploading && downloadingId == null && !autoRunning && !lyricUploading && tracks.isNotEmpty(),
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

        val bannerError = error ?: playerError ?: uploadStatus?.takeIf { uploadStatusIsError }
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
            StatusBanner(
                message = message,
                isError = bannerError != null,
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
                else -> LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 16.dp),
                ) {
                    items(tracks.size, key = { tracks[it].id }) { index ->
                        val music = tracks[index]
                        val cached = cacheInfo[music.id]
                        val stale = cached != null && MusicCache.isStale(cached.version, music.version)
                        val downloading = downloadingId == music.id
                        val busy = syncingAll || uploading || downloadingId != null || autoRunning || lyricUploading
                        val isCurrent = currentTrackId == music.id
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
                                        if (isCurrent) togglePlayPause() else playTrack(music)
                                    } else if (!busy) {
                                        scope.launch { downloadTrack(music) }
                                    }
                                },
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                            elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
                        ) {
                            Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                                Box(
                                    modifier = Modifier
                                        .size(46.dp)
                                        .background(
                                            if (isCurrent) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.primaryContainer,
                                            RoundedCornerShape(12.dp),
                                        ),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        if (isCurrent && isPlaying) Icons.Filled.GraphicEq else Icons.Filled.MusicNote,
                                        contentDescription = null,
                                        tint = if (isCurrent) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onPrimaryContainer,
                                    )
                                }
                                Spacer(Modifier.width(12.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        music.title,
                                        style = MaterialTheme.typography.titleMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = if (isCurrent) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        trackSubtitle(music),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Spacer(Modifier.height(3.dp))
                                    Text(
                                        buildString {
                                            append(formatDurationSeconds(music.duration))
                                            if (!music.format.isNullOrBlank()) {
                                                append(" · ${music.format.uppercase()}")
                                            }
                                            if (music.hasLrc) append(" · LRC")
                                        },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        when {
                                            cached == null -> "未同步到本地"
                                            stale -> "已同步 ${formatMusicSize(cached.size)} · 有新版本"
                                            else -> "已同步到本地 ${formatMusicSize(cached.size)}"
                                        },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = when {
                                            stale -> MaterialTheme.colorScheme.tertiary
                                            cached != null -> MaterialTheme.colorScheme.primary
                                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                                        },
                                    )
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
                                when {
                                    downloading -> CircularProgressIndicator(
                                        modifier = Modifier.size(26.dp),
                                        strokeWidth = 3.dp,
                                    )
                                    cached == null || stale -> IconButton(
                                        onClick = {
                                            scope.launch { downloadTrack(music) }
                                        },
                                        enabled = !busy,
                                    ) {
                                        Icon(
                                            if (stale) Icons.Filled.Refresh else Icons.Filled.Download,
                                            contentDescription = if (stale) "更新本地音乐" else "同步下载到本地",
                                        )
                                    }
                                    else -> Row(verticalAlignment = Alignment.CenterVertically) {
                                        IconButton(
                                            onClick = { if (isCurrent) togglePlayPause() else playTrack(music) },
                                            enabled = !busy,
                                        ) {
                                            Icon(
                                                if (isCurrent && isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                                contentDescription = if (isCurrent && isPlaying) "暂停" else "播放本地音乐",
                                            )
                                        }
                                        Box {
                                            IconButton(onClick = { menuOpen = true }, enabled = !busy) {
                                                Icon(Icons.Filled.MoreVert, contentDescription = "歌曲操作")
                                            }
                                            DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                                if (canUpload) {
                                                    DropdownMenuItem(
                                                        text = { Text("自动搜索歌词") },
                                                        leadingIcon = { Icon(Icons.Filled.MusicNote, contentDescription = null) },
                                                        onClick = {
                                                            menuOpen = false
                                                            runAutoTask(metadata = false, target = music)
                                                        },
                                                    )
                                                    DropdownMenuItem(
                                                        text = { Text("自动编辑元数据") },
                                                        leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                                                        onClick = {
                                                            menuOpen = false
                                                            runAutoTask(metadata = true, target = music)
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

        val active = currentTrack
        if (active != null) {
            PlayerBar(
                music = active,
                isPlaying = isPlaying,
                positionMs = if (dragging) dragValue.toLong() else positionMs,
                durationMs = durationMs,
                onPositionChange = { value ->
                    dragging = true
                    dragValue = value
                },
                onSeekFinished = {
                    val target = dragValue.coerceIn(0f, durationMs.coerceAtLeast(1L).toFloat())
                    dragging = false
                    positionMs = target.toLong()
                    player.seekTo(positionMs)
                },
                onPrev = { playSibling(-1) },
                onToggle = { togglePlayPause() },
                onNext = { playSibling(1) },
                lyricLine = currentLyricText,
                hasLyrics = currentLyricLines.isNotEmpty(),
                onShowLyrics = { showLyrics = true },
            )
        }
    }

    if (showLyrics) {
        LaunchedEffect(currentLyricIndex) {
            if (currentLyricIndex >= 0) lyricListState.animateScrollToItem(currentLyricIndex)
        }
        AlertDialog(
            onDismissRequest = { showLyrics = false },
            title = { Text(currentTrack?.let { "歌词 · ${it.title}" } ?: "歌词") },
            text = {
                if (currentLyricLines.isEmpty()) {
                    Text("暂无歌词")
                } else {
                    LazyColumn(
                        state = lyricListState,
                        modifier = Modifier.heightIn(max = 360.dp),
                    ) {
                        itemsIndexed(currentLyricLines) { index, line ->
                            Text(
                                line.text,
                                color = if (index == currentLyricIndex) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                fontWeight = if (index == currentLyricIndex) FontWeight.SemiBold else FontWeight.Normal,
                                modifier = Modifier.padding(vertical = 4.dp),
                            )
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { showLyrics = false }) { Text("关闭") }
            },
        )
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

@Composable
private fun PlayerBar(
    music: MusicItem,
    isPlaying: Boolean,
    positionMs: Long,
    durationMs: Long,
    onPositionChange: (Float) -> Unit,
    onSeekFinished: () -> Unit,
    onPrev: () -> Unit,
    onToggle: () -> Unit,
    onNext: () -> Unit,
    lyricLine: String? = null,
    hasLyrics: Boolean = false,
    onShowLyrics: () -> Unit = {},
) {
    val maxValue = durationMs.coerceAtLeast(1L).toFloat()
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
        shape = RoundedCornerShape(20.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 4.dp),
    ) {
        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        music.title,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        trackSubtitle(music),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (hasLyrics) {
                    TextButton(onClick = onShowLyrics) { Text("歌词") }
                }
            }
            if (!lyricLine.isNullOrBlank()) {
                Text(
                    lyricLine,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
            Slider(
                value = positionMs.toFloat().coerceIn(0f, maxValue),
                onValueChange = onPositionChange,
                onValueChangeFinished = onSeekFinished,
                valueRange = 0f..maxValue,
                enabled = durationMs > 0L,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(formatClock(positionMs), style = MaterialTheme.typography.labelSmall)
                Text(formatClock(durationMs), style = MaterialTheme.typography.labelSmall)
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onPrev) {
                    Icon(Icons.Filled.SkipPrevious, contentDescription = "上一首")
                }
                Spacer(Modifier.width(12.dp))
                FilledIconButton(
                    onClick = onToggle,
                    modifier = Modifier.size(48.dp),
                ) {
                    Icon(
                        if (isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                        contentDescription = if (isPlaying) "暂停" else "播放",
                        modifier = Modifier.size(26.dp),
                    )
                }
                Spacer(Modifier.width(12.dp))
                IconButton(onClick = onNext) {
                    Icon(Icons.Filled.SkipNext, contentDescription = "下一首")
                }
            }
        }
    }
}
