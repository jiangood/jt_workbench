package com.jt.workbench.ui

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
import androidx.compose.material.icons.outlined.LibraryMusic
import androidx.compose.material.icons.outlined.SearchOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import com.jt.workbench.data.CachedMusic
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.LrcParser
import com.jt.workbench.data.MusicItem
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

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
    OFFLINE("本地缓存"),
    ONLINE("未缓存"),
    LIKED("喜欢"),
}

@Composable
fun MusicScreen(
    api: JtApi,
    onUnauthorized: () -> Unit,
    canEdit: Boolean = false,
    onOpenPlayer: () -> Unit = {},
) {
    val context = LocalContext.current
    val cache = remember { MusicPlayback.cache }
    val scope = rememberCoroutineScope()

    var tracks by remember { mutableStateOf<List<MusicItem>>(emptyList()) }
    var libraryTracks by remember { mutableStateOf<List<MusicItem>>(emptyList()) }
    var cacheInfo by remember { mutableStateOf<Map<String, CachedMusic?>>(emptyMap()) }
    var keyword by remember { mutableStateOf("") }
    var filter by remember { mutableStateOf(MusicFilter.ALL) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    var headerMenuOpen by remember { mutableStateOf(false) }
    var pendingRemoval by remember { mutableStateOf<MusicItem?>(null) }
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
        error = null
        MusicPlayback.clearNotice()
        if (MusicPlayback.play(music, libraryTracks)) {
            onOpenPlayer()
        } else {
            error = MusicPlayback.notice ?: "播放失败"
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

    fun runAutoTask(metadata: Boolean, target: MusicItem?) {
        if (autoRunning) return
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
    val busy = autoRunning

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "音乐") {
            Box {
                IconButton(onClick = { headerMenuOpen = true }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多操作")
                }
                DropdownMenu(expanded = headerMenuOpen, onDismissRequest = { headerMenuOpen = false }) {
                    if (canEdit) {
                        DropdownMenuItem(
                            text = { Text(if (autoRunning) "自动处理中…" else "自动匹配全部歌词") },
                            leadingIcon = { Icon(Icons.Filled.MusicNote, contentDescription = null) },
                            enabled = !autoRunning && libraryTracks.isNotEmpty(),
                            onClick = {
                                headerMenuOpen = false
                                runAutoTask(metadata = false, target = null)
                            },
                        )
                        DropdownMenuItem(
                            text = { Text(if (autoRunning) "自动处理中…" else "自动编辑全部元数据") },
                            leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                            enabled = !autoRunning && libraryTracks.isNotEmpty(),
                            onClick = {
                                headerMenuOpen = false
                                runAutoTask(metadata = true, target = null)
                            },
                        )
                    }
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
        val bannerError = error ?: notice
        val message = when {
            bannerError != null -> bannerError
            autoRunning -> lyricStatus ?: "正在自动处理音乐…"
            else -> lyricStatus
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
                            text = "本地已缓存 $cachedCount / ${libraryTracks.size} 首",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = if (missingCount > 0) {
                                "已占用 ${formatMusicSize(cachedBytes)} · 其余 $missingCount 首可在线播放"
                            } else {
                                "已占用 ${formatMusicSize(cachedBytes)} · 全部可离线播放"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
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
                            description = "请在「网盘」中上传音频文件到「音乐」目录，或直接在网盘 App 增删文件",
                        )
                    }
                }
                visibleTracks.isEmpty() -> {
                    val title = when (filter) {
                        MusicFilter.OFFLINE -> "还没有本地缓存的歌曲"
                        MusicFilter.ONLINE -> "没有未缓存的歌曲"
                        MusicFilter.LIKED -> "还没有喜欢的歌曲"
                        MusicFilter.ALL -> "没有可显示的音乐"
                    }
                    val description = when (filter) {
                        MusicFilter.OFFLINE -> "本地缓存中的歌曲会显示在这里"
                        MusicFilter.ONLINE -> "当前曲库中的歌曲都已缓存到本地"
                        MusicFilter.LIKED -> "在歌曲菜单或播放页点击爱心即可收藏到这里"
                        MusicFilter.ALL -> null
                    }
                    EmptyState(
                        icon = when (filter) {
                            MusicFilter.LIKED -> Icons.Filled.FavoriteBorder
                            MusicFilter.OFFLINE, MusicFilter.ONLINE -> Icons.Outlined.LibraryMusic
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
                                .clickable {
                                    if (isCurrent) onOpenPlayer() else playTrack(music)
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
                                    val statusText = if (cached == null) {
                                        "在线可播"
                                    } else {
                                        "本地缓存 ${formatMusicSize(cached.size)}"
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
                                            color = if (cached != null) {
                                                MaterialTheme.colorScheme.primary
                                            } else {
                                                MaterialTheme.colorScheme.onSurfaceVariant
                                            },
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                Spacer(Modifier.width(4.dp))
                                IconButton(
                                    onClick = {
                                        if (isCurrent) MusicPlayback.togglePlayPause() else playTrack(music)
                                    },
                                ) {
                                    Icon(
                                        imageVector = if (isCurrent && isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                        contentDescription = if (isCurrent && isPlaying) "暂停" else "播放",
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
                                            if (canEdit) {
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

    val removing = pendingRemoval
    if (removing != null) {
        AlertDialog(
            onDismissRequest = { pendingRemoval = null },
            title = { Text("删除本地缓存") },
            text = { Text("确定删除《${removing.title}》的本地缓存吗？删除后仍可在线播放。") },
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
