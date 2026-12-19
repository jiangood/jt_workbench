package com.jt.workbench.ui

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.widget.TextView
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.FormatListBulleted
import androidx.compose.material.icons.automirrored.filled.Redo
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.CheckBox
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Code
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.FormatBold
import androidx.compose.material.icons.filled.FormatItalic
import androidx.compose.material.icons.filled.FormatListNumbered
import androidx.compose.material.icons.filled.FormatQuote
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Restore
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.StrikethroughS
import androidx.compose.material.icons.filled.Title
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.SearchOff
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.FloatingActionButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.Attachment
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.MarkdownEdit
import com.jt.workbench.data.NoteDraft
import com.jt.workbench.data.NoteDraftStore
import com.jt.workbench.data.NoteFolder
import com.jt.workbench.data.NoteItem
import com.jt.workbench.data.UnauthorizedException
import com.jt.workbench.data.insertMarkdownBlock
import com.jt.workbench.data.prefixMarkdownLines
import com.jt.workbench.data.wrapMarkdownSelection
import io.noties.markwon.Markwon
import io.noties.markwon.ext.strikethrough.StrikethroughPlugin
import io.noties.markwon.ext.tables.TablePlugin
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private enum class NoteView(val label: String) {
    ALL("全部笔记"),
    STARRED("加星"),
    TRASH("回收站"),
}

private data class NotePalette(
    val background: Color,
    val editorBackground: Color,
    val card: Color,
    val toolbar: Color,
    val pill: Color,
    val pillSelected: Color,
    val onPillSelected: Color,
    val text: Color,
    val secondary: Color,
    val muted: Color,
    val divider: Color,
    val accent: Color,
    val onAccent: Color,
    val error: Color,
    val errorContainer: Color,
)

@Composable
private fun notePalette(): NotePalette {
    val scheme = MaterialTheme.colorScheme
    return NotePalette(
        background = scheme.background,
        editorBackground = scheme.background,
        card = scheme.surface,
        toolbar = scheme.surface,
        pill = scheme.surfaceVariant,
        pillSelected = scheme.primaryContainer,
        onPillSelected = scheme.onPrimaryContainer,
        text = scheme.onSurface,
        secondary = scheme.onSurfaceVariant,
        muted = scheme.outline,
        divider = scheme.outlineVariant,
        accent = scheme.primary,
        onAccent = scheme.onPrimary,
        error = scheme.error,
        errorContainer = scheme.errorContainer,
    )
}

private data class NoteSection(
    val key: String,
    val title: String,
    val notes: List<NoteItem>,
)

@Composable
fun NotesScreen(
    api: JtApi,
    onUnauthorized: () -> Unit,
    onEditorOpenChange: (Boolean) -> Unit = {},
) {
    val palette = notePalette()
    var view by remember { mutableStateOf(NoteView.ALL) }
    var keyword by remember { mutableStateOf("") }
    var searchOpen by remember { mutableStateOf(false) }
    var notes by remember { mutableStateOf<List<NoteItem>>(emptyList()) }
    var folders by remember { mutableStateOf<List<NoteFolder>>(emptyList()) }
    var selectedFolder by remember { mutableStateOf<String?>(null) }
    var manageFolders by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    var editing by remember { mutableStateOf<NoteEditorSeed?>(null) }
    var unlockTarget by remember { mutableStateOf<NoteItem?>(null) }
    var pendingTrash by remember { mutableStateOf<NoteItem?>(null) }
    var pendingPurge by remember { mutableStateOf<NoteItem?>(null) }
    var listMenuOpen by remember { mutableStateOf(false) }
    val collapsedSections = remember { mutableStateMapOf<String, Boolean>() }
    val searchFocus = remember { FocusRequester() }
    val scope = rememberCoroutineScope()

    LaunchedEffect(editing != null) {
        onEditorOpenChange(editing != null)
    }

    fun openNewNote() {
        editing = NoteEditorSeed(folderId = selectedFolder?.takeIf { it != "none" })
    }

    fun load() {
        scope.launch {
            loading = true
            error = null
            try {
                folders = api.noteFolders()
                if (selectedFolder != null && selectedFolder != "none" && folders.none { it.id == selectedFolder }) {
                    selectedFolder = null
                }
                notes = api.notesPage(
                    trash = view == NoteView.TRASH,
                    starred = view == NoteView.STARRED,
                    keyword = keyword.takeIf { it.isNotBlank() },
                    folderId = selectedFolder.takeIf { view == NoteView.ALL },
                )
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: ApiException) {
                error = e.message
            } catch (e: Throwable) {
                error = e.message ?: "加载失败"
            } finally {
                loading = false
            }
        }
    }

    fun toggleStar(note: NoteItem) {
        scope.launch {
            try {
                api.starNote(note.id, !note.starred)
                refreshKey++
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "操作失败"
            }
        }
    }

    LaunchedEffect(view, refreshKey, keyword, selectedFolder) {
        if (keyword.isNotBlank()) delay(300)
        load()
    }

    LaunchedEffect(searchOpen) {
        if (searchOpen) {
            delay(100)
            runCatching { searchFocus.requestFocus() }
        }
    }

    val editorSeed = editing
    if (editorSeed != null) {
        NoteEditor(
            api = api,
            seed = editorSeed,
            onBack = { editing = null },
            onSaved = {
                editing = null
                refreshKey++
            },
            onUnauthorized = onUnauthorized,
        )
        return
    }

    val sections = remember(notes, view) {
        when (view) {
            NoteView.TRASH -> listOf(NoteSection("trash", "回收站内容", notes))
            NoteView.STARRED -> listOf(NoteSection("starred", "置顶", notes))
            NoteView.ALL -> {
                val pinned = notes.filter { it.starred }
                val others = notes.filterNot { it.starred }
                buildList {
                    if (pinned.isNotEmpty()) add(NoteSection("pinned", "置顶", pinned))
                    if (others.isNotEmpty()) add(NoteSection("others", "其他笔记", others))
                }
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.background),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 4.dp, top = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Spacer(Modifier.weight(1f))
            IconButton(
                onClick = {
                    if (searchOpen) {
                        searchOpen = false
                        keyword = ""
                    } else {
                        searchOpen = true
                    }
                },
            ) {
                Icon(
                    if (searchOpen) Icons.Filled.Close else Icons.Filled.Search,
                    contentDescription = if (searchOpen) "关闭搜索" else "搜索笔记",
                    tint = palette.text,
                )
            }
            Box {
                IconButton(onClick = { listMenuOpen = true }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多操作", tint = palette.text)
                }
                DropdownMenu(expanded = listMenuOpen, onDismissRequest = { listMenuOpen = false }) {
                    DropdownMenuItem(
                        text = { Text("刷新") },
                        leadingIcon = { Icon(Icons.Filled.Refresh, contentDescription = null) },
                        onClick = {
                            listMenuOpen = false
                            refreshKey++
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("管理文件夹") },
                        leadingIcon = { Icon(Icons.Outlined.Folder, contentDescription = null) },
                        onClick = {
                            listMenuOpen = false
                            manageFolders = true
                        },
                    )
                    if (view != NoteView.TRASH) {
                        DropdownMenuItem(
                            text = { Text("新建笔记") },
                            leadingIcon = { Icon(Icons.Filled.Add, contentDescription = null) },
                            onClick = {
                                listMenuOpen = false
                                openNewNote()
                            },
                        )
                    }
                }
            }
        }

        Column(modifier = Modifier.padding(horizontal = 20.dp)) {
            Text(
                "笔记",
                color = palette.text,
                fontSize = 34.sp,
                lineHeight = 40.sp,
                fontWeight = FontWeight.Bold,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                if (loading && notes.isEmpty()) "正在加载笔记…" else "${notes.size} 篇笔记",
                color = palette.secondary,
                fontSize = 14.sp,
            )
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 14.dp)
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Surface(
                onClick = { manageFolders = true },
                shape = RoundedCornerShape(14.dp),
                color = palette.pill,
                modifier = Modifier.size(width = 48.dp, height = 44.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        Icons.Outlined.Folder,
                        contentDescription = "管理文件夹",
                        tint = palette.text,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            NoteFilterPill(
                label = "全部笔记",
                selected = view == NoteView.ALL && selectedFolder == null,
                palette = palette,
                onClick = {
                    view = NoteView.ALL
                    selectedFolder = null
                },
            )
            NoteFilterPill(
                label = "加星",
                selected = view == NoteView.STARRED,
                palette = palette,
                onClick = {
                    view = NoteView.STARRED
                    selectedFolder = null
                },
            )
            NoteFilterPill(
                label = "回收站",
                selected = view == NoteView.TRASH,
                palette = palette,
                onClick = {
                    view = NoteView.TRASH
                    selectedFolder = null
                },
            )
            if (view == NoteView.ALL) {
                NoteFilterPill(
                    label = "未分类",
                    selected = selectedFolder == "none",
                    palette = palette,
                    onClick = { selectedFolder = "none" },
                )
                folders.forEach { folder ->
                    NoteFilterPill(
                        label = folder.name,
                        selected = selectedFolder == folder.id,
                        palette = palette,
                        onClick = { selectedFolder = folder.id },
                    )
                }
            }
        }

        if (searchOpen) {
            NoteSearchField(
                value = keyword,
                onValueChange = { keyword = it },
                palette = palette,
                focusRequester = searchFocus,
                modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 10.dp),
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                if (error != null) {
                    NoteBanner(
                        message = error ?: "",
                        palette = palette,
                        actionLabel = "重试",
                        onAction = { refreshKey++ },
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }
                when {
                    loading && notes.isEmpty() -> {
                        Box(
                            modifier = Modifier.fillMaxSize(),
                            contentAlignment = Alignment.TopCenter,
                        ) {
                            Row(
                                modifier = Modifier.padding(top = 40.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(20.dp),
                                    strokeWidth = 2.dp,
                                    color = palette.accent,
                                )
                                Spacer(Modifier.width(10.dp))
                                Text("正在加载笔记…", color = palette.secondary, fontSize = 14.sp)
                            }
                        }
                    }
                    notes.isEmpty() && !loading -> {
                        if (view == NoteView.TRASH) {
                            NoteEmptyState(
                                icon = Icons.Outlined.DeleteOutline,
                                title = "回收站为空",
                                description = "删除的笔记会先移到这里，可随时恢复",
                                palette = palette,
                            )
                        } else if (keyword.isNotBlank()) {
                            NoteEmptyState(
                                icon = Icons.Outlined.SearchOff,
                                title = "没有找到匹配的笔记",
                                description = "换个关键词试试，或清空搜索条件",
                                actionLabel = "清空搜索",
                                onAction = { keyword = "" },
                                palette = palette,
                            )
                        } else {
                            NoteEmptyState(
                                icon = Icons.Filled.EditNote,
                                title = if (view == NoteView.STARRED) "还没有加星笔记" else "还没有笔记",
                                description = if (view == NoteView.STARRED) "在笔记的更多菜单中选择「加星」即可收藏到这里" else "记录下此刻的想法，随时可以回来修改",
                                actionLabel = if (view == NoteView.ALL) "新建笔记" else null,
                                onAction = { openNewNote() },
                                palette = palette,
                            )
                        }
                    }
                    else -> LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(
                            top = 4.dp,
                            bottom = if (view == NoteView.TRASH) 24.dp else 100.dp,
                        ),
                    ) {
                        sections.forEach { section ->
                            val collapsed = collapsedSections[section.key] == true
                            item(key = "header-${section.key}") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable { collapsedSections[section.key] = !collapsed }
                                        .padding(start = 20.dp, end = 12.dp, top = 12.dp, bottom = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        section.title,
                                        color = palette.text,
                                        fontSize = 16.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Icon(
                                        if (collapsed) Icons.Filled.KeyboardArrowDown else Icons.Filled.KeyboardArrowUp,
                                        contentDescription = if (collapsed) "展开" else "收起",
                                        tint = palette.secondary,
                                        modifier = Modifier.size(22.dp),
                                    )
                                }
                            }
                            if (!collapsed) {
                                item(key = "card-${section.key}") {
                                    NoteListCard(
                                        notes = section.notes,
                                        trash = view == NoteView.TRASH,
                                        palette = palette,
                                        onClick = { note ->
                                            if (view == NoteView.TRASH) return@NoteListCard
                                            if (note.encrypted) unlockTarget = note
                                            else editing = NoteEditorSeed(note = note)
                                        },
                                        onToggleStar = { note -> toggleStar(note) },
                                        onRequestTrash = { note -> pendingTrash = note },
                                        onRestore = { note ->
                                            scope.launch {
                                                try {
                                                    api.restoreNote(note.id)
                                                    refreshKey++
                                                } catch (e: UnauthorizedException) {
                                                    onUnauthorized()
                                                } catch (e: Throwable) {
                                                    error = e.message ?: "恢复失败"
                                                }
                                            }
                                        },
                                        onRequestPurge = { note -> pendingPurge = note },
                                    )
                                }
                                item(key = "space-${section.key}") {
                                    Spacer(Modifier.height(6.dp))
                                }
                            }
                        }
                    }
                }
            }
            if (view != NoteView.TRASH) {
                FloatingActionButton(
                    onClick = { openNewNote() },
                    shape = CircleShape,
                    containerColor = palette.accent,
                    contentColor = palette.onAccent,
                    elevation = FloatingActionButtonDefaults.elevation(
                        defaultElevation = 4.dp,
                        pressedElevation = 8.dp,
                    ),
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(20.dp)
                        .size(60.dp),
                ) {
                    Icon(
                        Icons.Filled.Add,
                        contentDescription = "新建笔记",
                        modifier = Modifier.size(28.dp),
                    )
                }
            }
        }
    }

    val target = unlockTarget
    if (target != null) {
        var password by remember(target.id) { mutableStateOf("") }
        var busy by remember(target.id) { mutableStateOf(false) }
        var unlockError by remember(target.id) { mutableStateOf<String?>(null) }
        AlertDialog(
            onDismissRequest = { if (!busy) unlockTarget = null },
            title = { Text("解锁加密笔记") },
            text = {
                Column {
                    Text(
                        target.title.ifBlank { "无标题笔记" },
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it; unlockError = null },
                        label = { Text("笔记密码") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (unlockError != null) {
                        Spacer(Modifier.height(6.dp))
                        Text(unlockError ?: "", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !busy && password.isNotBlank(),
                    onClick = {
                        busy = true
                        scope.launch {
                            try {
                                val unlocked = api.unlockNote(target.id, password)
                                if (unlocked != null) {
                                    unlockTarget = null
                                    editing = NoteEditorSeed(
                                        note = unlocked,
                                        encrypted = true,
                                        password = password,
                                    )
                                } else {
                                    unlockError = "密码不正确，请重试"
                                }
                            } catch (e: UnauthorizedException) {
                                onUnauthorized()
                            } catch (e: Throwable) {
                                unlockError = e.message ?: "解锁失败"
                            } finally {
                                busy = false
                            }
                        }
                    },
                ) { Text(if (busy) "解锁中…" else "解锁") }
            },
            dismissButton = { TextButton(onClick = { unlockTarget = null }, enabled = !busy) { Text("取消") } },
        )
    }

    val trashTarget = pendingTrash
    if (trashTarget != null) {
        AlertDialog(
            onDismissRequest = { pendingTrash = null },
            title = { Text("移入回收站") },
            text = { Text("确定将「${trashTarget.title.ifBlank { "无标题笔记" }}」移入回收站吗？之后可以随时恢复。") },
            confirmButton = {
                TextButton(onClick = {
                    pendingTrash = null
                    scope.launch {
                        try {
                            api.deleteNote(trashTarget.id)
                            refreshKey++
                        } catch (e: UnauthorizedException) {
                            onUnauthorized()
                        } catch (e: Throwable) {
                            error = e.message ?: "删除失败"
                        }
                    }
                }) { Text("移入回收站", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { pendingTrash = null }) { Text("取消") } },
        )
    }

    val deleteTarget = pendingPurge
    if (deleteTarget != null) {
        AlertDialog(
            onDismissRequest = { pendingPurge = null },
            title = { Text("彻底删除") },
            text = { Text("确定彻底删除「${deleteTarget.title.ifBlank { "无标题笔记" }}」？此操作不可恢复。") },
            confirmButton = {
                TextButton(onClick = {
                    scope.launch {
                        try {
                            api.purgeNote(deleteTarget.id)
                            pendingPurge = null
                            refreshKey++
                        } catch (e: UnauthorizedException) {
                            onUnauthorized()
                        } catch (e: Throwable) {
                            error = e.message ?: "删除失败"
                        }
                    }
                }) { Text("彻底删除", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { pendingPurge = null }) { Text("取消") } },
        )
    }

    if (manageFolders) {
        FolderManagerDialog(
            api = api,
            initial = folders,
            onDismiss = { manageFolders = false },
            onChanged = { updated ->
                folders = updated
                refreshKey++
            },
            onUnauthorized = onUnauthorized,
        )
    }
}

@Composable
private fun NoteFilterPill(
    label: String,
    selected: Boolean,
    palette: NotePalette,
    onClick: () -> Unit,
) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(14.dp),
        color = if (selected) palette.pillSelected else palette.pill,
        contentColor = if (selected) palette.onPillSelected else palette.secondary,
        modifier = Modifier.height(44.dp),
    ) {
        Box(
            modifier = Modifier.padding(horizontal = 18.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                label,
                fontSize = 14.sp,
                fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun NoteSearchField(
    value: String,
    onValueChange: (String) -> Unit,
    palette: NotePalette,
    focusRequester: FocusRequester,
    modifier: Modifier = Modifier,
) {
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        singleLine = true,
        textStyle = TextStyle(color = palette.text, fontSize = 15.sp),
        cursorBrush = SolidColor(palette.accent),
        modifier = modifier
            .fillMaxWidth()
            .focusRequester(focusRequester),
        decorationBox = { innerTextField ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(palette.card, RoundedCornerShape(14.dp))
                    .padding(start = 12.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    Icons.Filled.Search,
                    contentDescription = null,
                    tint = palette.secondary,
                    modifier = Modifier.size(18.dp),
                )
                Spacer(Modifier.width(8.dp))
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .padding(vertical = 12.dp),
                ) {
                    if (value.isEmpty()) {
                        Text("搜索笔记标题或内容", color = palette.muted, fontSize = 15.sp)
                    }
                    innerTextField()
                }
                if (value.isNotEmpty()) {
                    IconButton(
                        onClick = { onValueChange("") },
                        modifier = Modifier.size(36.dp),
                    ) {
                        Icon(
                            Icons.Filled.Close,
                            contentDescription = "清空搜索",
                            tint = palette.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        },
    )
}

@Composable
private fun NoteBanner(
    message: String,
    palette: NotePalette,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = palette.errorContainer,
    ) {
        Row(
            modifier = Modifier.padding(start = 12.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                message,
                color = palette.error,
                fontSize = 13.sp,
                modifier = Modifier.weight(1f),
            )
            if (!actionLabel.isNullOrBlank() && onAction != null) {
                TextButton(onClick = onAction) {
                    Text(actionLabel, color = palette.error, fontWeight = FontWeight.Medium)
                }
            }
        }
    }
}

@Composable
private fun NoteEmptyState(
    icon: ImageVector,
    title: String,
    description: String,
    palette: NotePalette,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 32.dp, vertical = 56.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier
                .size(64.dp)
                .background(palette.card, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = null,
                tint = palette.secondary,
                modifier = Modifier.size(28.dp),
            )
        }
        Spacer(Modifier.height(16.dp))
        Text(
            title,
            color = palette.text,
            fontSize = 17.sp,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(6.dp))
        Text(
            description,
            color = palette.secondary,
            fontSize = 14.sp,
        )
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Spacer(Modifier.height(18.dp))
            Surface(
                onClick = onAction,
                shape = RoundedCornerShape(14.dp),
                color = palette.accent,
                contentColor = palette.onAccent,
            ) {
                Text(
                    actionLabel,
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 10.dp),
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
        }
    }
}

@Composable
private fun NoteListCard(
    notes: List<NoteItem>,
    trash: Boolean,
    palette: NotePalette,
    onClick: (NoteItem) -> Unit,
    onToggleStar: (NoteItem) -> Unit,
    onRequestTrash: (NoteItem) -> Unit,
    onRestore: (NoteItem) -> Unit,
    onRequestPurge: (NoteItem) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(20.dp),
        color = palette.card,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
    ) {
        Column {
            notes.forEachIndexed { index, note ->
                NoteListRow(
                    note = note,
                    trash = trash,
                    palette = palette,
                    onClick = { onClick(note) },
                    onToggleStar = { onToggleStar(note) },
                    onRequestTrash = { onRequestTrash(note) },
                    onRestore = { onRestore(note) },
                    onRequestPurge = { onRequestPurge(note) },
                )
                if (index < notes.lastIndex) {
                    HorizontalDivider(
                        modifier = Modifier.padding(horizontal = 16.dp),
                        thickness = 0.5.dp,
                        color = palette.divider,
                    )
                }
            }
        }
    }
}

@Composable
private fun NoteListRow(
    note: NoteItem,
    trash: Boolean,
    palette: NotePalette,
    onClick: () -> Unit,
    onToggleStar: () -> Unit,
    onRequestTrash: () -> Unit,
    onRestore: () -> Unit,
    onRequestPurge: () -> Unit,
) {
    var menuOpen by remember(note.id) { mutableStateOf(false) }
    val dateText = formatNoteDate(note.updateTime ?: note.createTime)
    val previewText = noteListPreview(note.content).ifBlank {
        if (note.encrypted) "已加密" else ""
    }
    val secondLine = listOf(dateText, previewText).filter { it.isNotBlank() }.joinToString(" ")
    val hasAttachment = note.attachments.isNotEmpty()
    val hasLink = note.content?.let { noteHasLink(it) } ?: false

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (trash) Modifier else Modifier.clickable(onClick = onClick))
            .padding(start = 16.dp, end = 4.dp, top = 14.dp, bottom = 14.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        note.title.ifBlank { "无标题笔记" },
                        color = palette.text,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (note.encrypted) {
                        Spacer(Modifier.width(5.dp))
                        Icon(
                            Icons.Filled.Lock,
                            contentDescription = "已加密",
                            tint = palette.secondary,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
                Spacer(Modifier.height(5.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (hasAttachment) {
                        Icon(
                            Icons.Filled.AttachFile,
                            contentDescription = null,
                            tint = palette.secondary,
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(Modifier.width(3.dp))
                    } else if (hasLink) {
                        Icon(
                            Icons.Filled.Link,
                            contentDescription = null,
                            tint = palette.secondary,
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(Modifier.width(3.dp))
                    }
                    Text(
                        secondLine,
                        color = palette.secondary,
                        fontSize = 14.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (!trash) {
                Box {
                    IconButton(
                        onClick = { menuOpen = true },
                        modifier = Modifier.size(36.dp),
                    ) {
                        Icon(
                            Icons.Filled.MoreVert,
                            contentDescription = "笔记操作",
                            tint = palette.secondary.copy(alpha = 0.55f),
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                        DropdownMenuItem(
                            text = { Text(if (note.starred) "取消置顶" else "置顶") },
                            leadingIcon = {
                                Icon(
                                    if (note.starred) Icons.Filled.Star else Icons.Outlined.StarBorder,
                                    contentDescription = null,
                                )
                            },
                            onClick = {
                                menuOpen = false
                                onToggleStar()
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("移入回收站", color = MaterialTheme.colorScheme.error) },
                            leadingIcon = {
                                Icon(
                                    Icons.Outlined.DeleteOutline,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.error,
                                )
                            },
                            onClick = {
                                menuOpen = false
                                onRequestTrash()
                            },
                        )
                    }
                }
            }
        }
        if (trash) {
            Spacer(Modifier.height(4.dp))
            Row(
                modifier = Modifier.fillMaxWidth().padding(end = 12.dp),
                horizontalArrangement = Arrangement.End,
            ) {
                TextButton(
                    onClick = onRestore,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Icon(Icons.Filled.Restore, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("恢复")
                }
                TextButton(
                    onClick = onRequestPurge,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Icon(
                        Icons.Filled.Delete,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.error,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text("彻底删除", color = MaterialTheme.colorScheme.error)
                }
            }
        }
    }
}

data class NoteEditorSeed(
    val note: NoteItem? = null,
    val encrypted: Boolean = false,
    val password: String? = null,
    val folderId: String? = null,
)

private data class NoteEditSnapshot(
    val title: String,
    val content: TextFieldValue,
)

private fun markdownEditValue(edit: MarkdownEdit): TextFieldValue = TextFieldValue(
    text = edit.text,
    selection = TextRange(
        edit.selectionStart.coerceIn(0, edit.text.length),
        edit.selectionEnd.coerceIn(0, edit.text.length),
    ),
)

@Composable
private fun NoteEditor(
    api: JtApi,
    seed: NoteEditorSeed,
    onBack: () -> Unit,
    onSaved: () -> Unit,
    onUnauthorized: () -> Unit,
) {
    val context = LocalContext.current
    val requestTransferNotification = rememberTransferNotificationRequester()
    val focusManager = LocalFocusManager.current
    val palette = notePalette()
    val draftStore = remember(context) { NoteDraftStore(context) }
    val existingId = seed.note?.id
    val initialTitle = seed.note?.title ?: ""
    val initialContent = seed.note?.content ?: ""
    val initialFolderId = seed.note?.folderId ?: seed.folderId
    val wasEncrypted = seed.encrypted || (seed.note?.encrypted ?: false)

    var title by remember(existingId) { mutableStateOf(initialTitle) }
    var contentValue by remember(existingId) { mutableStateOf(TextFieldValue(initialContent)) }
    var folderId by remember(existingId) { mutableStateOf(initialFolderId) }
    var folders by remember { mutableStateOf<List<NoteFolder>>(emptyList()) }
    var foldersLoaded by remember { mutableStateOf(false) }
    var encryptNote by remember(existingId) { mutableStateOf(wasEncrypted) }
    var notePassword by remember(existingId) { mutableStateOf(seed.password ?: "") }
    var notePasswordConfirm by remember(existingId) { mutableStateOf("") }
    var attachments by remember(existingId) { mutableStateOf(seed.note?.attachments ?: emptyList()) }
    var openingAttachment by remember { mutableStateOf<String?>(null) }
    var attachmentsOpen by remember { mutableStateOf(false) }
    var settingsOpen by remember { mutableStateOf(false) }
    var preview by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var uploading by remember { mutableStateOf(false) }
    var uploadProgress by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var showDiscardDialog by remember { mutableStateOf(false) }
    var editorMenuOpen by remember { mutableStateOf(false) }
    var formatMenuOpen by remember { mutableStateOf(false) }
    var bottomMenuOpen by remember { mutableStateOf(false) }
    var pendingDraft by remember(existingId) {
        mutableStateOf<NoteDraft?>(if (existingId == null) draftStore.load() else null)
    }
    val undoStack = remember(existingId) { mutableStateListOf<NoteEditSnapshot>() }
    val redoStack = remember(existingId) { mutableStateListOf<NoteEditSnapshot>() }
    val scope = rememberCoroutineScope()
    val titleFocus = remember { FocusRequester() }
    val contentFocus = remember { FocusRequester() }

    val currentContent = contentValue.text
    val dirty = title != initialTitle ||
        currentContent != initialContent ||
        folderId != initialFolderId ||
        encryptNote != wasEncrypted
    val canSave = !saving && !uploading && (existingId != null || title.isNotBlank() || currentContent.isNotBlank())

    val markwon = remember(context) {
        Markwon.builder(context)
            .usePlugin(TablePlugin.create(context))
            .usePlugin(StrikethroughPlugin.create())
            .build()
    }

    val metaTime = remember(existingId, seed.note?.updateTime, seed.note?.createTime) {
        noteDateTimeText(seed.note?.updateTime ?: seed.note?.createTime).ifBlank {
            SimpleDateFormat("yyyy/MM/dd HH:mm", Locale.getDefault()).format(Date())
        }
    }
    val folderLabel = folders.firstOrNull { it.id == folderId }?.name
        ?: seed.note?.folderName?.takeIf { folderId != null && seed.note.folderId == folderId }
        ?: "未分类"
    val wordCount = (title + currentContent).count { !it.isWhitespace() }
    val metaText = buildString {
        append(metaTime)
        if (wordCount > 0) append(" | ").append(wordCount).append(" 字")
        append(" | ").append(folderLabel)
    }

    LaunchedEffect(existingId, pendingDraft) {
        if (existingId == null && pendingDraft == null) {
            delay(150)
            runCatching { titleFocus.requestFocus() }
        }
    }

    LaunchedEffect(Unit) {
        try {
            folders = api.noteFolders()
        } catch (e: UnauthorizedException) {
            onUnauthorized()
        } catch (_: Throwable) {
        } finally {
            foldersLoaded = true
        }
    }

    LaunchedEffect(foldersLoaded, folders, folderId) {
        if (foldersLoaded && folderId != null && folders.none { it.id == folderId }) {
            folderId = null
        }
    }

    LaunchedEffect(existingId) {
        if (existingId != null) {
            try {
                val info = api.noteInfo(existingId)
                if (info != null) {
                    if (info.attachments.isNotEmpty()) attachments = info.attachments
                    if (!info.encrypted && contentValue.text.isBlank()) {
                        val loaded = info.content ?: ""
                        contentValue = TextFieldValue(loaded, selection = TextRange(loaded.length))
                        undoStack.clear()
                        redoStack.clear()
                    }
                }
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (_: Throwable) {
            }
        }
    }

    // 新建笔记自动在本地保留草稿（不落盘加密笔记内容）
    LaunchedEffect(existingId, title, currentContent, folderId, encryptNote, pendingDraft) {
        if (existingId != null || pendingDraft != null) return@LaunchedEffect
        if (encryptNote || (title.isBlank() && currentContent.isBlank())) {
            draftStore.clear()
            return@LaunchedEffect
        }
        if (title == initialTitle && currentContent == initialContent && folderId == initialFolderId) {
            return@LaunchedEffect
        }
        delay(500)
        draftStore.save(NoteDraft(title = title, content = currentContent, folderId = folderId))
    }

    fun pushUndo() {
        undoStack.add(NoteEditSnapshot(title, contentValue))
        if (undoStack.size > 100) undoStack.removeAt(0)
        redoStack.clear()
    }

    fun undo() {
        if (undoStack.isEmpty()) return
        val previous = undoStack.removeAt(undoStack.lastIndex)
        redoStack.add(NoteEditSnapshot(title, contentValue))
        title = previous.title
        contentValue = previous.content
        error = null
        if (!preview) contentFocus.requestFocus()
    }

    fun redo() {
        if (redoStack.isEmpty()) return
        val next = redoStack.removeAt(redoStack.lastIndex)
        undoStack.add(NoteEditSnapshot(title, contentValue))
        title = next.title
        contentValue = next.content
        error = null
        if (!preview) contentFocus.requestFocus()
    }

    fun applyEdit(edit: MarkdownEdit) {
        pushUndo()
        contentValue = markdownEditValue(edit)
        if (!preview) contentFocus.requestFocus()
    }

    fun wrapSelection(before: String, after: String, placeholder: String) {
        val selection = contentValue.selection
        val start = minOf(selection.start, selection.end)
        val end = maxOf(selection.start, selection.end)
        applyEdit(wrapMarkdownSelection(contentValue.text, start, end, before, after, placeholder))
    }

    fun prefixLines(prefix: String, placeholder: String) {
        val selection = contentValue.selection
        val start = minOf(selection.start, selection.end)
        val end = maxOf(selection.start, selection.end)
        applyEdit(prefixMarkdownLines(contentValue.text, start, end, prefix, placeholder))
    }

    fun insertBlock(block: String) {
        val selection = contentValue.selection
        val start = minOf(selection.start, selection.end)
        val end = maxOf(selection.start, selection.end)
        applyEdit(insertMarkdownBlock(contentValue.text, start, end, block))
    }

    fun shareMarkdown() {
        val shareText = "# ${title.ifBlank { "无标题笔记" }}\n\n$currentContent"
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_SUBJECT, title.ifBlank { "无标题笔记" })
            putExtra(Intent.EXTRA_TEXT, shareText)
        }
        runCatching { context.startActivity(Intent.createChooser(intent, "导出 Markdown")) }
    }

    fun openAttachment(attachment: Attachment) {
        attachmentsOpen = false
        requestTransferNotification()
        scope.launch {
            openingAttachment = attachment.objectName
            error = null
            TransferNotifications.start(context, TransferKind.DOWNLOAD, "正在下载附件", attachment.name)
            try {
                val safeName = attachment.name.map { ch ->
                    if (ch.code < 128 && ch != '"' && ch != '\\' && ch != '/') ch else '_'
                }.joinToString("").ifBlank { "attachment.bin" }
                val dir = File(context.cacheDir, "preview").apply { mkdirs() }
                val target = File(dir, "${attachment.objectName.hashCode()}_$safeName")
                val file = api.downloadObject(attachment.objectName, target)
                TransferNotifications.finish(context, "附件下载完成", attachment.name)
                val ext = safeName.substringAfterLast('.', "").lowercase()
                val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
                val intent = Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                context.startActivity(Intent.createChooser(intent, "打开附件"))
            } catch (e: UnauthorizedException) {
                TransferNotifications.finish(context, "附件下载已中止", "登录已失效", clear = true)
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "下载附件失败"
                TransferNotifications.finish(
                    context,
                    "附件下载失败",
                    "${attachment.name}${e.message?.let { "：$it" } ?: ""}",
                    error = true,
                )
            } finally {
                openingAttachment = null
            }
        }
    }

    val imagePicker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(9),
    ) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        requestTransferNotification()
        scope.launch {
            uploading = true
            error = null
            TransferNotifications.start(context, TransferKind.UPLOAD, "正在上传图片", "共 ${uris.size} 张图片…")
            try {
                uris.forEachIndexed { index, uri ->
                    uploadProgress = if (uris.size > 1) "上传图片 ${index + 1}/${uris.size}…" else "上传图片…"
                    TransferNotifications.update(
                        context,
                        TransferKind.UPLOAD,
                        "正在上传图片",
                        "${index + 1}/${uris.size}",
                    )
                    val resolver = context.contentResolver
                    val mime = resolver.getType(uri) ?: "image/*"
                    val bytes = withContext(Dispatchers.IO) {
                        resolver.openInputStream(uri)?.use { it.readBytes() } ?: throw ApiException("读取图片失败")
                    }
                    val ext = when {
                        mime.contains("png") -> ".png"
                        mime.contains("webp") -> ".webp"
                        mime.contains("gif") -> ".gif"
                        else -> ".jpg"
                    }
                    val objectName = api.uploadImage("note-image$ext", mime, bytes)
                    val displayName = withContext(Dispatchers.IO) { queryImageDisplayName(context, uri) }
                    val alt = displayName
                        ?.substringBeforeLast('.')
                        ?.replace("[", "")
                        ?.replace("]", "")
                        ?.trim()
                        ?.take(40)
                        ?.ifBlank { "图片" }
                        ?: "图片"
                    insertBlock("![$alt](/file/$objectName)")
                }
                TransferNotifications.finish(context, "图片上传完成", "已上传 ${uris.size} 张图片")
            } catch (e: UnauthorizedException) {
                TransferNotifications.finish(context, "图片上传已中止", "登录已失效", clear = true)
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "图片上传失败"
                TransferNotifications.finish(
                    context,
                    "图片上传失败",
                    e.message?.let { "：$it" } ?: "",
                    error = true,
                )
            } finally {
                uploading = false
                uploadProgress = null
            }
        }
    }

    fun saveNote() {
        if (saving || uploading) return
        if (existingId == null && title.isBlank() && currentContent.isBlank()) {
            error = "请输入标题或正文"
            return
        }
        if (encryptNote && !wasEncrypted) {
            if (notePassword.length < 4) {
                error = "加密密码至少 4 位"
                return
            }
            if (notePassword.length > 128) {
                error = "加密密码不能超过 128 位"
                return
            }
            if (notePassword != notePasswordConfirm) {
                error = "两次输入的密码不一致"
                return
            }
        }
        val savePassword = when {
            !encryptNote && !wasEncrypted -> null
            wasEncrypted -> seed.password ?: notePassword
            else -> notePassword
        }
        focusManager.clearFocus()
        saving = true
        error = null
        scope.launch {
            try {
                api.saveNote(
                    id = existingId,
                    title = title,
                    content = currentContent,
                    folderId = folderId,
                    encrypted = encryptNote,
                    password = savePassword,
                )
                if (existingId == null) draftStore.clear()
                onSaved()
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "保存失败"
            } finally {
                saving = false
            }
        }
    }

    fun requestBack() {
        if (saving) return
        if (dirty) showDiscardDialog = true else onBack()
    }

    BackHandler(enabled = !showDiscardDialog && pendingDraft == null) {
        requestBack()
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.editorBackground)
            .imePadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 4.dp, end = 4.dp, top = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = { requestBack() }, enabled = !saving) {
                Icon(
                    Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = "返回笔记列表",
                    tint = palette.text,
                )
            }
            Spacer(Modifier.weight(1f))
            IconButton(
                onClick = { undo() },
                enabled = undoStack.isNotEmpty() && !saving,
            ) {
                Icon(
                    Icons.AutoMirrored.Filled.Undo,
                    contentDescription = "撤销",
                    tint = if (undoStack.isNotEmpty() && !saving) palette.secondary else palette.muted.copy(alpha = 0.4f),
                )
            }
            IconButton(
                onClick = { redo() },
                enabled = redoStack.isNotEmpty() && !saving,
            ) {
                Icon(
                    Icons.AutoMirrored.Filled.Redo,
                    contentDescription = "重做",
                    tint = if (redoStack.isNotEmpty() && !saving) palette.secondary else palette.muted.copy(alpha = 0.4f),
                )
            }
            if (existingId != null) {
                IconButton(onClick = { shareMarkdown() }, enabled = !saving) {
                    Icon(Icons.Filled.Share, contentDescription = "分享笔记", tint = palette.text)
                }
            }
            Box {
                IconButton(onClick = { editorMenuOpen = true }, enabled = !saving) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多", tint = palette.text)
                }
                DropdownMenu(expanded = editorMenuOpen, onDismissRequest = { editorMenuOpen = false }) {
                    DropdownMenuItem(
                        text = { Text(if (preview) "继续编辑" else "预览") },
                        leadingIcon = {
                            Icon(
                                if (preview) Icons.Filled.Edit else Icons.Filled.Visibility,
                                contentDescription = null,
                            )
                        },
                        onClick = {
                            editorMenuOpen = false
                            preview = !preview
                            focusManager.clearFocus()
                        },
                    )
                    if (attachments.isNotEmpty()) {
                        DropdownMenuItem(
                            text = { Text("附件（${attachments.size}）") },
                            leadingIcon = { Icon(Icons.Filled.AttachFile, contentDescription = null) },
                            onClick = {
                                editorMenuOpen = false
                                attachmentsOpen = true
                            },
                        )
                    }
                    DropdownMenuItem(
                        text = { Text("笔记设置") },
                        leadingIcon = { Icon(Icons.Filled.Settings, contentDescription = null) },
                        onClick = {
                            editorMenuOpen = false
                            settingsOpen = true
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("导出 Markdown") },
                        leadingIcon = { Icon(Icons.Filled.Share, contentDescription = null) },
                        onClick = {
                            editorMenuOpen = false
                            shareMarkdown()
                        },
                    )
                }
            }
            TextButton(
                onClick = { saveNote() },
                enabled = canSave,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
            ) {
                if (saving) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = palette.accent,
                    )
                } else {
                    Text(
                        "完成",
                        color = if (canSave) palette.text else palette.muted,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }

        if (error != null) {
            NoteBanner(
                message = error ?: "",
                palette = palette,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                metaText,
                color = palette.secondary,
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (encryptNote) {
                Spacer(Modifier.width(8.dp))
                Icon(
                    Icons.Filled.Lock,
                    contentDescription = "已加密",
                    tint = palette.secondary,
                    modifier = Modifier.size(13.dp),
                )
            }
        }

        if (preview) {
            val previewText = currentContent
            val imagePaths = remember(previewText) { extractNoteImagePaths(previewText) }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp),
            ) {
                if (title.isNotBlank()) {
                    Text(
                        title,
                        color = palette.text,
                        fontSize = 28.sp,
                        lineHeight = 36.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(top = 14.dp, bottom = 10.dp),
                    )
                }
                if (previewText.isBlank()) {
                    Text(
                        "暂无内容",
                        color = palette.secondary,
                        fontSize = 15.sp,
                        modifier = Modifier.padding(top = 12.dp),
                    )
                } else {
                    AndroidView(
                        factory = { ctx ->
                            TextView(ctx).apply {
                                textSize = 16f
                                setTextColor(palette.text.toArgb())
                                setTextIsSelectable(true)
                                setLineSpacing(0f, 1.25f)
                            }
                        },
                        update = { textView ->
                            textView.setTextColor(palette.text.toArgb())
                            markwon.setMarkdown(textView, previewText)
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    imagePaths.forEach { path ->
                        NotePreviewImage(api = api, path = path, onUnauthorized = onUnauthorized)
                    }
                }
                Spacer(Modifier.height(16.dp))
            }
        } else {
            BasicTextField(
                value = title,
                onValueChange = { next ->
                    if (next != title) {
                        pushUndo()
                        title = next
                        error = null
                    }
                },
                singleLine = true,
                textStyle = TextStyle(
                    color = palette.text,
                    fontSize = 30.sp,
                    lineHeight = 38.sp,
                    fontWeight = FontWeight.Bold,
                ),
                cursorBrush = SolidColor(palette.accent),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp)
                    .padding(top = 16.dp, bottom = 6.dp)
                    .focusRequester(titleFocus),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                keyboardActions = KeyboardActions(onNext = { contentFocus.requestFocus() }),
                enabled = !saving,
                decorationBox = { innerTextField ->
                    Box {
                        if (title.isEmpty()) {
                            Text(
                                "标题",
                                color = palette.muted,
                                fontSize = 30.sp,
                                lineHeight = 38.sp,
                                fontWeight = FontWeight.Bold,
                            )
                        }
                        innerTextField()
                    }
                },
            )
            BasicTextField(
                value = contentValue,
                onValueChange = { next ->
                    if (next.text != contentValue.text) {
                        pushUndo()
                        error = null
                    }
                    contentValue = next
                },
                textStyle = TextStyle(
                    color = palette.text,
                    fontSize = 16.sp,
                    lineHeight = 26.sp,
                ),
                cursorBrush = SolidColor(palette.accent),
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .padding(horizontal = 20.dp)
                    .padding(top = 4.dp, bottom = 8.dp)
                    .focusRequester(contentFocus),
                enabled = !saving,
                decorationBox = { innerTextField ->
                    Box(modifier = Modifier.fillMaxSize()) {
                        if (contentValue.text.isEmpty()) {
                            Text(
                                "开始记录…（支持 Markdown）",
                                color = palette.muted,
                                fontSize = 16.sp,
                                lineHeight = 26.sp,
                            )
                        }
                        innerTextField()
                    }
                },
            )
        }

        if (uploading) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                contentAlignment = Alignment.Center,
            ) {
                Surface(
                    color = palette.toolbar,
                    shape = RoundedCornerShape(20.dp),
                    shadowElevation = 4.dp,
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 2.dp,
                            color = palette.accent,
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            uploadProgress ?: "正在上传图片…",
                            color = palette.secondary,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Surface(
                color = palette.toolbar,
                shape = RoundedCornerShape(32.dp),
                shadowElevation = if (isSystemInDarkTheme()) 6.dp else 10.dp,
                tonalElevation = if (isSystemInDarkTheme()) 2.dp else 0.dp,
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.Center,
                ) {
                NoteToolbarButton(
                    icon = Icons.Filled.CheckBox,
                    description = "待办",
                    palette = palette,
                    enabled = !saving && !preview,
                ) { prefixLines("- [ ] ", "待办事项") }
                NoteToolbarButton(
                    icon = Icons.Filled.FormatBold,
                    description = "粗体",
                    palette = palette,
                    enabled = !saving && !preview,
                ) { wrapSelection("**", "**", "粗体文字") }
                NoteToolbarButton(
                    icon = if (preview) Icons.Filled.Edit else Icons.Filled.Visibility,
                    description = if (preview) "编辑" else "预览",
                    palette = palette,
                    enabled = !saving,
                ) {
                    focusManager.clearFocus()
                    preview = !preview
                }
                Box {
                    TextButton(
                        onClick = { formatMenuOpen = true },
                        enabled = !saving && !preview,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Text(
                            "格式",
                            color = if (!saving && !preview) palette.text else palette.muted,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                    DropdownMenu(
                        expanded = formatMenuOpen,
                        onDismissRequest = { formatMenuOpen = false },
                    ) {
                        NoteFormatItem(Icons.Filled.Title, "标题") {
                            formatMenuOpen = false
                            prefixLines("# ", "标题")
                        }
                        NoteFormatItem(Icons.Filled.FormatBold, "粗体") {
                            formatMenuOpen = false
                            wrapSelection("**", "**", "粗体文字")
                        }
                        NoteFormatItem(Icons.Filled.FormatItalic, "斜体") {
                            formatMenuOpen = false
                            wrapSelection("*", "*", "斜体文字")
                        }
                        NoteFormatItem(Icons.Filled.StrikethroughS, "删除线") {
                            formatMenuOpen = false
                            wrapSelection("~~", "~~", "删除线文字")
                        }
                        NoteFormatItem(Icons.AutoMirrored.Filled.FormatListBulleted, "无序列表") {
                            formatMenuOpen = false
                            prefixLines("- ", "列表项")
                        }
                        NoteFormatItem(Icons.Filled.FormatListNumbered, "有序列表") {
                            formatMenuOpen = false
                            prefixLines("1. ", "列表项")
                        }
                        NoteFormatItem(Icons.Filled.CheckBox, "待办") {
                            formatMenuOpen = false
                            prefixLines("- [ ] ", "待办事项")
                        }
                        NoteFormatItem(Icons.Filled.FormatQuote, "引用") {
                            formatMenuOpen = false
                            prefixLines("> ", "引用内容")
                        }
                        NoteFormatItem(Icons.Filled.Code, "行内代码") {
                            formatMenuOpen = false
                            wrapSelection("`", "`", "code")
                        }
                        NoteFormatItem(Icons.Filled.Link, "链接") {
                            formatMenuOpen = false
                            wrapSelection("[", "](https://)", "链接文字")
                        }
                        NoteFormatItem(Icons.Filled.Image, "插入图片") {
                            formatMenuOpen = false
                            imagePicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                        }
                    }
                }
                NoteToolbarButton(
                    icon = Icons.Filled.Image,
                    description = "插入图片",
                    palette = palette,
                    enabled = !uploading && !saving && !preview,
                ) {
                    imagePicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                }
                Box {
                    NoteToolbarButton(
                        icon = Icons.Filled.Add,
                        description = "更多",
                        palette = palette,
                        enabled = !saving,
                    ) { bottomMenuOpen = true }
                    DropdownMenu(
                        expanded = bottomMenuOpen,
                        onDismissRequest = { bottomMenuOpen = false },
                    ) {
                        DropdownMenuItem(
                            text = { Text("待办") },
                            enabled = !preview,
                            leadingIcon = { Icon(Icons.Filled.CheckBox, contentDescription = null) },
                            onClick = {
                                bottomMenuOpen = false
                                prefixLines("- [ ] ", "待办事项")
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("引用") },
                            enabled = !preview,
                            leadingIcon = { Icon(Icons.Filled.FormatQuote, contentDescription = null) },
                            onClick = {
                                bottomMenuOpen = false
                                prefixLines("> ", "引用内容")
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("行内代码") },
                            enabled = !preview,
                            leadingIcon = { Icon(Icons.Filled.Code, contentDescription = null) },
                            onClick = {
                                bottomMenuOpen = false
                                wrapSelection("`", "`", "code")
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("链接") },
                            enabled = !preview,
                            leadingIcon = { Icon(Icons.Filled.Link, contentDescription = null) },
                            onClick = {
                                bottomMenuOpen = false
                                wrapSelection("[", "](https://)", "链接文字")
                            },
                        )
                        if (attachments.isNotEmpty()) {
                            DropdownMenuItem(
                                text = { Text("附件（${attachments.size}）") },
                                leadingIcon = { Icon(Icons.Filled.AttachFile, contentDescription = null) },
                                onClick = {
                                    bottomMenuOpen = false
                                    attachmentsOpen = true
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text("笔记设置") },
                            leadingIcon = { Icon(Icons.Filled.Settings, contentDescription = null) },
                            onClick = {
                                bottomMenuOpen = false
                                settingsOpen = true
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("导出 Markdown") },
                            leadingIcon = { Icon(Icons.Filled.Share, contentDescription = null) },
                            onClick = {
                                bottomMenuOpen = false
                                shareMarkdown()
                            },
                        )
                    }
                }
            }
        }
    }
    }

    if (settingsOpen) {
        NoteSettingsDialog(
            folders = folders,
            folderId = folderId,
            onFolderChange = { folderId = it; error = null },
            encryptNote = encryptNote,
            onEncryptChange = { checked ->
                encryptNote = checked
                error = null
                if (!checked && !wasEncrypted) {
                    notePassword = ""
                    notePasswordConfirm = ""
                }
            },
            wasEncrypted = wasEncrypted,
            notePassword = notePassword,
            onPasswordChange = { notePassword = it; error = null },
            notePasswordConfirm = notePasswordConfirm,
            onPasswordConfirmChange = { notePasswordConfirm = it; error = null },
            onShare = {
                settingsOpen = false
                shareMarkdown()
            },
            onDismiss = { settingsOpen = false },
        )
    }

    if (attachmentsOpen) {
        AlertDialog(
            onDismissRequest = { if (openingAttachment == null) attachmentsOpen = false },
            title = { Text("附件（${attachments.size}）") },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    attachments.forEach { attachment ->
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    attachment.name,
                                    style = MaterialTheme.typography.bodySmall,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                attachment.size?.let { size ->
                                    Text(
                                        formatFileSize(size),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            TextButton(
                                enabled = openingAttachment == null,
                                onClick = { openAttachment(attachment) },
                            ) {
                                Text(if (openingAttachment == attachment.objectName) "打开中…" else "打开")
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = { attachmentsOpen = false },
                    enabled = openingAttachment == null,
                ) { Text("关闭") }
            },
        )
    }

    val draft = pendingDraft
    if (draft != null) {
        val summary = buildString {
            if (draft.title.isNotBlank()) append("「${draft.title.take(40)}」")
            if (draft.content.isNotBlank()) {
                if (isNotEmpty()) append("\n\n")
                append(draft.content.replace('\n', ' ').take(80))
            }
        }
        AlertDialog(
            onDismissRequest = {},
            title = { Text("恢复未保存的草稿？") },
            text = { Text("发现一篇新建笔记的草稿：\n\n$summary") },
            confirmButton = {
                TextButton(onClick = {
                    title = draft.title
                    contentValue = TextFieldValue(draft.content, selection = TextRange(draft.content.length))
                    folderId = draft.folderId
                    undoStack.clear()
                    redoStack.clear()
                    pendingDraft = null
                }) { Text("恢复草稿") }
            },
            dismissButton = {
                TextButton(onClick = {
                    draftStore.clear()
                    pendingDraft = null
                }) { Text("丢弃草稿") }
            },
        )
    }

    if (showDiscardDialog) {
        AlertDialog(
            onDismissRequest = { showDiscardDialog = false },
            title = { Text("放弃未保存的更改？") },
            text = {
                Text(
                    if (existingId == null) "放弃后，这篇新笔记的草稿将被删除。"
                    else "返回后，本次修改将不会保存。",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showDiscardDialog = false
                    if (existingId == null) draftStore.clear()
                    onBack()
                }) { Text("放弃", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = {
                TextButton(onClick = { showDiscardDialog = false }) { Text("继续编辑") }
            },
        )
    }
}

@Composable
private fun NoteToolbarButton(
    icon: ImageVector,
    description: String,
    palette: NotePalette,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    IconButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.size(44.dp),
    ) {
        Icon(
            icon,
            contentDescription = description,
            tint = if (enabled) palette.text else palette.muted.copy(alpha = 0.4f),
            modifier = Modifier.size(22.dp),
        )
    }
}

@Composable
private fun NoteFormatItem(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit,
) {
    DropdownMenuItem(
        text = { Text(label) },
        leadingIcon = { Icon(icon, contentDescription = null, modifier = Modifier.size(18.dp)) },
        onClick = onClick,
    )
}

@Composable
private fun NoteSettingsDialog(
    folders: List<NoteFolder>,
    folderId: String?,
    onFolderChange: (String?) -> Unit,
    encryptNote: Boolean,
    onEncryptChange: (Boolean) -> Unit,
    wasEncrypted: Boolean,
    notePassword: String,
    onPasswordChange: (String) -> Unit,
    notePasswordConfirm: String,
    onPasswordConfirmChange: (String) -> Unit,
    onShare: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("笔记设置") },
        text = {
            Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                Text(
                    "文件夹",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(6.dp))
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FilterChip(
                        selected = folderId == null,
                        onClick = { onFolderChange(null) },
                        label = { Text("未分类") },
                    )
                    folders.forEach { folder ->
                        FilterChip(
                            selected = folderId == folder.id,
                            onClick = { onFolderChange(folder.id) },
                            label = { Text(folder.name) },
                        )
                    }
                }
                if (folders.isEmpty()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        "暂无文件夹，可在笔记列表的「管理文件夹」中创建",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Spacer(Modifier.height(14.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        Icons.Filled.Lock,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.width(8.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            "加密正文",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            if (wasEncrypted) "已加密，保存时沿用原密码；关闭将取消加密"
                            else "密码不会保存，忘记后无法找回",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(
                        checked = encryptNote,
                        onCheckedChange = onEncryptChange,
                    )
                }
                if (encryptNote && !wasEncrypted) {
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = notePassword,
                        onValueChange = onPasswordChange,
                        label = { Text("设置密码（至少 4 位）") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        isError = notePassword.isNotEmpty() && notePassword.length < 4,
                        supportingText = if (notePassword.isNotEmpty() && notePassword.length < 4) {
                            { Text("密码至少 4 位") }
                        } else null,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(4.dp))
                    OutlinedTextField(
                        value = notePasswordConfirm,
                        onValueChange = onPasswordConfirmChange,
                        label = { Text("确认密码") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        isError = notePasswordConfirm.isNotEmpty() && notePasswordConfirm != notePassword,
                        supportingText = if (notePasswordConfirm.isNotEmpty() && notePasswordConfirm != notePassword) {
                            { Text("两次输入的密码不一致") }
                        } else null,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Spacer(Modifier.height(12.dp))
                HorizontalDivider()
                Spacer(Modifier.height(4.dp))
                TextButton(onClick = onShare) {
                    Icon(Icons.Filled.Share, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("导出为 Markdown")
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("完成") }
        },
    )
}

private fun queryImageDisplayName(context: Context, uri: Uri): String? {
    return runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }.getOrNull()
}

@Composable
private fun FolderManagerDialog(
    api: JtApi,
    initial: List<NoteFolder>,
    onDismiss: () -> Unit,
    onChanged: (List<NoteFolder>) -> Unit,
    onUnauthorized: () -> Unit,
) {
    var folders by remember { mutableStateOf(initial) }
    var newName by remember { mutableStateOf("") }
    var editingId by remember { mutableStateOf<String?>(null) }
    var editingName by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun refresh() {
        scope.launch {
            try {
                val latest = api.noteFolders()
                folders = latest
                onChanged(latest)
                error = null
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "加载文件夹失败"
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("管理文件夹") },
        text = {
            Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = newName,
                        onValueChange = { newName = it; error = null },
                        label = { Text("新文件夹") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(6.dp))
                    Button(
                        enabled = !busy && newName.isNotBlank(),
                        onClick = {
                            busy = true
                            scope.launch {
                                try {
                                    api.createFolder(newName)
                                    newName = ""
                                    refresh()
                                } catch (e: UnauthorizedException) {
                                    onUnauthorized()
                                } catch (e: Throwable) {
                                    error = e.message ?: "创建失败"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                    ) { Text("新建") }
                }
                if (error != null) {
                    Spacer(Modifier.height(6.dp))
                    StatusBanner(message = error ?: "", isError = true)
                }
                Spacer(Modifier.height(8.dp))
                if (folders.isEmpty()) {
                    Text(
                        "暂无文件夹，可在上方输入名称后新建",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                folders.forEach { folder ->
                    if (editingId == folder.id) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            OutlinedTextField(
                                value = editingName,
                                onValueChange = { editingName = it },
                                singleLine = true,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(
                                enabled = editingName.isNotBlank() && !busy,
                                onClick = {
                                    busy = true
                                    scope.launch {
                                        try {
                                            api.updateFolder(folder.id, editingName)
                                            editingId = null
                                            refresh()
                                        } catch (e: UnauthorizedException) {
                                            onUnauthorized()
                                        } catch (e: Throwable) {
                                            error = e.message ?: "保存失败"
                                        } finally {
                                            busy = false
                                        }
                                    }
                                },
                            ) { Text("保存") }
                            TextButton(onClick = { editingId = null }) { Text("取消") }
                        }
                    } else {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                folder.name,
                                modifier = Modifier.weight(1f),
                                style = MaterialTheme.typography.bodyMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            TextButton(onClick = { editingId = folder.id; editingName = folder.name }) { Text("重命名") }
                            TextButton(
                                enabled = !busy,
                                onClick = {
                                    busy = true
                                    scope.launch {
                                        try {
                                            api.deleteFolder(folder.id)
                                            refresh()
                                        } catch (e: UnauthorizedException) {
                                            onUnauthorized()
                                        } catch (e: Throwable) {
                                            error = e.message ?: "删除失败"
                                        } finally {
                                            busy = false
                                        }
                                    }
                                },
                            ) { Text("删除", color = MaterialTheme.colorScheme.error) }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("完成") } },
    )
}

private fun formatFileSize(size: Long): String = when {
    size >= 1024 * 1024 -> "%.1f MB".format(size / 1024.0 / 1024.0)
    size >= 1024 -> "%.1f KB".format(size / 1024.0)
    else -> "$size B"
}

private val NOTE_DATE_REGEX = Regex("""(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?""")

private fun formatNoteDate(value: String?): String {
    val raw = value?.trim().orEmpty()
    if (raw.isEmpty()) return ""
    val match = NOTE_DATE_REGEX.find(raw) ?: return raw.take(10)
    val year = match.groupValues[1]
    val month = match.groupValues[2].toIntOrNull()?.toString() ?: match.groupValues[2]
    val day = match.groupValues[3].toIntOrNull()?.toString() ?: match.groupValues[3]
    return "$year/$month/$day"
}

private fun noteDateTimeText(value: String?): String {
    val raw = value?.trim().orEmpty()
    if (raw.isEmpty()) return ""
    val match = NOTE_DATE_REGEX.find(raw) ?: return raw.take(16)
    val year = match.groupValues[1]
    val month = match.groupValues[2].toIntOrNull()?.toString() ?: match.groupValues[2]
    val day = match.groupValues[3].toIntOrNull()?.toString() ?: match.groupValues[3]
    val hour = match.groupValues[4]
    val minute = match.groupValues[5]
    return if (hour.isNotEmpty()) {
        "$year/$month/$day ${hour.padStart(2, '0')}:${minute.padStart(2, '0')}"
    } else {
        "$year/$month/$day"
    }
}

private fun noteListPreview(content: String?): String {
    if (content.isNullOrBlank()) return ""
    return content
        .replace(Regex("!\\[([^\\]]*)]\\([^)]*\\)"), "$1")
        .replace(Regex("\\[([^\\]]*)]\\([^)]*\\)"), "$1")
        .replace(Regex("```[\\s\\S]*?```"), " ")
        .replace(Regex("[#>*`~]"), " ")
        .replace(Regex("(?m)^\\s*(?:[-+]|\\d+[.)])\\s+"), "")
        .replace(Regex("\\s+"), " ")
        .trim()
}

private fun noteHasLink(content: String): Boolean {
    return content.contains("http://") ||
        content.contains("https://") ||
        Regex("\\[[^\\]]*]\\([^)]+\\)").containsMatchIn(content)
}

private fun extractNoteImagePaths(content: String): List<String> {
    val regex = Regex("!\\[[^\\]]*\\]\\(([^)]+)\\)")
    return regex.findAll(content)
        .map { it.groupValues[1].trim() }
        .filter { it.startsWith("/file/") || it.startsWith("/api/") || it.startsWith("http://") || it.startsWith("https://") }
        .distinct()
        .toList()
}

@Composable
private fun NotePreviewImage(api: JtApi, path: String, onUnauthorized: () -> Unit) {
    var bitmap by remember(path) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    var failed by remember(path) { mutableStateOf(false) }
    LaunchedEffect(path) {
        try {
            val bytes = api.fetchImageBytes(path)
            val decoded = bytes?.let {
                withContext(Dispatchers.Default) {
                    runCatching { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() }.getOrNull()
                }
            }
            if (decoded == null) failed = true else bitmap = decoded
        } catch (e: UnauthorizedException) {
            onUnauthorized()
        } catch (e: Throwable) {
            failed = true
        }
    }
    val image = bitmap
    if (image != null) {
        Image(
            bitmap = image,
            contentDescription = "笔记插图",
            contentScale = ContentScale.FillWidth,
            modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
        )
    } else if (failed) {
        Text(
            "图片加载失败：$path",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.error,
        )
    }
}
