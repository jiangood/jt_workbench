package com.jt.workbench.ui

import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.QueueMusic
import androidx.compose.material.icons.filled.Album
import androidx.compose.material.icons.filled.Bedtime
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Lyrics
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Repeat
import androidx.compose.material.icons.filled.RepeatOne
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material.icons.filled.Speed
import androidx.compose.material.icons.filled.Timer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.jt.workbench.MusicPlayback
import com.jt.workbench.data.LrcLine
import com.jt.workbench.data.LrcParser
import com.jt.workbench.data.MusicItem
import com.jt.workbench.data.RepeatMode
import java.util.Locale
import kotlin.math.abs

private val PLAYBACK_SPEEDS = listOf(0.75f, 1.0f, 1.25f, 1.5f, 2.0f)

private fun formatSpeed(speed: Float): String = when {
    speed == 0.75f -> "0.75"
    speed == 1.0f -> "1.0"
    speed == 1.25f -> "1.25"
    speed == 1.5f -> "1.5"
    speed == 2.0f -> "2.0"
    else -> String.format(Locale.US, "%.2f", speed).trimEnd('0').trimEnd('.')
}

/** 统一的专辑封面占位：基于主题色生成渐变，避免依赖在线封面资源。 */
@Composable
internal fun MusicArtwork(
    track: MusicItem,
    modifier: Modifier = Modifier,
    cornerRadius: Dp = 16.dp,
    iconSize: Dp = 40.dp,
) {
    val scheme = MaterialTheme.colorScheme
    val palette = listOf(
        listOf(scheme.primaryContainer, scheme.secondaryContainer, scheme.tertiaryContainer),
        listOf(scheme.tertiaryContainer, scheme.primaryContainer, scheme.secondaryContainer),
        listOf(scheme.secondaryContainer, scheme.tertiaryContainer, scheme.primaryContainer),
    )
    val colors = palette[(track.id.hashCode() and Int.MAX_VALUE) % palette.size]
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(cornerRadius))
            .background(Brush.linearGradient(colors)),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize(0.68f)
                .background(scheme.onSurface.copy(alpha = 0.05f), CircleShape),
        )
        Box(
            modifier = Modifier
                .fillMaxSize(0.42f)
                .background(scheme.surface.copy(alpha = 0.28f), CircleShape),
        )
        Icon(
            imageVector = Icons.Filled.MusicNote,
            contentDescription = null,
            tint = scheme.onSurface.copy(alpha = 0.82f),
            modifier = Modifier.size(iconSize),
        )
    }
}

@Composable
private fun ModeButton(
    active: Boolean,
    onClick: () -> Unit,
    icon: ImageVector,
    description: String,
) {
    val scheme = MaterialTheme.colorScheme
    val container = if (active) scheme.primaryContainer else Color.Transparent
    val tint = if (active) scheme.onPrimaryContainer else scheme.onSurfaceVariant
    IconButton(
        onClick = onClick,
        modifier = Modifier
            .size(48.dp)
            .background(container, CircleShape),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = description,
            tint = tint,
            modifier = Modifier.size(24.dp),
        )
    }
}

@Composable
private fun PlayerActionButton(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit,
    active: Boolean = false,
) {
    val scheme = MaterialTheme.colorScheme
    TextButton(
        onClick = onClick,
        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
        colors = ButtonDefaults.textButtonColors(
            contentColor = if (active) scheme.primary else scheme.onSurfaceVariant,
        ),
    ) {
        Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(4.dp))
        Text(label, style = MaterialTheme.typography.labelMedium, maxLines = 1)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun NowPlayingScreen(onBack: () -> Unit) {
    val track = MusicPlayback.currentTrack
    LaunchedEffect(track?.id) {
        if (track == null) onBack()
    }
    if (track == null) return
    BackHandler(onBack = onBack)

    val isPlaying = MusicPlayback.isPlaying
    val positionMs = MusicPlayback.positionMs
    val durationMs = MusicPlayback.durationMs
    val lyricLines = MusicPlayback.lyricLines
    val lyricIndex = if (lyricLines.isEmpty()) -1 else LrcParser.currentIndex(lyricLines, positionMs)
    val currentLyricText = lyricLines.getOrNull(lyricIndex)?.text
    val shuffle = MusicPlayback.shuffleEnabled
    val repeat = MusicPlayback.repeatMode
    val liked = track.id in MusicPlayback.likedIds
    val speed = MusicPlayback.playbackSpeed
    val sleepRemaining = MusicPlayback.sleepTimerRemainingMs
    val sleepAfterCurrent = MusicPlayback.sleepTimerAfterCurrent
    val isStreaming = MusicPlayback.isStreaming
    val isBuffering = MusicPlayback.isBuffering

    var dragging by remember(track.id) { mutableStateOf(false) }
    var dragValue by remember(track.id) { mutableStateOf(0f) }
    var showLyrics by rememberSaveable(track.id) { mutableStateOf(false) }
    var showQueue by rememberSaveable { mutableStateOf(false) }
    var showSleepDialog by rememberSaveable { mutableStateOf(false) }
    var showSpeedDialog by rememberSaveable { mutableStateOf(false) }

    val shownPositionMs = if (dragging) dragValue.toLong() else positionMs
    val sliderMax = durationMs.coerceAtLeast(1L).toFloat()
    val sleepLabel = when {
        sleepRemaining != null -> "睡眠 ${formatClock(sleepRemaining)}"
        sleepAfterCurrent -> "本曲后停止"
        else -> "睡眠定时"
    }
    val background = Brush.verticalGradient(
        0f to MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.55f),
        0.42f to MaterialTheme.colorScheme.background,
        1f to MaterialTheme.colorScheme.background,
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(background),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp)
                    .padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = onBack) {
                    Icon(Icons.Filled.KeyboardArrowDown, contentDescription = "收起播放器")
                }
                Text(
                    text = "正在播放",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(48.dp))
            }

            val notice = MusicPlayback.playerError ?: MusicPlayback.notice
            if (notice != null) {
                StatusBanner(
                    message = notice,
                    isError = MusicPlayback.playerError != null,
                    actionLabel = "知道了",
                    onAction = { MusicPlayback.clearNotice() },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 24.dp),
                contentAlignment = Alignment.Center,
            ) {
                if (showLyrics && lyricLines.isNotEmpty()) {
                    LyricsPanel(
                        lines = lyricLines,
                        currentIndex = lyricIndex,
                        onSeek = { MusicPlayback.seekTo(it) },
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    androidx.compose.foundation.layout.BoxWithConstraints(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        val artSize = minOf(maxWidth * 0.86f, maxHeight * 0.92f, 340.dp)
                        MusicArtwork(
                            track = track,
                            modifier = Modifier.size(artSize),
                            cornerRadius = 28.dp,
                            iconSize = artSize * 0.34f,
                        )
                    }
                }
            }

            Column(modifier = Modifier.padding(horizontal = 24.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = track.title,
                            style = MaterialTheme.typography.headlineSmall,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = "${trackSubtitle(track)} · ${when {
                                isBuffering -> "缓冲中…"
                                isStreaming -> "在线播放"
                                else -> "本地播放"
                            }}",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    IconButton(onClick = { MusicPlayback.toggleLiked(track.id) }) {
                        Icon(
                            imageVector = if (liked) Icons.Filled.Favorite else Icons.Filled.FavoriteBorder,
                            contentDescription = if (liked) "取消喜欢" else "喜欢",
                            tint = if (liked) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                if (lyricLines.isNotEmpty()) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = currentLyricText ?: "歌词",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.primary,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { showLyrics = !showLyrics }
                                .padding(vertical = 6.dp),
                        )
                        TextButton(
                            onClick = { showLyrics = !showLyrics },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                        ) {
                            Icon(
                                imageVector = if (showLyrics) Icons.Filled.Album else Icons.Filled.Lyrics,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(if (showLyrics) "封面" else "歌词")
                        }
                    }
                } else {
                    Spacer(Modifier.height(8.dp))
                }
            }

            Column(modifier = Modifier.padding(horizontal = 12.dp)) {
                Slider(
                    value = shownPositionMs.toFloat().coerceIn(0f, sliderMax),
                    onValueChange = {
                        dragging = true
                        dragValue = it
                    },
                    onValueChangeFinished = {
                        val target = dragValue.toLong()
                        dragging = false
                        MusicPlayback.seekTo(target)
                    },
                    valueRange = 0f..sliderMax,
                    enabled = durationMs > 0L,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(formatClock(shownPositionMs), style = MaterialTheme.typography.labelSmall)
                    Text(formatClock(durationMs), style = MaterialTheme.typography.labelSmall)
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ModeButton(
                    active = shuffle,
                    onClick = { MusicPlayback.toggleShuffle() },
                    icon = Icons.Filled.Shuffle,
                    description = if (shuffle) "随机播放已开启" else "随机播放已关闭",
                )
                IconButton(
                    onClick = { MusicPlayback.playSibling(-1) },
                    modifier = Modifier.size(56.dp),
                ) {
                    Icon(
                        imageVector = Icons.Filled.SkipPrevious,
                        contentDescription = "上一首",
                        modifier = Modifier.size(34.dp),
                    )
                }
                FilledIconButton(
                    onClick = { MusicPlayback.togglePlayPause() },
                    modifier = Modifier.size(72.dp),
                    shape = CircleShape,
                ) {
                    Icon(
                        imageVector = if (isPlaying) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                        contentDescription = if (isPlaying) "暂停" else "播放",
                        modifier = Modifier.size(38.dp),
                    )
                }
                IconButton(
                    onClick = { MusicPlayback.playSibling(1) },
                    modifier = Modifier.size(56.dp),
                ) {
                    Icon(
                        imageVector = Icons.Filled.SkipNext,
                        contentDescription = "下一首",
                        modifier = Modifier.size(34.dp),
                    )
                }
                ModeButton(
                    active = repeat != RepeatMode.OFF,
                    onClick = { MusicPlayback.cycleRepeatMode() },
                    icon = if (repeat == RepeatMode.ONE) Icons.Filled.RepeatOne else Icons.Filled.Repeat,
                    description = "循环模式：${repeat.label}",
                )
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PlayerActionButton(
                    icon = Icons.AutoMirrored.Filled.QueueMusic,
                    label = "播放队列",
                    onClick = { showQueue = true },
                )
                PlayerActionButton(
                    icon = Icons.Filled.Speed,
                    label = "倍速 ${formatSpeed(speed)}x",
                    onClick = { showSpeedDialog = true },
                    active = speed != 1f,
                )
                PlayerActionButton(
                    icon = Icons.Filled.Bedtime,
                    label = sleepLabel,
                    onClick = { showSleepDialog = true },
                    active = sleepRemaining != null || sleepAfterCurrent,
                )
            }
            Spacer(Modifier.height(4.dp))
        }
    }

    if (showQueue) {
        PlaybackQueueSheet(onDismiss = { showQueue = false })
    }
    if (showSleepDialog) {
        SleepTimerDialog(onDismiss = { showSleepDialog = false })
    }
    if (showSpeedDialog) {
        PlaybackSpeedDialog(current = speed, onDismiss = { showSpeedDialog = false })
    }
}

@Composable
private fun LyricsPanel(
    lines: List<LrcLine>,
    currentIndex: Int,
    onSeek: (Long) -> Unit,
    modifier: Modifier = Modifier,
) {
    val listState = rememberLazyListState()
    LaunchedEffect(lines, currentIndex) {
        if (currentIndex >= 0 && lines.isNotEmpty()) {
            listState.animateScrollToItem(maxOf(0, currentIndex - 3))
        }
    }
    LazyColumn(
        state = listState,
        modifier = modifier,
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(14.dp),
        contentPadding = PaddingValues(vertical = 24.dp, horizontal = 8.dp),
    ) {
        itemsIndexed(lines) { index, line ->
            val active = index == currentIndex
            val distance = abs(index - currentIndex)
            Text(
                text = line.text,
                color = when {
                    active -> MaterialTheme.colorScheme.primary
                    distance <= 2 -> MaterialTheme.colorScheme.onSurface
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                },
                style = if (active) MaterialTheme.typography.titleMedium else MaterialTheme.typography.bodyLarge,
                fontWeight = if (active) FontWeight.Bold else FontWeight.Normal,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { onSeek(line.timeMs) }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PlaybackQueueSheet(onDismiss: () -> Unit) {
    val queue = MusicPlayback.queue
    val currentId = MusicPlayback.currentTrack?.id
    val isPlaying = MusicPlayback.isPlaying
    val cached = remember(queue) { queue.associate { it.id to MusicPlayback.cache.isCached(it.id) } }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = "播放队列",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = "${queue.size} 首",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                text = "已下载歌曲离线播放，未下载歌曲在线播放",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 2.dp, bottom = 8.dp),
            )
            if (queue.isEmpty()) {
                Text(
                    text = "播放队列为空",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(vertical = 24.dp),
                )
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 480.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    itemsIndexed(queue, key = { _, item -> item.id }) { _, item ->
                        val downloaded = cached[item.id] == true
                        val current = item.id == currentId
                        val scheme = MaterialTheme.colorScheme
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(if (current) scheme.primaryContainer else Color.Transparent)
                                .clickable {
                                    if (current) {
                                        onDismiss()
                                    } else {
                                        MusicPlayback.play(item, queue)
                                        onDismiss()
                                    }
                                }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            MusicArtwork(
                                track = item,
                                modifier = Modifier.size(42.dp),
                                cornerRadius = 10.dp,
                                iconSize = 20.dp,
                            )
                            Spacer(Modifier.width(12.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = item.title,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = if (current) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (current) scheme.onPrimaryContainer else scheme.onSurface,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = trackSubtitle(item),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = if (current) scheme.onPrimaryContainer.copy(alpha = 0.8f) else scheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            when {
                                current -> Icon(
                                    imageVector = Icons.Filled.GraphicEq,
                                    contentDescription = if (isPlaying) "正在播放" else "已暂停",
                                    tint = scheme.onPrimaryContainer,
                                )
                                !downloaded -> Text(
                                    text = "在线",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = scheme.onSurfaceVariant,
                                )
                                else -> Text(
                                    text = formatDurationSeconds(item.duration),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = scheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DialogOptionRow(
    icon: ImageVector,
    label: String,
    selected: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val contentColor = when {
        !enabled -> MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f)
        selected -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurface
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = contentColor,
            modifier = Modifier.size(20.dp),
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = contentColor,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            modifier = Modifier.weight(1f),
        )
        if (selected) {
            Icon(
                imageVector = Icons.Filled.Check,
                contentDescription = "已选择",
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun SleepTimerDialog(onDismiss: () -> Unit) {
    val remaining = MusicPlayback.sleepTimerRemainingMs
    val afterCurrent = MusicPlayback.sleepTimerAfterCurrent
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("睡眠定时") },
        text = {
            Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                when {
                    remaining != null -> Text(
                        text = "将在 ${formatClock(remaining)} 后暂停播放",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    )
                    afterCurrent -> Text(
                        text = "将在当前歌曲播放结束后停止",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    )
                }
                listOf(15, 30, 45, 60).forEach { minutes ->
                    DialogOptionRow(
                        icon = Icons.Filled.Timer,
                        label = "$minutes 分钟后暂停",
                        onClick = {
                            MusicPlayback.setSleepTimer(minutes)
                            onDismiss()
                        },
                    )
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))
                DialogOptionRow(
                    icon = Icons.Filled.MusicNote,
                    label = "播完当前歌曲后停止",
                    selected = afterCurrent,
                    onClick = {
                        MusicPlayback.stopAfterCurrentTrack()
                        onDismiss()
                    },
                )
                DialogOptionRow(
                    icon = Icons.Filled.Close,
                    label = "关闭定时",
                    enabled = remaining != null || afterCurrent,
                    onClick = {
                        MusicPlayback.clearSleepTimer()
                        onDismiss()
                    },
                )
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("完成") }
        },
    )
}

@Composable
private fun PlaybackSpeedDialog(current: Float, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("播放速度") },
        text = {
            Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                PLAYBACK_SPEEDS.forEach { speed ->
                    DialogOptionRow(
                        icon = Icons.Filled.Speed,
                        label = "${formatSpeed(speed)}x",
                        selected = current == speed,
                        onClick = {
                            MusicPlayback.updatePlaybackSpeed(speed)
                            onDismiss()
                        },
                    )
                }
                Text(
                    text = "倍速设置仅影响当前设备，不会改变音频文件本身。",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                )
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("完成") }
        },
    )
}
