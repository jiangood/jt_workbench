package com.jt.workbench.ui

import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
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
import com.jt.workbench.data.CachedMusic
import com.jt.workbench.data.JtApi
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

@Composable
fun MusicScreen(
    api: JtApi,
    onUnauthorized: () -> Unit,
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
    var pendingRemoval by remember { mutableStateOf<MusicItem?>(null) }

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

    suspend fun downloadTrack(music: MusicItem): Boolean {
        if (downloadingId != null) return false
        downloadingId = music.id
        downloadPercent = null
        error = null
        val ext = MusicCache.extensionOf(music.format, music.filename) ?: "audio"
        val temp = withContext(Dispatchers.IO) { cache.newTempFile(music.id) }
        return try {
            val result = api.downloadMusicToFile(music.id, temp) { received, total ->
                val pct = if (total != null && total > 0L) {
                    (received * 100f / total).coerceIn(0f, 100f)
                } else {
                    null
                }
                mainHandler.post {
                    if (downloadingId == music.id) downloadPercent = pct
                }
            }
            val entry = withContext(Dispatchers.IO) { cache.commit(music.id, temp, result.version, ext) }
            cacheInfo = cacheInfo + (music.id to entry)
            true
        } catch (e: UnauthorizedException) {
            runCatching { temp.delete() }
            onUnauthorized()
            false
        } catch (e: Throwable) {
            runCatching { temp.delete() }
            error = e.message ?: "同步下载失败"
            false
        } finally {
            downloadingId = null
            downloadPercent = null
        }
    }

    fun syncAll() {
        if (syncingAll || downloadingId != null) return
        val targets = tracks.filter { track ->
            val cached = cacheInfo[track.id]
            cached == null || MusicCache.isStale(cached.version, track.version)
        }
        if (targets.isEmpty()) {
            syncStatus = "全部歌曲已同步到本地"
            return
        }
        syncingAll = true
        syncStatus = "准备同步 ${targets.size} 首歌曲…"
        scope.launch {
            var okCount = 0
            var failedCount = 0
            try {
                for ((index, track) in targets.withIndex()) {
                    syncStatus = "正在同步 ${index + 1}/${targets.size}：${track.title}"
                    if (downloadTrack(track)) okCount++ else failedCount++
                }
            } finally {
                syncingAll = false
                syncStatus = if (failedCount > 0) {
                    "同步完成：成功 $okCount 首，失败 $failedCount 首"
                } else {
                    "同步完成：已下载 $okCount 首"
                }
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

    val currentTrack = tracks.firstOrNull { it.id == currentTrackId }

    Column(modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedTextField(
                value = keyword,
                onValueChange = { keyword = it },
                modifier = Modifier.weight(1f),
                singleLine = true,
                placeholder = { Text("搜索歌名、歌手或专辑") },
            )
            IconButton(onClick = { refreshKey++ }) {
                Icon(Icons.Filled.Refresh, contentDescription = "刷新")
            }
            Button(
                onClick = { syncAll() },
                enabled = !syncingAll && downloadingId == null && tracks.isNotEmpty(),
            ) {
                Icon(Icons.Filled.Sync, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text(if (syncingAll) "同步中…" else "同步全部")
            }
        }

        val message = error ?: playerError ?: syncStatus
        if (message != null) {
            Text(
                message,
                color = if (error != null || playerError != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(top = 4.dp),
            )
        }

        val active = currentTrack
        if (active != null) {
            Card(modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Text(
                        active.title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val subtitle = listOfNotNull(active.artist, active.album).filter { it.isNotBlank() }.joinToString(" · ")
                    if (subtitle.isNotBlank()) {
                        Text(
                            subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    val maxDuration = durationMs.coerceAtLeast(1L).toFloat()
                    Slider(
                        value = (if (dragging) dragValue else positionMs.toFloat()).coerceIn(0f, maxDuration),
                        onValueChange = {
                            dragging = true
                            dragValue = it
                        },
                        onValueChangeFinished = {
                            dragging = false
                            if (durationMs > 0L) {
                                positionMs = dragValue.toLong()
                                player.seekTo(positionMs)
                            }
                        },
                        valueRange = 0f..maxDuration,
                        enabled = durationMs > 0L,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(formatClock(positionMs), style = MaterialTheme.typography.labelSmall)
                        Text(formatClock(durationMs), style = MaterialTheme.typography.labelSmall)
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        IconButton(onClick = { playSibling(-1) }) {
                            Icon(Icons.Filled.SkipPrevious, contentDescription = "上一首")
                        }
                        IconButton(onClick = { togglePlayPause() }) {
                            Icon(
                                if (isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                contentDescription = if (isPlaying) "暂停" else "播放",
                                modifier = Modifier.size(32.dp),
                            )
                        }
                        IconButton(onClick = { playSibling(1) }) {
                            Icon(Icons.Filled.SkipNext, contentDescription = "下一首")
                        }
                    }
                }
            }
        }

        if (tracks.isEmpty() && loading) {
            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { Text("加载中…") }
        }
        if (tracks.isEmpty() && !loading && error == null) {
            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("音乐库为空，请在 Web 管理页上传音乐", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(top = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            contentPadding = PaddingValues(bottom = 16.dp),
        ) {
            items(tracks.size, key = { tracks[it].id }) { index ->
                val music = tracks[index]
                val cached = cacheInfo[music.id]
                val stale = cached != null && MusicCache.isStale(cached.version, music.version)
                val downloading = downloadingId == music.id
                val busy = syncingAll || (downloadingId != null && !downloading)
                val isCurrent = currentTrackId == music.id
                Card(modifier = Modifier.fillMaxWidth().clickable { playTrack(music) }) {
                    Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            modifier = Modifier
                                .size(width = 44.dp, height = 44.dp)
                                .background(MaterialTheme.colorScheme.primaryContainer),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                if (isCurrent && isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onPrimaryContainer,
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                music.title,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val subtitle = listOfNotNull(music.artist, music.album).filter { it.isNotBlank() }.joinToString(" · ")
                            Text(
                                if (subtitle.isBlank()) "未知歌手" else subtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Spacer(Modifier.height(4.dp))
                            Text(
                                buildString {
                                    append(formatDurationSeconds(music.duration))
                                    if (!music.format.isNullOrBlank()) append(" · ${music.format.uppercase()}") else music.filename?.let { append(" · $it") }
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                when {
                                    cached == null -> "未同步下载（需先同步后才能播放）"
                                    stale -> "已下载 ${formatMusicSize(cached.size)} · 有新版本"
                                    else -> "已下载到本地 ${formatMusicSize(cached.size)}"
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
                                Text(
                                    pct?.let { "同步中 ${it.roundToInt()}%" } ?: "同步中…",
                                    style = MaterialTheme.typography.labelSmall,
                                )
                            }
                        }
                        Spacer(Modifier.width(4.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            IconButton(
                                onClick = {
                                    if (isCurrent) togglePlayPause() else playTrack(music)
                                },
                                enabled = cached != null && !downloading,
                            ) {
                                Icon(
                                    if (isCurrent && isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                    contentDescription = if (isCurrent && isPlaying) "暂停" else "播放本地音乐",
                                )
                            }
                            when {
                                downloading -> CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 3.dp)
                                cached == null || stale -> IconButton(
                                    onClick = { scope.launch { downloadTrack(music) } },
                                    enabled = !busy,
                                ) {
                                    Icon(
                                        if (stale) Icons.Filled.Refresh else Icons.Filled.Download,
                                        contentDescription = if (stale) "更新本地音乐" else "同步下载到本地",
                                    )
                                }
                                else -> IconButton(
                                    onClick = { pendingRemoval = music },
                                    enabled = !busy,
                                ) {
                                    Icon(Icons.Filled.DeleteOutline, contentDescription = "删除本地缓存")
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
                }) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { pendingRemoval = null }) { Text("取消") }
            },
        )
    }
}
