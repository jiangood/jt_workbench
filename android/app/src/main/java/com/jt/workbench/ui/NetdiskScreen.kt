package com.jt.workbench.ui

import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.NetdiskItem
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

private fun netdiskParent(path: String): String {
    val idx = path.lastIndexOf('/')
    return if (idx < 0) "" else path.substring(0, idx)
}

private fun formatNetdiskSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> String.format(Locale.ROOT, "%.1f KB", bytes / 1024.0)
    bytes < 1024L * 1024 * 1024 -> String.format(Locale.ROOT, "%.1f MB", bytes / 1024.0 / 1024.0)
    else -> String.format(Locale.ROOT, "%.2f GB", bytes / 1024.0 / 1024.0 / 1024.0)
}

private enum class NetdiskSpecialKind(val folder: String, val viewLabel: String) {
    MUSIC("音乐", "音乐视图"),
    BOOKS("书籍", "书籍视图"),
}

private fun netdiskSpecialKind(dir: String): NetdiskSpecialKind? =
    NetdiskSpecialKind.entries.firstOrNull { it.folder == dir }

private fun formatNetdiskTime(item: NetdiskItem): String {
    if (!item.updateTime.isNullOrBlank()) return item.updateTime
    val mtime = item.mtime ?: return ""
    return runCatching {
        SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date(mtime))
    }.getOrDefault("")
}

@Composable
fun NetdiskScreen(
    api: JtApi,
    canEdit: Boolean,
    canEditMusic: Boolean,
    currentDir: String,
    onCurrentDirChange: (String) -> Unit,
    onOpenBook: (BookItem) -> Unit,
    onOpenPlayer: () -> Unit,
    onUnauthorized: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val specialKind = netdiskSpecialKind(currentDir)
    var fileViewForSpecial by remember(currentDir) { mutableStateOf(false) }
    var entries by remember { mutableStateOf<List<NetdiskItem>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    var messageIsError by remember { mutableStateOf(false) }
    var refreshKey by remember { mutableStateOf(0) }
    var headerMenuOpen by remember { mutableStateOf(false) }
    var uploading by remember { mutableStateOf(false) }
    var downloadingPath by remember { mutableStateOf<String?>(null) }
    var pendingDownload by remember { mutableStateOf<NetdiskItem?>(null) }
    var newFolderOpen by remember { mutableStateOf(false) }
    var renameTarget by remember { mutableStateOf<NetdiskItem?>(null) }
    var deleteTarget by remember { mutableStateOf<NetdiskItem?>(null) }
    val requestTransferNotification = rememberTransferNotificationRequester()

    fun showMessage(text: String, isError: Boolean = false) {
        message = text
        messageIsError = isError
    }

    fun load() {
        scope.launch {
            loading = true
            error = null
            try {
                entries = api.netdiskList(currentDir)
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "加载失败"
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(currentDir, refreshKey) { load() }

    BackHandler(enabled = currentDir.isNotEmpty()) {
        onCurrentDirChange(netdiskParent(currentDir))
    }

    var uploadUrisHandler: (List<Uri>) -> Unit = {}
    val uploadPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNotEmpty()) uploadUrisHandler(uris)
    }

    val saveDownloadLauncher = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val item = pendingDownload
        pendingDownload = null
        if (uri != null && item != null) {
            if (downloadingPath != null) {
                showMessage("当前有下载任务进行中，请稍候", true)
                return@rememberLauncherForActivityResult
            }
            requestTransferNotification()
            downloadingPath = item.path
            showMessage("正在下载 ${item.name}…")
            scope.launch {
                var temp: File? = null
                TransferNotifications.start(context, TransferKind.DOWNLOAD, "正在下载网盘文件", "${item.name} 准备下载…")
                try {
                    val target = withContext(Dispatchers.IO) {
                        File.createTempFile("netdisk-", ".part", context.cacheDir).also { temp = it }
                    }
                    val result = api.downloadNetdiskToFile(item.path, target) { received, total ->
                        val pct = if (total != null && total > 0) (received * 100f / total).coerceIn(0f, 100f) else null
                        mainHandler.post {
                            val suffix = pct?.let { "${it.roundToInt()}%" } ?: formatNetdiskSize(received)
                            if (downloadingPath == item.path) showMessage("正在下载 ${item.name} $suffix")
                            TransferNotifications.update(context, TransferKind.DOWNLOAD, "正在下载网盘文件", "${item.name} $suffix", pct)
                        }
                    }
                    withContext(Dispatchers.IO) {
                        context.contentResolver.openOutputStream(uri)?.use { output ->
                            target.inputStream().use { input -> input.copyTo(output) }
                        } ?: throw ApiException("无法写入目标文件")
                    }
                    TransferNotifications.finish(context, "网盘文件下载完成", "${item.name}（${formatNetdiskSize(result)}）")
                    showMessage("已下载 ${item.name}")
                    downloadingPath = null
                } catch (e: UnauthorizedException) {
                    runCatching { temp?.delete() }
                    TransferNotifications.finish(context, "下载已中止", "登录已失效", clear = true)
                    downloadingPath = null
                    onUnauthorized()
                } catch (e: Throwable) {
                    runCatching { temp?.delete() }
                    TransferNotifications.finish(context, "下载失败", "${item.name}：${e.message ?: "未知错误"}", error = true)
                    showMessage(e.message ?: "下载失败", true)
                    downloadingPath = null
                } finally {
                    runCatching { temp?.delete() }
                }
            }
        }
    }

    fun startDownload(item: NetdiskItem) {
        if (downloadingPath != null) {
            showMessage("当前有下载任务进行中，请稍候", true)
            return
        }
        pendingDownload = item
        runCatching { saveDownloadLauncher.launch(item.name) }.onFailure {
            pendingDownload = null
            showMessage("无法打开保存位置选择", true)
        }
    }

    fun startUpload(uris: List<Uri>) {
        if (uploading) return
        requestTransferNotification()
        uploading = true
        showMessage("准备上传 ${uris.size} 个文件…")
        scope.launch {
            var finishedNotification = false
            try {
                TransferNotifications.start(context, TransferKind.UPLOAD, "正在上传到网盘", "准备上传…")
                var okCount = 0
                var failedCount = 0
                var firstError: String? = null
                val resolver = context.contentResolver
                for ((index, uri) in uris.withIndex()) {
                    val displayName = withContext(Dispatchers.IO) {
                        queryDisplayName(resolver, uri) ?: "未命名文件"
                    }
                    showMessage("正在上传 ${index + 1}/${uris.size}：$displayName")
                    TransferNotifications.update(context, TransferKind.UPLOAD, "正在上传到网盘", "${index + 1}/${uris.size} · $displayName")
                    var temp: File? = null
                    try {
                        withContext(Dispatchers.IO) {
                            val tmp = File.createTempFile("netdisk-upload-", ".part", context.cacheDir)
                            temp = tmp
                            resolver.openInputStream(uri)?.use { input ->
                                tmp.outputStream().use { output -> input.copyTo(output) }
                            } ?: throw ApiException("读取文件失败")
                        }
                        api.uploadNetdiskFile(currentDir, displayName, temp!!) { sent, total ->
                            val pct = if (total > 0) (sent * 100f / total).coerceIn(0f, 100f) else null
                            mainHandler.post {
                                val suffix = pct?.let { "${it.roundToInt()}%" } ?: formatNetdiskSize(sent)
                                showMessage("正在上传 ${index + 1}/${uris.size}：$displayName $suffix")
                                TransferNotifications.update(
                                    context,
                                    TransferKind.UPLOAD,
                                    "正在上传到网盘",
                                    "${index + 1}/${uris.size} · $displayName $suffix",
                                    pct,
                                )
                            }
                        }
                        okCount++
                    } catch (e: UnauthorizedException) {
                        showMessage("登录已失效", true)
                        TransferNotifications.finish(context, "上传已中止", "登录已失效", clear = true)
                        finishedNotification = true
                        onUnauthorized()
                        return@launch
                    } catch (e: Throwable) {
                        failedCount++
                        if (firstError == null) firstError = e.message ?: "上传失败"
                    } finally {
                        runCatching { temp?.delete() }
                    }
                }
                val summary = when {
                    okCount > 0 && failedCount > 0 -> "上传完成：成功 $okCount 个，失败 $failedCount 个${firstError?.let { "（$it）" } ?: ""}"
                    okCount > 0 -> "已上传 $okCount 个文件"
                    else -> "上传失败：${firstError ?: "未知错误"}"
                }
                showMessage(summary, failedCount > 0 && okCount == 0)
                TransferNotifications.finish(
                    context,
                    if (okCount > 0) "网盘上传完成" else "网盘上传失败",
                    summary,
                    error = okCount == 0,
                )
                finishedNotification = true
                if (okCount > 0) refreshKey++
            } catch (e: UnauthorizedException) {
                if (!finishedNotification) {
                    TransferNotifications.finish(context, "上传已中止", "登录已失效", clear = true)
                }
                onUnauthorized()
            } catch (e: Throwable) {
                showMessage("上传失败：${e.message ?: "未知错误"}", true)
                if (!finishedNotification) {
                    TransferNotifications.finish(context, "网盘上传失败", e.message ?: "未知错误", error = true)
                }
            } finally {
                uploading = false
            }
        }
    }

    uploadUrisHandler = { uris -> startUpload(uris) }

    Column(modifier = Modifier.fillMaxSize()) {
        if (specialKind != null && !fileViewForSpecial) {
            NetdiskPathRow(
                currentDir = currentDir,
                onNavigate = onCurrentDirChange,
                trailing = {
                    FilledTonalButton(
                        onClick = { fileViewForSpecial = true },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.FolderOpen, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("网盘视图")
                    }
                },
            )
            when (specialKind) {
                NetdiskSpecialKind.MUSIC -> MusicScreen(
                    api = api,
                    onUnauthorized = onUnauthorized,
                    canEdit = canEditMusic,
                    onOpenPlayer = onOpenPlayer,
                )
                NetdiskSpecialKind.BOOKS -> BooksScreen(
                    api = api,
                    onOpenBook = onOpenBook,
                    onUnauthorized = onUnauthorized,
                )
            }
        } else {
        ScreenHeader(title = "网盘") {
            if (canEdit) {
                FilledTonalButton(
                    onClick = {
                        if (!uploading) uploadPicker.launch(arrayOf("*/*"))
                    },
                    enabled = !uploading,
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Icon(Icons.Filled.UploadFile, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(if (uploading) "上传中…" else "上传")
                }
            }
            Box {
                IconButton(onClick = { headerMenuOpen = true }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多操作")
                }
                DropdownMenu(expanded = headerMenuOpen, onDismissRequest = { headerMenuOpen = false }) {
                    if (canEdit) {
                        DropdownMenuItem(
                            text = { Text("新建文件夹") },
                            leadingIcon = { Icon(Icons.Filled.Folder, contentDescription = null) },
                            onClick = {
                                headerMenuOpen = false
                                newFolderOpen = true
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
            if (specialKind != null) {
                FilledTonalButton(
                    onClick = { fileViewForSpecial = !fileViewForSpecial },
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                ) {
                    Icon(Icons.Outlined.FolderOpen, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(specialKind.viewLabel)
                }
            }
        }

        NetdiskPathRow(
            currentDir = currentDir,
            onNavigate = onCurrentDirChange,
        )

        if (error != null) {
            StatusBanner(
                message = error ?: "",
                isError = true,
                actionLabel = "重试",
                onAction = { refreshKey++ },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }
        if (message != null) {
            StatusBanner(
                message = message.orEmpty(),
                isError = messageIsError,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        when {
            entries.isEmpty() && loading -> LoadingState("正在加载网盘目录…")
            entries.isEmpty() && !loading -> EmptyState(
                icon = Icons.Outlined.FolderOpen,
                title = if (currentDir.isEmpty()) "网盘目录还是空的" else "这个文件夹是空的",
                description = if (canEdit) "上传文件或新建文件夹，也可以在百度网盘 App 中直接放入文件" else "暂无文件",
                actionLabel = if (canEdit && !uploading) "上传文件" else null,
                onAction = if (canEdit) {
                    { if (!uploading) uploadPicker.launch(arrayOf("*/*")) }
                } else {
                    null
                },
            )
            else -> LazyColumn(
                modifier = Modifier.fillMaxSize().padding(top = 4.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 20.dp),
            ) {
                items(entries.size, key = { entries[it].path }) { index ->
                    val item = entries[index]
                    var menuOpen by remember(item.path) { mutableStateOf(false) }
                    val downloading = downloadingPath == item.path
                    Card(
                        modifier = Modifier.fillMaxWidth().clickable {
                            if (item.isDir) onCurrentDirChange(item.path) else startDownload(item)
                        },
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                imageVector = if (item.isDir) Icons.Filled.Folder else Icons.Outlined.Description,
                                contentDescription = null,
                                tint = if (item.isDir) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(28.dp),
                            )
                            Spacer(Modifier.width(12.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    item.name,
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Spacer(Modifier.height(2.dp))
                                Text(
                                    buildString {
                                        if (item.isDir) {
                                            append("文件夹")
                                        } else {
                                            append(formatNetdiskSize(item.size))
                                        }
                                        val time = formatNetdiskTime(item)
                                        if (time.isNotBlank()) append(" · $time")
                                        if (downloading) append(" · 下载中…")
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Box {
                                IconButton(onClick = { menuOpen = true }) {
                                    Icon(Icons.Filled.MoreVert, contentDescription = "更多操作")
                                }
                                DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                                    if (item.isDir) {
                                        DropdownMenuItem(
                                            text = { Text("打开") },
                                            leadingIcon = { Icon(Icons.Outlined.Folder, contentDescription = null) },
                                            onClick = {
                                                menuOpen = false
                                                onCurrentDirChange(item.path)
                                            },
                                        )
                                    } else {
                                        DropdownMenuItem(
                                            text = { Text("下载") },
                                            leadingIcon = { Icon(Icons.Filled.Download, contentDescription = null) },
                                            onClick = {
                                                menuOpen = false
                                                startDownload(item)
                                            },
                                        )
                                    }
                                    if (canEdit) {
                                        DropdownMenuItem(
                                            text = { Text("重命名") },
                                            onClick = {
                                                menuOpen = false
                                                renameTarget = item
                                            },
                                        )
                                        DropdownMenuItem(
                                            text = { Text("删除") },
                                            leadingIcon = { Icon(Icons.Filled.DeleteOutline, contentDescription = null) },
                                            onClick = {
                                                menuOpen = false
                                                deleteTarget = item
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

    if (newFolderOpen) {
        NameInputDialog(
            title = "新建文件夹",
            initial = "",
            confirmLabel = "创建",
            onDismiss = { newFolderOpen = false },
            onConfirm = { name ->
                newFolderOpen = false
                scope.launch {
                    try {
                        api.netdiskMkdir(currentDir, name)
                        showMessage("已新建文件夹「$name」")
                        refreshKey++
                    } catch (e: UnauthorizedException) {
                        onUnauthorized()
                    } catch (e: Throwable) {
                        showMessage(e.message ?: "创建失败", true)
                    }
                }
            },
        )
    }

    val renaming = renameTarget
    if (renaming != null) {
        NameInputDialog(
            title = "重命名",
            initial = renaming.name,
            confirmLabel = "保存",
            onDismiss = { renameTarget = null },
            onConfirm = { name ->
                renameTarget = null
                scope.launch {
                    try {
                        api.netdiskRename(renaming.path, name)
                        showMessage("已重命名为「$name」")
                        refreshKey++
                    } catch (e: UnauthorizedException) {
                        onUnauthorized()
                    } catch (e: Throwable) {
                        showMessage(e.message ?: "重命名失败", true)
                    }
                }
            },
        )
    }

    val deleting = deleteTarget
    if (deleting != null) {
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("删除${if (deleting.isDir) "文件夹" else "文件"}") },
            text = { Text("确定删除「${deleting.name}」吗？${if (deleting.isDir) "文件夹内的所有内容会一并删除，" else ""}删除后无法恢复。") },
            confirmButton = {
                TextButton(onClick = {
                    deleteTarget = null
                    scope.launch {
                        try {
                            api.netdiskDelete(listOf(deleting.path))
                            showMessage("已删除「${deleting.name}」")
                            refreshKey++
                        } catch (e: UnauthorizedException) {
                            onUnauthorized()
                        } catch (e: Throwable) {
                            showMessage(e.message ?: "删除失败", true)
                        }
                    }
                }) { Text("删除", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { deleteTarget = null }) { Text("取消") } },
        )
    }
}

@Composable
private fun NetdiskPathRow(
    currentDir: String,
    onNavigate: (String) -> Unit,
    trailing: (@Composable () -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (currentDir.isNotEmpty()) {
            IconButton(onClick = { onNavigate(netdiskParent(currentDir)) }) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回上级")
            }
        }
        Row(
            modifier = Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = { onNavigate("") }) { Text("网盘") }
            val segments = currentDir.split('/').filter { it.isNotEmpty() }
            var accumulated = ""
            segments.forEach { segment ->
                accumulated = if (accumulated.isEmpty()) segment else "$accumulated/$segment"
                val target = accumulated
                Text("/", color = MaterialTheme.colorScheme.onSurfaceVariant)
                TextButton(onClick = { onNavigate(target) }) {
                    Text(segment, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        if (trailing != null) {
            trailing()
        }
    }
}

@Composable
private fun NameInputDialog(
    title: String,
    initial: String,
    confirmLabel: String,
    onDismiss: () -> Unit,
    onConfirm: (String) -> Unit,
) {
    var value by remember(initial) { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            OutlinedTextField(
                value = value,
                onValueChange = { value = it },
                label = { Text("名称") },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(value.trim()) },
                enabled = value.trim().isNotEmpty(),
            ) { Text(confirmLabel) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}
