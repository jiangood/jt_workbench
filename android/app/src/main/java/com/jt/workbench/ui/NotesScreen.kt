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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.FormatListBulleted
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
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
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

private enum class NoteView(val label: String) {
    ALL("全部"),
    STARRED("加星"),
    TRASH("回收站"),
}

@Composable
fun NotesScreen(
    api: JtApi,
    onUnauthorized: () -> Unit,
    onEditorOpenChange: (Boolean) -> Unit = {},
) {
    var view by remember { mutableStateOf(NoteView.ALL) }
    var keyword by remember { mutableStateOf("") }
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

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "笔记") {
            IconButton(onClick = { refreshKey++ }, enabled = !loading) {
                Icon(Icons.Filled.Refresh, contentDescription = "刷新笔记")
            }
        }
        OutlinedTextField(
            value = keyword,
            onValueChange = { keyword = it },
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            singleLine = true,
            shape = RoundedCornerShape(14.dp),
            placeholder = { Text("搜索笔记标题或内容") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            trailingIcon = {
                if (keyword.isNotBlank()) {
                    IconButton(onClick = { keyword = "" }) {
                        Icon(Icons.Filled.Close, contentDescription = "清空搜索")
                    }
                }
            },
        )

        LazyRow(
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(NoteView.entries) { item ->
                FilterChip(
                    selected = view == item,
                    onClick = {
                        view = item
                        if (item != NoteView.ALL) selectedFolder = null
                    },
                    label = { Text(item.label) },
                )
            }
            if (view == NoteView.ALL) {
                item {
                    FilterChip(
                        selected = selectedFolder == null,
                        onClick = { selectedFolder = null },
                        label = { Text("全部文件夹") },
                    )
                }
                item {
                    FilterChip(
                        selected = selectedFolder == "none",
                        onClick = { selectedFolder = "none" },
                        label = { Text("未分类") },
                    )
                }
                items(folders, key = { it.id }) { folder ->
                    FilterChip(
                        selected = selectedFolder == folder.id,
                        onClick = { selectedFolder = folder.id },
                        label = { Text(folder.name) },
                    )
                }
                item {
                    AssistChip(
                        onClick = { manageFolders = true },
                        label = { Text("管理文件夹") },
                        leadingIcon = {
                            Icon(Icons.Outlined.Folder, contentDescription = null, modifier = Modifier.size(18.dp))
                        },
                    )
                }
            }
        }

        Box(modifier = Modifier.fillMaxSize()) {
            Column(modifier = Modifier.fillMaxSize()) {
                if (error != null) {
                    StatusBanner(
                        message = error ?: "",
                        isError = true,
                        actionLabel = "重试",
                        onAction = { refreshKey++ },
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                    )
                }
                when {
                    loading && notes.isEmpty() -> LoadingState("正在加载笔记…")
                    notes.isEmpty() && !loading -> {
                        if (view == NoteView.TRASH) {
                            EmptyState(
                                icon = Icons.Outlined.DeleteOutline,
                                title = "回收站为空",
                                description = "删除的笔记会先移到这里，可随时恢复",
                            )
                        } else if (keyword.isNotBlank()) {
                            EmptyState(
                                icon = Icons.Outlined.SearchOff,
                                title = "没有找到匹配的笔记",
                                description = "换个关键词试试，或清空搜索条件",
                                actionLabel = "清空搜索",
                                onAction = { keyword = "" },
                            )
                        } else {
                            EmptyState(
                                icon = Icons.Filled.EditNote,
                                title = if (view == NoteView.STARRED) "还没有加星笔记" else "还没有笔记",
                                description = if (view == NoteView.STARRED) "在笔记的更多菜单中选择「加星」即可收藏到这里" else "记录下此刻的想法，随时可以回来修改",
                                actionLabel = if (view == NoteView.ALL) "新建笔记" else null,
                                onAction = { openNewNote() },
                            )
                        }
                    }
                    else -> LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        contentPadding = PaddingValues(
                            start = 16.dp,
                            end = 16.dp,
                            top = 2.dp,
                            bottom = if (view == NoteView.TRASH) 16.dp else 96.dp,
                        ),
                    ) {
                        items(notes, key = { it.id }) { note ->
                            NoteCard(
                                note = note,
                                trash = view == NoteView.TRASH,
                                onClick = {
                                    if (view == NoteView.TRASH) return@NoteCard
                                    if (note.encrypted) unlockTarget = note
                                    else editing = NoteEditorSeed(note = note)
                                },
                                onToggleStar = { toggleStar(note) },
                                onRequestTrash = { pendingTrash = note },
                                onRestore = {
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
                                onRequestPurge = { pendingPurge = note },
                            )
                        }
                    }
                }
            }
            if (view != NoteView.TRASH) {
                ExtendedFloatingActionButton(
                    onClick = { openNewNote() },
                    icon = { Icon(Icons.Filled.Add, contentDescription = null) },
                    text = { Text("新建") },
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(16.dp),
                )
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
private fun NoteCard(
    note: NoteItem,
    trash: Boolean,
    onClick: () -> Unit,
    onToggleStar: () -> Unit,
    onRequestTrash: () -> Unit,
    onRestore: () -> Unit,
    onRequestPurge: () -> Unit,
) {
    var menuOpen by remember(note.id) { mutableStateOf(false) }
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = !trash, onClick = onClick),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
    ) {
        Column(modifier = Modifier.padding(start = 14.dp, end = 4.dp, top = 10.dp, bottom = 10.dp)) {
            Row(verticalAlignment = Alignment.Top) {
                Column(modifier = Modifier.weight(1f).padding(top = 4.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = note.title.ifBlank { "无标题笔记" },
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (note.encrypted) {
                            Spacer(Modifier.width(6.dp))
                            Icon(
                                Icons.Filled.Lock,
                                contentDescription = "已加密",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                        if (note.starred && !trash) {
                            Spacer(Modifier.width(4.dp))
                            Icon(
                                Icons.Filled.Star,
                                contentDescription = "已加星",
                                tint = MaterialTheme.colorScheme.tertiary,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                    val preview = note.content?.replace('\n', ' ')?.take(120)
                    if (!preview.isNullOrBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            preview,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Spacer(Modifier.height(6.dp))
                    val meta = buildString {
                        append(note.folderName?.takeIf { it.isNotBlank() } ?: "未分类")
                        note.updateTime?.takeIf { it.isNotBlank() }?.let { append(" · ${it.take(16).replace('T', ' ')}") }
                    }
                    Text(
                        meta,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (!trash) {
                    Box {
                        IconButton(onClick = { menuOpen = true }) {
                            Icon(Icons.Filled.MoreVert, contentDescription = "笔记操作")
                        }
                        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                            DropdownMenuItem(
                                text = { Text(if (note.starred) "取消加星" else "加星") },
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
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 4.dp, end = 8.dp),
                    horizontalArrangement = Arrangement.End,
                ) {
                    TextButton(onClick = onRestore) {
                        Icon(Icons.Filled.Restore, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("恢复")
                    }
                    TextButton(onClick = onRequestPurge) {
                        Icon(
                            Icons.Filled.Delete,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.error,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text("彻底删除", color = MaterialTheme.colorScheme.error)
                    }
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
    val focusManager = LocalFocusManager.current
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
    var pendingDraft by remember(existingId) {
        mutableStateOf<NoteDraft?>(if (existingId == null) draftStore.load() else null)
    }
    val scope = rememberCoroutineScope()
    val titleFocus = remember { FocusRequester() }
    val contentFocus = remember { FocusRequester() }

    val currentContent = contentValue.text
    val dirty = title != initialTitle ||
        currentContent != initialContent ||
        folderId != initialFolderId ||
        encryptNote != wasEncrypted
    val canSave = !saving && !uploading && (existingId != null || title.isNotBlank() || currentContent.isNotBlank())
    val statusText = when {
        saving -> "保存中…"
        uploading -> uploadProgress ?: "正在上传图片…"
        existingId == null && !dirty -> "新笔记"
        dirty -> "未保存"
        else -> "已保存"
    }

    val markwon = remember(context) {
        Markwon.builder(context)
            .usePlugin(TablePlugin.create(context))
            .usePlugin(StrikethroughPlugin.create())
            .build()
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

    fun applyEdit(edit: MarkdownEdit) {
        contentValue = markdownEditValue(edit)
        contentFocus.requestFocus()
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
        scope.launch {
            openingAttachment = attachment.objectName
            error = null
            try {
                val safeName = attachment.name.map { ch ->
                    if (ch.code < 128 && ch != '"' && ch != '\\' && ch != '/') ch else '_'
                }.joinToString("").ifBlank { "attachment.bin" }
                val dir = File(context.cacheDir, "preview").apply { mkdirs() }
                val target = File(dir, "${attachment.objectName.hashCode()}_$safeName")
                val file = api.downloadObject(attachment.objectName, target)
                val ext = safeName.substringAfterLast('.', "").lowercase()
                val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
                val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
                val intent = Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                context.startActivity(Intent.createChooser(intent, "打开附件"))
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "下载附件失败"
            } finally {
                openingAttachment = null
            }
        }
    }

    val imagePicker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(9),
    ) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            uploading = true
            error = null
            try {
                uris.forEachIndexed { index, uri ->
                    uploadProgress = if (uris.size > 1) "上传图片 ${index + 1}/${uris.size}…" else "上传图片…"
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
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "图片上传失败"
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
            .imePadding(),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, top = 2.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = { requestBack() }, enabled = !saving) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回笔记列表")
            }
            Column(modifier = Modifier.weight(1f).padding(start = 2.dp)) {
                Text(
                    if (existingId == null) "新建笔记" else "编辑笔记",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    statusText,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (dirty && !saving) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            IconButton(
                onClick = {
                    focusManager.clearFocus()
                    preview = !preview
                },
                enabled = !saving,
            ) {
                Icon(
                    if (preview) Icons.Filled.Edit else Icons.Filled.Visibility,
                    contentDescription = if (preview) "编辑" else "预览",
                )
            }
            IconButton(onClick = { settingsOpen = true }, enabled = !saving) {
                Icon(Icons.Filled.Settings, contentDescription = "笔记设置")
            }
            Button(
                enabled = canSave,
                onClick = { saveNote() },
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                modifier = Modifier.height(40.dp),
            ) {
                Text(if (saving) "保存中…" else "保存")
            }
        }

        if (error != null) {
            StatusBanner(
                message = error ?: "",
                isError = true,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
            )
        }

        OutlinedTextField(
            value = title,
            onValueChange = { title = it; error = null },
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp)
                .focusRequester(titleFocus),
            singleLine = true,
            textStyle = MaterialTheme.typography.titleMedium,
            shape = RoundedCornerShape(12.dp),
            placeholder = { Text("标题（可选）") },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            keyboardActions = KeyboardActions(onNext = { contentFocus.requestFocus() }),
            enabled = !saving,
        )

        val folderLabel = folders.firstOrNull { it.id == folderId }?.name ?: "未分类"
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(enabled = !saving) { settingsOpen = true }
                .padding(horizontal = 14.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                Icons.Outlined.Folder,
                contentDescription = null,
                modifier = Modifier.size(15.dp),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.width(4.dp))
            Text(
                folderLabel,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (encryptNote) {
                Spacer(Modifier.width(10.dp))
                Icon(
                    Icons.Filled.Lock,
                    contentDescription = null,
                    modifier = Modifier.size(14.dp),
                    tint = MaterialTheme.colorScheme.tertiary,
                )
                Spacer(Modifier.width(2.dp))
                Text(
                    "已加密",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.tertiary,
                )
            }
            if (attachments.isNotEmpty()) {
                Spacer(Modifier.width(10.dp))
                Icon(
                    Icons.Filled.AttachFile,
                    contentDescription = null,
                    modifier = Modifier.size(14.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.width(2.dp))
                Text(
                    "附件 ${attachments.size}",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .clickable { attachmentsOpen = true }
                        .padding(horizontal = 2.dp, vertical = 2.dp),
                )
            }
            Spacer(Modifier.weight(1f))
            if (foldersLoaded) {
                Icon(
                    Icons.Filled.Settings,
                    contentDescription = "笔记设置",
                    modifier = Modifier.size(15.dp),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        if (preview) {
            val previewText = currentContent
            val imagePaths = remember(previewText) { extractNoteImagePaths(previewText) }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 12.dp),
            ) {
                if (previewText.isBlank()) {
                    Text(
                        "暂无内容",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    Column {
                        AndroidView(
                            factory = { ctx ->
                                TextView(ctx).apply {
                                    textSize = 16f
                                    setTextIsSelectable(true)
                                }
                            },
                            update = { textView ->
                                markwon.setMarkdown(textView, previewText)
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )
                        imagePaths.forEach { path ->
                            NotePreviewImage(api = api, path = path, onUnauthorized = onUnauthorized)
                        }
                    }
                }
            }
        } else {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                MarkdownTool(Icons.Filled.Title, "标题", enabled = !saving) { prefixLines("# ", "标题") }
                MarkdownTool(Icons.Filled.FormatBold, "粗体", enabled = !saving) { wrapSelection("**", "**", "粗体文字") }
                MarkdownTool(Icons.Filled.FormatItalic, "斜体", enabled = !saving) { wrapSelection("*", "*", "斜体文字") }
                MarkdownTool(Icons.Filled.StrikethroughS, "删除线", enabled = !saving) { wrapSelection("~~", "~~", "删除线文字") }
                MarkdownTool(Icons.AutoMirrored.Filled.FormatListBulleted, "无序列表", enabled = !saving) { prefixLines("- ", "列表项") }
                MarkdownTool(Icons.Filled.FormatListNumbered, "有序列表", enabled = !saving) { prefixLines("1. ", "列表项") }
                MarkdownTool(Icons.Filled.CheckBox, "待办", enabled = !saving) { prefixLines("- [ ] ", "待办事项") }
                MarkdownTool(Icons.Filled.FormatQuote, "引用", enabled = !saving) { prefixLines("> ", "引用内容") }
                MarkdownTool(Icons.Filled.Code, "行内代码", enabled = !saving) { wrapSelection("`", "`", "code") }
                MarkdownTool(Icons.Filled.Link, "链接", enabled = !saving) { wrapSelection("[", "](https://)", "链接文字") }
                MarkdownTool(Icons.Filled.Image, "插入图片", enabled = !uploading && !saving) {
                    imagePicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                }
                if (uploading) {
                    Row(
                        modifier = Modifier.padding(start = 4.dp, end = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                        Spacer(Modifier.width(6.dp))
                        Text(
                            uploadProgress ?: "上传中…",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
            OutlinedTextField(
                value = contentValue,
                onValueChange = { contentValue = it; error = null },
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .padding(start = 12.dp, end = 12.dp, bottom = 6.dp)
                    .focusRequester(contentFocus),
                shape = RoundedCornerShape(12.dp),
                placeholder = { Text("开始记录…（支持 Markdown）") },
                enabled = !saving,
                textStyle = MaterialTheme.typography.bodyMedium,
            )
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
private fun MarkdownTool(
    icon: ImageVector,
    description: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    IconButton(
        onClick = onClick,
        enabled = enabled,
        modifier = Modifier.size(40.dp),
    ) {
        Icon(icon, contentDescription = description, modifier = Modifier.size(20.dp))
    }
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
