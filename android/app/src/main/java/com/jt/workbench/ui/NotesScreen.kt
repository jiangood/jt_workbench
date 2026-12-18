package com.jt.workbench.ui

import android.content.Intent
import android.graphics.BitmapFactory
import android.webkit.MimeTypeMap
import android.widget.TextView
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Restore
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Share
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.jt.workbench.data.Attachment
import androidx.compose.ui.viewinterop.AndroidView
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.NoteFolder
import com.jt.workbench.data.NoteItem
import com.jt.workbench.data.UnauthorizedException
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
fun NotesScreen(api: JtApi, onUnauthorized: () -> Unit) {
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
    var pendingDelete by remember { mutableStateOf<NoteItem?>(null) }
    val scope = rememberCoroutineScope()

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

    LaunchedEffect(view, refreshKey, keyword, selectedFolder) {
        if (keyword.isNotBlank()) delay(300)
        load()
    }

    val editorSeed = editing
    if (editorSeed != null) {
        BackHandler { editing = null }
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
                placeholder = { Text("搜索笔记") },
                leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            )
            IconButton(onClick = { refreshKey++ }) {
                Icon(Icons.Filled.Refresh, contentDescription = "刷新")
            }
            Button(onClick = { editing = NoteEditorSeed(null) }) {
                Icon(Icons.Filled.Add, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text("新建")
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp).horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            NoteView.entries.forEach { item ->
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
                FilterChip(
                    selected = selectedFolder == null,
                    onClick = { selectedFolder = null },
                    label = { Text("全部文件夹") },
                )
                FilterChip(
                    selected = selectedFolder == "none",
                    onClick = { selectedFolder = "none" },
                    label = { Text("未分类") },
                )
                folders.forEach { folder ->
                    FilterChip(
                        selected = selectedFolder == folder.id,
                        onClick = { selectedFolder = folder.id },
                        label = { Text(folder.name) },
                    )
                }
                TextButton(onClick = { manageFolders = true }) { Text("管理文件夹") }
            }
        }

        if (error != null) {
            Text(error ?: "", color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(vertical = 6.dp))
        }
        if (loading && notes.isEmpty()) {
            Box(modifier = Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("加载中…", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else if (notes.isEmpty() && !loading) {
            Box(modifier = Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                Text(
                    if (view == NoteView.TRASH) "回收站为空" else "暂无笔记",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        androidx.compose.foundation.lazy.LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 16.dp),
        ) {
            items(notes.size, key = { notes[it].id }) { index ->
                val note = notes[index]
                Card(
                    modifier = Modifier.fillMaxWidth().clickable {
                        if (view == NoteView.TRASH) {
                            scope.launch {
                                try {
                                    api.restoreNote(note.id)
                                    refreshKey++
                                } catch (e: UnauthorizedException) {
                                    onUnauthorized()
                                } catch (e: Throwable) {
                                    error = e.message
                                }
                            }
                        } else if (note.encrypted) {
                            unlockTarget = note
                        } else {
                            editing = NoteEditorSeed(note = note)
                        }
                    }
                ) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                text = note.title,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.weight(1f),
                            )
                            if (note.encrypted) {
                                Text("加密", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                                Spacer(Modifier.width(6.dp))
                            }
                            if (note.starred && view != NoteView.TRASH) {
                                Icon(
                                    Icons.Filled.Star,
                                    contentDescription = "已加星",
                                    tint = MaterialTheme.colorScheme.primary,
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
                            )
                        }
                        Spacer(Modifier.height(6.dp))
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            val meta = buildString {
                                if (!note.folderName.isNullOrBlank()) append("${note.folderName} · ")
                                append(note.updateTime?.take(16)?.replace('T', ' ') ?: "")
                            }
                            Text(
                                meta,
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.weight(1f),
                            )
                            if (view == NoteView.TRASH) {
                                IconButton(onClick = {
                                    scope.launch {
                                        try {
                                            api.restoreNote(note.id)
                                            refreshKey++
                                        } catch (e: UnauthorizedException) {
                                            onUnauthorized()
                                        } catch (e: Throwable) {
                                            error = e.message
                                        }
                                    }
                                }) {
                                    Icon(Icons.Filled.Restore, contentDescription = "恢复")
                                }
                                IconButton(onClick = { pendingDelete = note }) {
                                    Icon(Icons.Filled.Delete, contentDescription = "彻底删除")
                                }
                            } else {
                                IconButton(onClick = {
                                    scope.launch {
                                        try {
                                            api.starNote(note.id, !note.starred)
                                            refreshKey++
                                        } catch (e: UnauthorizedException) {
                                            onUnauthorized()
                                        } catch (e: Throwable) {
                                            error = e.message
                                        }
                                    }
                                }) {
                                    Icon(
                                        if (note.starred) Icons.Filled.Star else Icons.Outlined.StarBorder,
                                        contentDescription = "加星",
                                    )
                                }
                                IconButton(onClick = {
                                    scope.launch {
                                        try {
                                            api.deleteNote(note.id)
                                            refreshKey++
                                        } catch (e: UnauthorizedException) {
                                            onUnauthorized()
                                        } catch (e: Throwable) {
                                            error = e.message
                                        }
                                    }
                                }) {
                                    Icon(Icons.Filled.Delete, contentDescription = "删除")
                                }
                            }
                        }
                    }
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
                    Text(target.title, style = MaterialTheme.typography.bodyMedium)
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it; unlockError = null },
                        label = { Text("笔记密码") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                    )
                    if (unlockError != null) {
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
                                    unlockError = "密码不正确"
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
                ) { Text("解锁") }
            },
            dismissButton = { TextButton(onClick = { unlockTarget = null }, enabled = !busy) { Text("取消") } },
        )
    }

    val deleteTarget = pendingDelete
    if (deleteTarget != null) {
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text("彻底删除") },
            text = { Text("确定彻底删除「${deleteTarget.title}」？此操作不可恢复。") },
            confirmButton = {
                TextButton(onClick = {
                    scope.launch {
                        try {
                            api.purgeNote(deleteTarget.id)
                            pendingDelete = null
                            refreshKey++
                        } catch (e: UnauthorizedException) {
                            onUnauthorized()
                        } catch (e: Throwable) {
                            error = e.message
                        }
                    }
                }) { Text("删除", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { pendingDelete = null }) { Text("取消") } },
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

data class NoteEditorSeed(
    val note: NoteItem? = null,
    val encrypted: Boolean = false,
    val password: String? = null,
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
    var title by remember(seed.note?.id) { mutableStateOf(seed.note?.title ?: "") }
    var content by remember(seed.note?.id) { mutableStateOf(seed.note?.content ?: "") }
    var folderId by remember(seed.note?.id) { mutableStateOf(seed.note?.folderId) }
    var folders by remember { mutableStateOf<List<NoteFolder>>(emptyList()) }
    var encryptNote by remember(seed.note?.id) { mutableStateOf(seed.encrypted || (seed.note?.encrypted ?: false)) }
    var notePassword by remember(seed.note?.id) { mutableStateOf(seed.password ?: "") }
    var attachments by remember(seed.note?.id) { mutableStateOf(seed.note?.attachments ?: emptyList()) }
    var openingAttachment by remember { mutableStateOf<String?>(null) }
    var preview by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var uploading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val wasEncrypted = seed.encrypted || (seed.note?.encrypted ?: false)
    val existingId = seed.note?.id

    val markwon = remember(context) {
        Markwon.builder(context)
            .usePlugin(TablePlugin.create(context))
            .usePlugin(StrikethroughPlugin.create())
            .build()
    }

    LaunchedEffect(Unit) {
        try {
            folders = api.noteFolders()
        } catch (_: Throwable) {
        }
    }

    LaunchedEffect(existingId) {
        if (existingId != null) {
            runCatching {
                val info = api.noteInfo(existingId)
                if (info != null) {
                    if (info.attachments.isNotEmpty()) attachments = info.attachments
                    if (!info.encrypted && content.isBlank()) content = info.content ?: ""
                }
            }
        }
    }

    fun openAttachment(attachment: Attachment) {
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

    val imagePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            uploading = true
            error = null
            try {
                val resolver = context.contentResolver
                val bytes = resolver.openInputStream(uri)?.use { it.readBytes() } ?: throw ApiException("读取图片失败")
                val mime = resolver.getType(uri) ?: "image/*"
                val ext = when {
                    mime.contains("png") -> ".png"
                    mime.contains("webp") -> ".webp"
                    else -> ".jpg"
                }
                val objectName = api.uploadImage("note-image$ext", mime, bytes)
                content = if (content.isBlank()) "![](/file/$objectName)" else content.trimEnd() + "\n\n![](/file/$objectName)\n"
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "图片上传失败"
            } finally {
                uploading = false
            }
        }
    }

    Column(modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
            }
            Text(
                if (seed.note?.id == null) "新建笔记" else "编辑笔记",
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = {
                val shareText = "# ${title.ifBlank { "无标题笔记" }}\n\n$content"
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, title.ifBlank { "无标题笔记" })
                    putExtra(Intent.EXTRA_TEXT, shareText)
                }
                runCatching { context.startActivity(Intent.createChooser(intent, "导出 Markdown")) }
            }) {
                Icon(Icons.Filled.Share, contentDescription = "导出 Markdown")
            }
            TextButton(onClick = { preview = !preview }) { Text(if (preview) "编辑" else "预览") }
        }
        OutlinedTextField(
            value = title,
            onValueChange = { title = it },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true,
            placeholder = { Text("标题") },
        )
        Spacer(Modifier.height(6.dp))
        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            FilterChip(selected = folderId == null, onClick = { folderId = null }, label = { Text("未分类") })
            folders.forEach { folder ->
                FilterChip(
                    selected = folderId == folder.id,
                    onClick = { folderId = folder.id },
                    label = { Text(folder.name) },
                )
            }
            TextButton(onClick = { imagePicker.launch("image/*") }, enabled = !uploading) {
                Icon(Icons.Filled.Image, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text(if (uploading) "上传中…" else "插入图片")
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            FilterChip(
                selected = encryptNote,
                onClick = { encryptNote = !encryptNote; error = null },
                label = { Text("加密笔记") },
            )
            if (encryptNote && wasEncrypted) {
                Text(
                    "使用原密码加密，保存需原密码",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else if (encryptNote) {
                OutlinedTextField(
                    value = notePassword,
                    onValueChange = { notePassword = it; error = null },
                    label = { Text("设置密码（至少 4 位）") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.width(210.dp),
                )
            }
        }
        if (attachments.isNotEmpty()) {
            Column(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                Text(
                    "附件 ${attachments.size}",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                attachments.forEach { attachment ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            attachment.name,
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        attachment.size?.let { size ->
                            Text(
                                formatFileSize(size),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Spacer(Modifier.width(6.dp))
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
        }
        if (error != null) {
            Text(error ?: "", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        Spacer(Modifier.height(4.dp))
        if (preview) {
            val imagePaths = remember(content) { extractNoteImagePaths(content) }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(bottom = 12.dp)
            ) {
                Column {
                    AndroidView(
                        factory = { ctx ->
                            TextView(ctx).apply {
                                textSize = 16f
                                setTextIsSelectable(true)
                            }
                        },
                        update = { textView ->
                            markwon.setMarkdown(textView, content)
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    imagePaths.forEach { path ->
                        NotePreviewImage(api = api, path = path, onUnauthorized = onUnauthorized)
                    }
                }
            }
        } else {
            OutlinedTextField(
                value = content,
                onValueChange = { content = it },
                modifier = Modifier.fillMaxWidth().weight(1f),
                placeholder = { Text("Markdown 正文…") },
                enabled = !uploading,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
            horizontalArrangement = Arrangement.End,
        ) {
            Button(
                enabled = !saving && !uploading,
                onClick = {
                    if (encryptNote && !wasEncrypted && notePassword.trim().length < 4) {
                        error = "加密密码至少 4 位"
                        return@Button
                    }
                    val savePassword = when {
                        !encryptNote && !wasEncrypted -> null
                        wasEncrypted -> seed.password ?: notePassword
                        else -> notePassword
                    }
                    saving = true
                    error = null
                    scope.launch {
                        try {
                            api.saveNote(
                                id = existingId,
                                title = title,
                                content = content,
                                folderId = folderId,
                                encrypted = encryptNote,
                                password = savePassword,
                            )
                            onSaved()
                        } catch (e: UnauthorizedException) {
                            onUnauthorized()
                        } catch (e: Throwable) {
                            error = e.message ?: "保存失败"
                        } finally {
                            saving = false
                        }
                    }
                },
            ) {
                Text(if (saving) "保存中…" else "保存")
            }
        }
    }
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
                    Text(error ?: "", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
                Spacer(Modifier.height(8.dp))
                if (folders.isEmpty()) {
                    Text("暂无文件夹", color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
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
                                enabled = editingName.isNotBlank(),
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
                            Text(folder.name, modifier = Modifier.weight(1f))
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
            contentDescription = null,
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
