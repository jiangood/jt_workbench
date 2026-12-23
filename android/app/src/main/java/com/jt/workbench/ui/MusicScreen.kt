package com.jt.workbench.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Edit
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
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.jt.workbench.MusicPlayback
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.data.BaiduMusicRepository
import com.jt.workbench.data.CachedMusic
import com.jt.workbench.data.LrcParser
import com.jt.workbench.data.MusicFixNamePreview
import com.jt.workbench.data.MusicItem
import com.jt.workbench.data.UnauthorizedException
import com.jt.workbench.data.filterMusic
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

internal fun trackSubtitle(music: MusicItem): String =
    listOfNotNull(music.artist, music.album).filter { it.isNotBlank() }.joinToString(" · ").ifBlank { "未知歌手" }

@Composable
fun MusicScreen(
    repository: BaiduMusicRepository,
    onUnauthorized: () -> Unit,
    canEdit: Boolean = false,
    onOpenPlayer: () -> Unit = {},
    onBack: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val cache = remember { MusicPlayback.cache }
    val scope = rememberCoroutineScope()

    var tracks by remember { mutableStateOf<List<MusicItem>>(emptyList()) }
    var libraryTracks by remember { mutableStateOf<List<MusicItem>>(emptyList()) }
    var cacheInfo by remember { mutableStateOf<Map<String, CachedMusic?>>(emptyMap()) }
    var keyword by remember { mutableStateOf("") }
    var searchExpanded by rememberSaveable { mutableStateOf(false) }
    var autoStartHandled by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    var headerMenuOpen by remember { mutableStateOf(false) }
    var pendingRemoval by remember { mutableStateOf<MusicItem?>(null) }
    var autoRunning by remember { mutableStateOf(false) }
    var lyricStatus by remember { mutableStateOf<String?>(null) }
    var fixNamePreview by remember { mutableStateOf<Pair<MusicItem, MusicFixNamePreview>?>(null) }
    val requestTransferNotification = rememberTransferNotificationRequester()
    val searchFocus = remember { FocusRequester() }

    val currentTrackId = MusicPlayback.currentTrack?.id
    val isPlaying = MusicPlayback.isPlaying
    val playerError = MusicPlayback.playerError

    fun load() {
        scope.launch {
            loading = true
            error = null
            try {
                val all = repository.list()
                tracks = filterMusic(all, keyword)
                libraryTracks = all
                MusicPlayback.updateQueue(all)
                MusicPlayback.currentTrack?.let { current ->
                    all.firstOrNull { it.id == current.id }?.let { MusicPlayback.refreshTrack(it) }
                }
                cacheInfo = withContext(Dispatchers.IO) {
                    all.associate { it.id to cache.info(it.id) }
                }
                MusicPlayback.autoCacheLibrary(all, MusicPlayback.currentTrack)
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
        MusicPlayback.cancelPendingCache(music.id)
        scope.launch {
            withContext(Dispatchers.IO) { cache.remove(music.id) }
            cacheInfo = cacheInfo + (music.id to null)
        }
    }

    LaunchedEffect(refreshKey) {
        load()
    }

    LaunchedEffect(keyword, libraryTracks) {
        tracks = filterMusic(libraryTracks, keyword)
    }

    LaunchedEffect(MusicPlayback.cacheRevision) {
        val all = libraryTracks
        if (all.isNotEmpty()) {
            cacheInfo = withContext(Dispatchers.IO) { all.associate { it.id to cache.info(it.id) } }
        }
    }

    LaunchedEffect(libraryTracks) {
        if (autoStartHandled || libraryTracks.isEmpty()) return@LaunchedEffect
        autoStartHandled = true
        val current = MusicPlayback.currentTrack
        if (current == null) {
            error = null
            MusicPlayback.clearNotice()
            if (!MusicPlayback.play(libraryTracks.first(), libraryTracks)) {
                error = MusicPlayback.notice ?: "播放失败"
            }
        } else if (!MusicPlayback.isPlaying) {
            MusicPlayback.clearNotice()
            MusicPlayback.togglePlayPause()
        }
        MusicPlayback.autoCacheLibrary(libraryTracks, MusicPlayback.currentTrack)
    }

    LaunchedEffect(searchExpanded) {
        if (searchExpanded) {
            delay(120)
            searchFocus.requestFocus()
        }
    }

    fun runAutoTask(kind: String, target: MusicItem?) {
        if (autoRunning) return
        val metadata = kind == "metadata"
        val label = if (metadata) "自动编辑音频标签" else "自动搜索歌词"
        val subject = target?.let { "《${it.title}》" } ?: "正在处理音乐曲库…"
        requestTransferNotification()
        autoRunning = true
        error = null
        lyricStatus = "正在$label：$subject"
        scope.launch {
            TransferNotifications.start(context, TransferKind.UPLOAD, "正在$label", subject)
            try {
                val result = if (metadata) {
                    repository.autoMetadata(libraryTracks, target?.id, overwrite = target != null)
                } else {
                    repository.autoLyrics(libraryTracks, target?.id, overwrite = target != null)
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

    fun openFixName(music: MusicItem) {
        if (autoRunning) return
        autoRunning = true
        error = null
        lyricStatus = "正在读取《${music.title}》的音频标签…"
        scope.launch {
            try {
                val preview = repository.previewFixName(music)
                lyricStatus = if (preview.changed) {
                    null
                } else {
                    "《${music.title}》文件名已符合「歌名 - 歌手」规范"
                }
                if (preview.changed) fixNamePreview = music to preview
            } catch (e: UnauthorizedException) {
                lyricStatus = null
                onUnauthorized()
            } catch (e: Throwable) {
                lyricStatus = "读取音频标签失败：${e.message ?: "未知错误"}"
            } finally {
                autoRunning = false
            }
        }
    }

    fun applyFixName(music: MusicItem, preview: MusicFixNamePreview) {
        if (autoRunning) return
        autoRunning = true
        error = null
        lyricStatus = "正在纠正歌曲名并重命名网盘文件…"
        scope.launch {
            try {
                val warning = repository.renameMusicFile(music, preview.filename)
                MusicPlayback.stopIfCurrent(music.id)
                val suffix = if (warning.isNullOrBlank()) "" else "（$warning）"
                lyricStatus = "已纠正并重命名为 ${preview.filename}$suffix"
                refreshKey++
            } catch (e: UnauthorizedException) {
                lyricStatus = null
                onUnauthorized()
            } catch (e: Throwable) {
                lyricStatus = "纠正歌曲名失败：${e.message ?: "未知错误"}"
            } finally {
                autoRunning = false
            }
        }
    }

    val busy = autoRunning

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "音乐", onBack = onBack) {
            IconButton(onClick = {
                if (searchExpanded) {
                    searchExpanded = false
                    if (keyword.isNotBlank()) keyword = ""
                } else {
                    searchExpanded = true
                }
            }) {
                Icon(
                    Icons.Filled.Search,
                    contentDescription = if (searchExpanded) "收起搜索" else "搜索",
                )
            }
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
                                runAutoTask("lyrics", target = null)
                            },
                        )
                        DropdownMenuItem(
                            text = { Text(if (autoRunning) "自动处理中…" else "自动编辑全部元数据") },
                            leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                            enabled = !autoRunning && libraryTracks.isNotEmpty(),
                            onClick = {
                                headerMenuOpen = false
                                runAutoTask("metadata", target = null)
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
        if (searchExpanded) {
            OutlinedTextField(
                value = keyword,
                onValueChange = { keyword = it },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .focusRequester(searchFocus),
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
        }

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
                else -> LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(top = 4.dp, bottom = 16.dp),
                ) {
                    itemsIndexed(tracks, key = { _, music -> music.id }) { index, music ->
                        val cached = cacheInfo[music.id]
                        val isCurrent = currentTrackId == music.id
                        var menuOpen by remember(music.id) { mutableStateOf(false) }
                        Column {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .then(
                                        if (isCurrent) {
                                            Modifier.background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f))
                                        } else {
                                            Modifier
                                        }
                                    )
                                    .clickable {
                                        if (isCurrent) onOpenPlayer() else playTrack(music)
                                    }
                                    .padding(horizontal = 16.dp, vertical = 10.dp),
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
                                        if (canEdit) {
                                            DropdownMenuItem(
                                                text = { Text("自动搜索歌词") },
                                                leadingIcon = { Icon(Icons.Filled.MusicNote, contentDescription = null) },
                                                enabled = !busy,
                                                onClick = {
                                                    menuOpen = false
                                                    runAutoTask("lyrics", target = music)
                                                },
                                            )
                                            DropdownMenuItem(
                                                text = { Text("自动编辑音频标签") },
                                                leadingIcon = { Icon(Icons.Filled.Edit, contentDescription = null) },
                                                enabled = !busy,
                                                onClick = {
                                                    menuOpen = false
                                                    runAutoTask("metadata", target = music)
                                                },
                                            )
                                            DropdownMenuItem(
                                                text = { Text("纠正歌曲名") },
                                                leadingIcon = { Icon(Icons.Outlined.LibraryMusic, contentDescription = null) },
                                                enabled = !busy,
                                                onClick = {
                                                    menuOpen = false
                                                    openFixName(music)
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
                            if (index < tracks.lastIndex) {
                                HorizontalDivider(
                                    color = MaterialTheme.colorScheme.outlineVariant,
                                    modifier = Modifier.padding(horizontal = 16.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    val fixing = fixNamePreview
    if (fixing != null) {
        val (music, preview) = fixing
        AlertDialog(
            onDismissRequest = { if (!busy) fixNamePreview = null },
            title = { Text("纠正歌曲名") },
            text = {
                Column {
                    Text("优先采用音频标签，缺失字段回退文件名解析，纠正为：")
                    Spacer(Modifier.height(8.dp))
                    Text("歌名：${preview.title}", fontWeight = FontWeight.SemiBold)
                    Text("歌手：${preview.artist ?: "未知歌手"}", fontWeight = FontWeight.SemiBold)
                    if (!preview.album.isNullOrBlank()) {
                        Text("专辑：${preview.album}")
                    }
                    Spacer(Modifier.height(10.dp))
                    Text("确认后将百度网盘文件重命名为：")
                    Spacer(Modifier.height(4.dp))
                    Text(preview.filename, fontWeight = FontWeight.SemiBold)
                    if (preview.currentFilename != preview.filename) {
                        Spacer(Modifier.height(6.dp))
                        Text(
                            "原文件名：${preview.currentFilename}（歌词文件会同步重命名）",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !busy,
                    onClick = {
                        fixNamePreview = null
                        applyFixName(music, preview)
                    },
                ) { Text(if (busy) "处理中…" else "确认并重命名") }
            },
            dismissButton = {
                TextButton(
                    enabled = !busy,
                    onClick = { fixNamePreview = null },
                ) { Text("取消") }
            },
        )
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
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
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
