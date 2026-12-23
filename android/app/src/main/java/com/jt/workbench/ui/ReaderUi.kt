package com.jt.workbench.ui

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.SkipPrevious
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.jt.workbench.data.BlockStyle
import com.jt.workbench.data.EpubBlock
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

enum class TtsUiState { IDLE, PLAYING, PAUSED }

data class ReaderTocEntry(
    val label: String,
    val chapterIndex: Int,
    val depth: Int,
)

@Composable
internal fun ReaderTopBar(
    bookTitle: String,
    subtitle: String,
    theme: ReaderTheme,
    ttsState: TtsUiState,
    ttsAvailable: Boolean,
    onBack: () -> Unit,
    onToggleSpeech: () -> Unit,
    onOpenToc: () -> Unit,
    onOpenSettings: () -> Unit,
    onCycleTheme: () -> Unit,
    onStopSpeech: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().background(theme.panel.copy(alpha = 0.97f))) {
        Row(
            modifier = Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回", tint = theme.fg)
            }
            Column(Modifier.weight(1f)) {
                Text(
                    text = bookTitle,
                    color = theme.fg,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (subtitle.isNotBlank()) {
                    Text(
                        text = subtitle,
                        color = theme.sub,
                        style = MaterialTheme.typography.labelSmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            IconButton(onClick = onOpenToc) {
                Icon(Icons.AutoMirrored.Filled.List, contentDescription = "目录", tint = theme.fg)
            }
            Box {
                IconButton(onClick = { menuOpen = true }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多", tint = theme.fg)
                }
                DropdownMenu(
                    expanded = menuOpen,
                    onDismissRequest = { menuOpen = false },
                    containerColor = theme.panel,
                ) {
                    if (ttsAvailable) {
                        DropdownMenuItem(
                            text = {
                                Text(
                                    text = when (ttsState) {
                                        TtsUiState.PLAYING -> "暂停听书"
                                        TtsUiState.PAUSED -> "继续听书"
                                        TtsUiState.IDLE -> "开始听书"
                                    },
                                    color = theme.fg,
                                )
                            },
                            leadingIcon = {
                                Icon(
                                    if (ttsState == TtsUiState.PLAYING) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                                    contentDescription = null,
                                    tint = theme.fg,
                                )
                            },
                            onClick = {
                                menuOpen = false
                                onToggleSpeech()
                            },
                        )
                        if (ttsState != TtsUiState.IDLE) {
                            DropdownMenuItem(
                                text = { Text("停止听书", color = theme.fg) },
                                leadingIcon = { Icon(Icons.Filled.Stop, contentDescription = null, tint = theme.fg) },
                                onClick = {
                                    menuOpen = false
                                    onStopSpeech()
                                },
                            )
                        }
                    }
                    DropdownMenuItem(
                        text = { Text("阅读设置", color = theme.fg) },
                        leadingIcon = { Icon(Icons.Filled.Settings, contentDescription = null, tint = theme.fg) },
                        onClick = {
                            menuOpen = false
                            onOpenSettings()
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("切换背景", color = theme.fg) },
                        leadingIcon = { Icon(Icons.Filled.Palette, contentDescription = null, tint = theme.fg) },
                        onClick = {
                            menuOpen = false
                            onCycleTheme()
                        },
                    )
                }
            }
        }
        HorizontalDivider(color = theme.border)
    }
}

@Composable
internal fun ReaderBottomBar(
    theme: ReaderTheme,
    chapterTitle: String,
    chapterIndex: Int,
    chapterCount: Int,
    progressPercent: Int,
    sliderValue: Float,
    onSliderChange: (Float) -> Unit,
    onSliderFinished: () -> Unit,
    onPrevChapter: () -> Unit,
    onNextChapter: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(theme.panel.copy(alpha = 0.97f))
            .padding(horizontal = 14.dp, vertical = 6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = chapterTitle,
                color = theme.sub,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = "${progressPercent.coerceIn(0, 100)}%",
                color = theme.fg,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Medium,
            )
        }
        Slider(
            value = sliderValue.coerceIn(0f, 1f),
            onValueChange = onSliderChange,
            onValueChangeFinished = onSliderFinished,
            valueRange = 0f..1f,
            colors = SliderDefaults.colors(
                thumbColor = theme.fg,
                activeTrackColor = theme.fg,
                inactiveTrackColor = theme.border,
            ),
            modifier = Modifier.fillMaxWidth(),
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            ReaderPillButton("上一章", enabled = chapterIndex > 0, theme = theme, onClick = onPrevChapter)
            Text(
                text = if (chapterCount > 0) "第 ${chapterIndex + 1} / $chapterCount 章" else "—",
                color = theme.sub,
                style = MaterialTheme.typography.labelMedium,
            )
            ReaderPillButton(
                "下一章",
                enabled = chapterCount > 0 && chapterIndex < chapterCount - 1,
                theme = theme,
                onClick = onNextChapter,
            )
        }
    }
}

@Composable
internal fun TtsMiniBar(
    theme: ReaderTheme,
    state: TtsUiState,
    chapterTitle: String,
    chunkText: String,
    chunkIndex: Int,
    chunkCount: Int,
    speechRate: Float,
    onToggle: () -> Unit,
    onPrev: () -> Unit,
    onNext: () -> Unit,
    onStop: () -> Unit,
    onCycleRate: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(theme.panel)
            .border(1.dp, theme.border, RoundedCornerShape(14.dp))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Icons.AutoMirrored.Filled.VolumeUp, contentDescription = null, tint = theme.fg, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(8.dp))
        Column(Modifier.weight(1f)) {
            Text(
                text = if (chunkCount > 0) "$chapterTitle · ${chunkIndex + 1}/$chunkCount" else chapterTitle,
                color = theme.fg,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (chunkText.isNotBlank()) {
                Text(
                    text = chunkText,
                    color = theme.sub,
                    style = MaterialTheme.typography.labelSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Box(
            modifier = Modifier
                .minimumInteractiveComponentSize()
                .clip(RoundedCornerShape(10.dp))
                .clickable(onClick = onCycleRate)
                .padding(horizontal = 8.dp, vertical = 6.dp),
        ) {
            Text(formatSpeechRate(speechRate), color = theme.fg, style = MaterialTheme.typography.labelMedium)
        }
        IconButton(onClick = onPrev) {
            Icon(Icons.Filled.SkipPrevious, contentDescription = "上一句", tint = theme.fg)
        }
        IconButton(onClick = onToggle) {
            Icon(
                if (state == TtsUiState.PLAYING) Icons.Filled.Pause else Icons.Filled.PlayArrow,
                contentDescription = if (state == TtsUiState.PLAYING) "暂停听书" else "继续听书",
                tint = theme.fg,
            )
        }
        IconButton(onClick = onNext) {
            Icon(Icons.Filled.SkipNext, contentDescription = "下一句", tint = theme.fg)
        }
        IconButton(onClick = onStop) {
            Icon(Icons.Filled.Stop, contentDescription = "停止听书", tint = theme.fg)
        }
    }
}

@Composable
internal fun ReaderTocContent(
    theme: ReaderTheme,
    bookTitle: String,
    author: String?,
    toc: List<ReaderTocEntry>,
    currentChapter: Int,
    progressPercent: Int,
    onSelect: (ReaderTocEntry) -> Unit,
) {
    val listState = rememberLazyListState()
    LaunchedEffect(currentChapter, toc.size) {
        val index = toc.indexOfFirst { it.chapterIndex == currentChapter }
        if (index >= 0) listState.scrollToItem(index)
    }
    Column(Modifier.fillMaxHeight().fillMaxWidth()) {
        Column(Modifier.padding(horizontal = 18.dp).padding(top = 14.dp, bottom = 10.dp)) {
            Text(
                text = bookTitle,
                color = theme.fg,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (!author.isNullOrBlank()) {
                Text(author, color = theme.sub, style = MaterialTheme.typography.bodySmall, maxLines = 1)
            }
            Spacer(Modifier.height(6.dp))
            Text(
                text = "目录 · 共 ${toc.size} 项 · 已读 $progressPercent%",
                color = theme.sub,
                style = MaterialTheme.typography.labelMedium,
            )
        }
        HorizontalDivider(color = theme.border)
        if (toc.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("暂无目录", color = theme.sub)
            }
        } else {
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(vertical = 8.dp),
            ) {
                itemsIndexed(toc) { _, item ->
                    val selected = item.chapterIndex == currentChapter
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(if (selected) theme.fg.copy(alpha = 0.08f) else Color.Transparent)
                            .clickable { onSelect(item) }
                            .padding(
                                start = (16 + item.depth.coerceIn(0, 4) * 14).dp,
                                end = 14.dp,
                                top = 11.dp,
                                bottom = 11.dp,
                            ),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = item.label,
                            color = if (selected) theme.fg else theme.fg.copy(alpha = 0.86f),
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            style = MaterialTheme.typography.bodyMedium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ReaderSettingsSheet(
    prefs: ReaderPrefs,
    onChange: (ReaderPrefs) -> Unit,
    onDismiss: () -> Unit,
) {
    val theme = readerTheme(prefs.theme)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = theme.panel,
        contentColor = theme.fg,
        dragHandle = { BottomSheetDefaults.DragHandle(color = theme.sub) },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "阅读设置",
                    color = theme.fg,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = { onChange(ReaderPrefs()) }) {
                    Text("恢复默认", color = theme.sub)
                }
            }
            SettingsRow("背景", theme) {
                Column {
                    Row(horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
                        READER_THEMES.forEach { item ->
                            Box(
                                modifier = Modifier
                                    .minimumInteractiveComponentSize()
                                    .size(width = 34.dp, height = 34.dp)
                                    .clip(CircleShape)
                                    .clickable(role = Role.RadioButton) { onChange(prefs.copy(theme = item.key)) }
                                    .padding(4.dp)
                                    .clip(CircleShape)
                                    .background(item.bg)
                                    .border(
                                        width = if (item.key == prefs.theme) 2.dp else 1.dp,
                                        color = if (item.key == prefs.theme) theme.fg else theme.border,
                                        shape = CircleShape,
                                    ),
                            )
                        }
                    }
                    Text(
                        text = theme.label,
                        color = theme.sub,
                        style = MaterialTheme.typography.labelSmall,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            }
            SettingsRow("字号", theme) {
                ReaderPillButton("A-", enabled = prefs.fontSize > 14, theme = theme, onClick = {
                    onChange(prefs.copy(fontSize = (prefs.fontSize - 1).coerceAtLeast(14)))
                })
                Text(
                    text = prefs.fontSize.toString(),
                    color = theme.fg,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.padding(horizontal = 6.dp),
                )
                ReaderPillButton("A+", enabled = prefs.fontSize < 30, theme = theme, onClick = {
                    onChange(prefs.copy(fontSize = (prefs.fontSize + 1).coerceAtMost(30)))
                })
            }
            SettingsRow("字体", theme) {
                READER_FONT_FAMILIES.forEach { (key, label) ->
                    ChoiceChip(label, prefs.family == key, theme) {
                        onChange(prefs.copy(family = key))
                    }
                }
            }
            SettingsRow("字重", theme) {
                READER_FONT_WEIGHTS.forEach { (value, label) ->
                    ChoiceChip(label, prefs.weight == value, theme) {
                        onChange(prefs.copy(weight = value))
                    }
                }
            }
            SettingsRow("行距", theme) {
                READER_LINE_HEIGHTS.forEach { (value, label) ->
                    ChoiceChip(label, kotlin.math.abs(prefs.lineHeight - value) < 0.01f, theme) {
                        onChange(prefs.copy(lineHeight = value))
                    }
                }
            }
            SettingsRow("边距", theme) {
                READER_MARGINS.forEach { (key, label) ->
                    ChoiceChip(label, prefs.margin == key, theme) {
                        onChange(prefs.copy(margin = key))
                    }
                }
            }
            SettingsRow("自动滚动", theme) {
                READER_AUTO_SCROLL_OPTIONS.forEach { (value, label) ->
                    ChoiceChip(label, prefs.autoScrollSpeed == value, theme) {
                        onChange(prefs.copy(autoScrollSpeed = value))
                    }
                }
            }
            HorizontalDivider(color = theme.border, modifier = Modifier.padding(vertical = 8.dp))
            Text(
                "听书设置",
                color = theme.fg,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
            )
            SettingsRow("语速", theme) {
                SPEECH_RATES.forEach { rate ->
                    ChoiceChip(formatSpeechRate(rate), kotlin.math.abs(prefs.speechRate - rate) < 0.01f, theme) {
                        onChange(prefs.copy(speechRate = rate))
                    }
                }
            }
            SettingsRow("音量", theme) {
                SPEECH_VOLUMES.forEach { item ->
                    ChoiceChip(item.label, kotlin.math.abs(prefs.speechVolume - item.value) < 0.01f, theme) {
                        onChange(prefs.copy(speechVolume = item.value))
                    }
                }
            }
            Text(
                "提示：轻点正文中央显示/隐藏工具栏；隐藏后轻点左右两侧可前后翻页，双击缩放预览图片。",
                color = theme.sub,
                style = MaterialTheme.typography.labelSmall,
                modifier = Modifier.padding(top = 10.dp),
            )
        }
    }
}

@Composable
private fun SettingsRow(
    label: String,
    theme: ReaderTheme,
    content: @Composable () -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            color = theme.sub,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.width(66.dp),
        )
        Row(
            modifier = Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            content()
        }
    }
}

@Composable
internal fun ReaderPillButton(
    text: String,
    enabled: Boolean,
    theme: ReaderTheme,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .minimumInteractiveComponentSize()
            .clip(RoundedCornerShape(16.dp))
            .background(if (enabled) theme.fg.copy(alpha = 0.08f) else Color.Transparent)
            .border(1.dp, if (enabled) theme.border else theme.border.copy(alpha = 0.4f), RoundedCornerShape(16.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Text(
            text = text,
            color = if (enabled) theme.fg else theme.sub.copy(alpha = 0.45f),
            style = MaterialTheme.typography.labelMedium,
        )
    }
}

@Composable
private fun ChoiceChip(
    text: String,
    selected: Boolean,
    theme: ReaderTheme,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .minimumInteractiveComponentSize()
            .clip(RoundedCornerShape(16.dp))
            .background(if (selected) theme.fg else theme.panel)
            .border(1.dp, if (selected) theme.fg else theme.border, RoundedCornerShape(16.dp))
            .clickable(role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Text(
            text = text,
            color = if (selected) theme.bg else theme.fg,
            style = MaterialTheme.typography.labelMedium,
        )
    }
}

@Composable
internal fun ReaderTextBlock(
    block: EpubBlock.Text,
    prefs: ReaderPrefs,
    theme: ReaderTheme,
    highlightRange: IntRange? = null,
) {
    val fontFamily = when (prefs.family) {
        "serif" -> FontFamily.Serif
        "sans" -> FontFamily.SansSerif
        else -> FontFamily.Default
    }
    val fontWeight = when (prefs.weight) {
        500 -> FontWeight.Medium
        600 -> FontWeight.SemiBold
        else -> FontWeight.Normal
    }
    val size = prefs.fontSize
    val baseLineHeight = (size * prefs.lineHeight).sp
    val highlightColor = Color(0x4DFFC400)
    val baseModifier = Modifier.fillMaxWidth()
    when (block.style) {
        BlockStyle.TITLE -> BlockText(
            text = block.text,
            fontSize = (size + 8).sp,
            lineHeight = (size + 16).sp,
            fontWeight = FontWeight.Bold,
            fontStyle = FontStyle.Normal,
            fontFamily = fontFamily,
            color = theme.fg,
            modifier = baseModifier,
            highlightRange = highlightRange,
            highlightColor = highlightColor,
        )
        BlockStyle.HEADING -> BlockText(
            text = block.text,
            fontSize = (size + 4).sp,
            lineHeight = (size + 10).sp,
            fontWeight = FontWeight.Bold,
            fontStyle = FontStyle.Normal,
            fontFamily = fontFamily,
            color = theme.fg,
            modifier = baseModifier,
            highlightRange = highlightRange,
            highlightColor = highlightColor,
        )
        BlockStyle.SUBHEADING -> BlockText(
            text = block.text,
            fontSize = (size + 1).sp,
            lineHeight = (size + 7).sp,
            fontWeight = FontWeight.SemiBold,
            fontStyle = FontStyle.Normal,
            fontFamily = fontFamily,
            color = theme.fg,
            modifier = baseModifier,
            highlightRange = highlightRange,
            highlightColor = highlightColor,
        )
        BlockStyle.QUOTE -> Row(
            modifier = baseModifier.height(IntrinsicSize.Min),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .width(3.dp)
                    .fillMaxHeight()
                    .background(theme.sub.copy(alpha = 0.55f)),
            )
            Spacer(Modifier.width(10.dp))
            BlockText(
                text = "“${block.text}”",
                fontSize = size.sp,
                lineHeight = baseLineHeight,
                fontWeight = FontWeight.Normal,
                fontStyle = FontStyle.Italic,
                fontFamily = fontFamily,
                color = theme.sub,
                modifier = Modifier.weight(1f),
                highlightRange = highlightRange?.let { (it.first + 1)..(it.last + 1) },
                highlightColor = highlightColor,
            )
        }
        BlockStyle.LIST -> BlockText(
            text = block.text,
            fontSize = size.sp,
            lineHeight = baseLineHeight,
            fontWeight = fontWeight,
            fontStyle = FontStyle.Normal,
            fontFamily = fontFamily,
            color = theme.fg,
            modifier = baseModifier.padding(start = 10.dp),
            highlightRange = highlightRange,
            highlightColor = highlightColor,
        )
        BlockStyle.CODE -> Box(
            modifier = baseModifier
                .clip(RoundedCornerShape(8.dp))
                .background(theme.panel)
                .border(1.dp, theme.border, RoundedCornerShape(8.dp))
                .padding(12.dp),
        ) {
            BlockText(
                text = block.text,
                fontSize = (size - 2).coerceAtLeast(11).sp,
                lineHeight = (size * 1.45f).sp,
                fontWeight = FontWeight.Normal,
                fontStyle = FontStyle.Normal,
                fontFamily = FontFamily.Monospace,
                color = theme.fg,
                modifier = Modifier.fillMaxWidth(),
                highlightRange = highlightRange,
                highlightColor = highlightColor,
            )
        }
        BlockStyle.BODY -> BlockText(
            text = block.text,
            fontSize = size.sp,
            lineHeight = baseLineHeight,
            fontWeight = fontWeight,
            fontStyle = FontStyle.Normal,
            fontFamily = fontFamily,
            color = theme.fg,
            modifier = baseModifier,
            highlightRange = highlightRange,
            highlightColor = highlightColor,
        )
    }
}

@Composable
private fun BlockText(
    text: String,
    fontSize: androidx.compose.ui.unit.TextUnit,
    lineHeight: androidx.compose.ui.unit.TextUnit,
    fontWeight: FontWeight,
    fontStyle: FontStyle,
    fontFamily: FontFamily,
    color: Color,
    modifier: Modifier,
    highlightRange: IntRange? = null,
    highlightColor: Color = Color(0x4DFFC400),
) {
    val content = if (highlightRange == null) {
        AnnotatedString(text)
    } else {
        val start = highlightRange.first.coerceIn(0, text.length)
        val end = (highlightRange.last + 1).coerceIn(start, text.length)
        if (start >= end) {
            AnnotatedString(text)
        } else {
            buildAnnotatedString {
                append(text)
                addStyle(SpanStyle(background = highlightColor), start, end)
            }
        }
    }
    Text(
        text = content,
        modifier = modifier,
        color = color,
        fontSize = fontSize,
        lineHeight = lineHeight,
        fontWeight = fontWeight,
        fontStyle = fontStyle,
        fontFamily = fontFamily,
    )
}

@Composable
internal fun ReaderTextContextMenu(
    offset: IntOffset,
    theme: ReaderTheme,
    ttsAvailable: Boolean,
    onStartSpeech: () -> Unit,
    onCopy: () -> Unit,
    onDismiss: () -> Unit,
) {
    Box(
        modifier = Modifier
            .offset { offset }
            .size(1.dp),
    ) {
        DropdownMenu(
            expanded = true,
            onDismissRequest = onDismiss,
            containerColor = theme.panel,
        ) {
            DropdownMenuItem(
                text = { Text("从此处开始朗读", color = theme.fg) },
                leadingIcon = {
                    Icon(
                        Icons.AutoMirrored.Filled.VolumeUp,
                        contentDescription = null,
                        tint = if (ttsAvailable) theme.fg else theme.sub,
                    )
                },
                enabled = ttsAvailable,
                onClick = onStartSpeech,
            )
            DropdownMenuItem(
                text = { Text("复制本段", color = theme.fg) },
                leadingIcon = { Icon(Icons.Filled.ContentCopy, contentDescription = null, tint = theme.fg) },
                onClick = onCopy,
            )
        }
    }
}

@Composable
internal fun ReaderImageBlock(
    bytes: ByteArray?,
    alt: String?,
    theme: ReaderTheme,
    onOpen: (ImageBitmap) -> Unit,
) {
    var bitmap by remember(bytes) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(bytes) {
        bitmap = if (bytes == null) {
            null
        } else {
            withContext(Dispatchers.IO) {
                runCatching {
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
                }.getOrNull()
            }
        }
    }
    val image = bitmap
    if (image != null) {
        Image(
            bitmap = image,
            contentDescription = alt ?: "插图",
            contentScale = ContentScale.FillWidth,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(6.dp))
                .clickable { onOpen(image) },
        )
    } else if (bytes == null) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 4.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(theme.panel)
                .border(1.dp, theme.border, RoundedCornerShape(6.dp))
                .padding(14.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(alt?.let { "图片缺失：$it" } ?: "图片缺失", color = theme.sub, style = MaterialTheme.typography.labelSmall)
        }
    } else {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(120.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(theme.panel)
                .border(1.dp, theme.border, RoundedCornerShape(6.dp)),
            contentAlignment = Alignment.Center,
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(22.dp),
                strokeWidth = 2.dp,
                color = theme.sub,
            )
        }
    }
}

@Composable
internal fun ReaderImageDialog(
    bitmap: ImageBitmap,
    label: String,
    onDismiss: () -> Unit,
) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(top = 52.dp, bottom = 36.dp)
                    .pointerInput(Unit) {
                        detectTransformGestures { _, pan, zoom, _ ->
                            val next = (scale * zoom).coerceIn(1f, 5f)
                            scale = next
                            offset = if (next <= 1f) Offset.Zero else offset + pan
                        }
                    }
                    .pointerInput(Unit) {
                        detectTapGestures(
                            onDoubleTap = {
                                if (scale > 1f) {
                                    scale = 1f
                                    offset = Offset.Zero
                                } else {
                                    scale = 2.5f
                                }
                            },
                        )
                    },
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    bitmap = bitmap,
                    contentDescription = label,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer(
                            scaleX = scale,
                            scaleY = scale,
                            translationX = offset.x,
                            translationY = offset.y,
                        ),
                )
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 8.dp, start = 16.dp, end = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = label,
                    color = Color.White,
                    style = MaterialTheme.typography.titleSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Filled.Close, contentDescription = "关闭", tint = Color.White)
                }
            }
            Text(
                text = "双指缩放 · 双击放大/还原",
                color = Color.White.copy(alpha = 0.7f),
                style = MaterialTheme.typography.labelSmall,
                modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp),
            )
        }
    }
}
