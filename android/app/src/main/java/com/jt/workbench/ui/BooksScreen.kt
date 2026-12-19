package com.jt.workbench.ui

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.LibraryBooks
import androidx.compose.material.icons.outlined.SearchOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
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
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.data.ApiException
import com.jt.workbench.data.BookCache
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.CachedBook
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale
import kotlin.math.roundToInt

private fun isSupportedBookName(name: String): Boolean {
    val lower = name.lowercase(Locale.ROOT)
    return (lower.endsWith(".epub") || lower.endsWith(".pdf")) && !name.startsWith(".")
}

@Composable
fun BooksScreen(
    api: JtApi,
    onOpenBook: (BookItem) -> Unit,
    onUnauthorized: () -> Unit,
) {
    val context = LocalContext.current
    val bookCache = remember(context) { BookCache(File(context.filesDir, "books")) }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    var books by remember { mutableStateOf<List<BookItem>>(emptyList()) }
    var cacheInfo by remember { mutableStateOf<Map<String, CachedBook?>>(emptyMap()) }
    var downloadingId by remember { mutableStateOf<String?>(null) }
    var downloadPercent by remember { mutableStateOf<Float?>(null) }
    var pendingRemoval by remember { mutableStateOf<BookItem?>(null) }
    var keyword by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var uploading by remember { mutableStateOf(false) }
    var uploadStatus by remember { mutableStateOf<String?>(null) }
    var uploadStatusIsError by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    var headerMenuOpen by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val requestTransferNotification = rememberTransferNotificationRequester()

    fun load() {
        scope.launch {
            loading = true
            error = null
            try {
                val loaded = api.booksPage(keyword.takeIf { it.isNotBlank() })
                books = loaded
                val infos = withContext(Dispatchers.IO) {
                    loaded.associate { it.id to bookCache.info(it.id) }
                }
                cacheInfo = infos
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "加载失败"
            } finally {
                loading = false
            }
        }
    }

    fun downloadBook(book: BookItem) {
        if (downloadingId != null) return
        requestTransferNotification()
        downloadingId = book.id
        downloadPercent = null
        error = null
        scope.launch {
            var temp: File? = null
            TransferNotifications.start(
                context,
                TransferKind.DOWNLOAD,
                "正在下载书籍",
                "《${book.title}》准备下载…",
            )
            try {
                val target = withContext(Dispatchers.IO) { bookCache.newTempFile(book.id) }
                temp = target
                val result = api.downloadBookToFile(book.id, target) { received, total ->
                    val pct = if (total != null && total > 0) {
                        (received * 100f / total).coerceIn(0f, 100f)
                    } else {
                        null
                    }
                    mainHandler.post {
                        if (downloadingId == book.id) downloadPercent = pct
                        val suffix = pct?.let { "${it.roundToInt()}%" } ?: "下载中…"
                        TransferNotifications.update(
                            context,
                            TransferKind.DOWNLOAD,
                            "正在下载书籍",
                            "《${book.title}》 $suffix",
                            pct,
                        )
                    }
                }
                val info = withContext(Dispatchers.IO) {
                    bookCache.commit(book.id, target, result.version, book.format)
                }
                cacheInfo = cacheInfo + (book.id to info)
                TransferNotifications.finish(context, "书籍下载完成", "《${book.title}》已缓存到本地")
            } catch (e: UnauthorizedException) {
                runCatching { temp?.delete() }
                TransferNotifications.finish(context, "下载已中止", "《${book.title}》", clear = true)
                onUnauthorized()
            } catch (e: Throwable) {
                runCatching { temp?.delete() }
                error = e.message ?: "下载缓存失败"
                TransferNotifications.finish(
                    context,
                    "书籍下载失败",
                    "《${book.title}》${e.message?.let { "：$it" } ?: ""}",
                    error = true,
                )
            } finally {
                downloadingId = null
                downloadPercent = null
            }
        }
    }

    fun removeCache(book: BookItem) {
        scope.launch {
            withContext(Dispatchers.IO) { bookCache.remove(book.id) }
            cacheInfo = cacheInfo + (book.id to null)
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
        uploadStatus = null
        uploadStatusIsError = false
        error = null
        scope.launch {
            var finishedNotification = false
            try {
                uploadStatus = "正在读取文件…"
                TransferNotifications.start(
                    context,
                    TransferKind.UPLOAD,
                    "正在上传书籍",
                    "正在读取文件…",
                )
                val picked = withContext(Dispatchers.IO) {
                    val resolver = context.contentResolver
                    if (treeUri != null) {
                        collectDocumentFilesFromTree(context, treeUri, ::isSupportedBookName)
                    } else {
                        uris.mapNotNull { uri ->
                            val name = queryDisplayName(resolver, uri)
                                ?: uri.lastPathSegment?.substringAfterLast('/')
                                ?: "book.epub"
                            if (isSupportedBookName(name)) uri to name else null
                        }
                    }
                }
                if (picked.isEmpty()) {
                    uploadStatus = "文件夹或所选文件中没有 EPUB / PDF 文件"
                    uploadStatusIsError = true
                    TransferNotifications.finish(context, "无可上传文件", uploadStatus.orEmpty(), error = true)
                    finishedNotification = true
                    return@launch
                }
                var okCount = 0
                var failedCount = 0
                var firstError: String? = null
                val resolver = context.contentResolver
                for ((index, item) in picked.withIndex()) {
                    val (uri, name) = item
                    uploadStatus = "正在上传 ${index + 1}/${picked.size}：$name"
                    TransferNotifications.update(
                        context,
                        TransferKind.UPLOAD,
                        "正在上传书籍",
                        "${index + 1}/${picked.size} · $name",
                    )
                    try {
                        val bytes = withContext(Dispatchers.IO) {
                            resolver.openInputStream(uri)?.use { it.readBytes() } ?: throw ApiException("读取文件失败")
                        }
                        api.uploadBook(name, bytes)
                        okCount++
                    } catch (e: UnauthorizedException) {
                        uploadStatus = null
                        TransferNotifications.finish(context, "上传已中止", "登录已失效", clear = true)
                        finishedNotification = true
                        onUnauthorized()
                        return@launch
                    } catch (e: Throwable) {
                        failedCount++
                        if (firstError == null) firstError = e.message ?: "上传失败"
                    }
                }
                uploadStatus = when {
                    okCount > 0 && failedCount > 0 -> "上传完成：成功 $okCount 本，失败 $failedCount 本${firstError?.let { "（$it）" } ?: ""}"
                    okCount > 0 -> "已上传 $okCount 本电子书"
                    else -> "上传失败：${firstError ?: "未知错误"}"
                }
                uploadStatusIsError = okCount == 0
                TransferNotifications.finish(
                    context,
                    if (okCount > 0) "书籍上传完成" else "书籍上传失败",
                    uploadStatus.orEmpty(),
                    error = okCount == 0,
                )
                finishedNotification = true
                if (okCount > 0) {
                    keyword = ""
                    refreshKey++
                }
            } catch (e: UnauthorizedException) {
                uploadStatus = null
                if (!finishedNotification) {
                    TransferNotifications.finish(context, "上传已中止", "登录已失效", clear = true)
                    finishedNotification = true
                }
                onUnauthorized()
            } catch (e: Throwable) {
                uploadStatus = "上传失败：${e.message ?: "未知错误"}"
                uploadStatusIsError = true
                if (!finishedNotification) {
                    TransferNotifications.finish(context, "书籍上传失败", uploadStatus.orEmpty(), error = true)
                    finishedNotification = true
                }
            } finally {
                uploading = false
            }
        }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isEmpty() || uploading) return@rememberLauncherForActivityResult
        startUpload(uris)
    }

    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri == null || uploading) return@rememberLauncherForActivityResult
        runCatching {
            context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startUpload(emptyList(), treeUri = uri)
    }

    Column(modifier = Modifier.fillMaxSize()) {
        ScreenHeader(title = "书籍") {
            FilledTonalButton(
                onClick = { picker.launch(arrayOf("application/epub+zip", "application/pdf", "application/octet-stream", "*/*")) },
                enabled = !uploading,
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
            ) {
                Icon(Icons.Filled.UploadFile, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(4.dp))
                Text(if (uploading) "上传中…" else "上传")
            }
            Box {
                IconButton(onClick = { headerMenuOpen = true }) {
                    Icon(Icons.Filled.MoreVert, contentDescription = "更多操作")
                }
                DropdownMenu(expanded = headerMenuOpen, onDismissRequest = { headerMenuOpen = false }) {
                    DropdownMenuItem(
                        text = { Text("上传文件夹") },
                        leadingIcon = { Icon(Icons.Outlined.Folder, contentDescription = null) },
                        enabled = !uploading,
                        onClick = {
                            headerMenuOpen = false
                            folderPicker.launch(null)
                        },
                    )
                    DropdownMenuItem(
                        text = { Text("刷新") },
                        leadingIcon = { Icon(Icons.Filled.Refresh, contentDescription = null) },
                        enabled = !loading && !uploading,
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
            placeholder = { Text("搜索书名") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
        )
        if (error != null) {
            StatusBanner(
                message = error ?: "",
                isError = true,
                actionLabel = "重试",
                onAction = { refreshKey++ },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }
        if (uploadStatus != null) {
            StatusBanner(
                message = uploadStatus.orEmpty(),
                isError = uploadStatusIsError,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }
        when {
            books.isEmpty() && loading -> LoadingState("正在加载书籍…")
            books.isEmpty() && !loading -> {
                if (keyword.isNotBlank()) {
                    EmptyState(
                        icon = Icons.Outlined.SearchOff,
                        title = "没有找到匹配的书籍",
                        description = "换个关键词试试，或清空搜索条件",
                        actionLabel = "清空搜索",
                        onAction = { keyword = "" },
                    )
                } else {
                    EmptyState(
                        icon = Icons.Outlined.LibraryBooks,
                        title = "书架还是空的",
                        description = "上传 EPUB / PDF 电子书，支持一次多选或选择文件夹批量上传",
                        actionLabel = if (uploading) "上传中…" else "上传电子书",
                        onAction = {
                            if (!uploading) {
                                picker.launch(arrayOf("application/epub+zip", "application/pdf", "application/octet-stream", "*/*"))
                            }
                        },
                    )
                }
            }
            else -> LazyColumn(
                modifier = Modifier.fillMaxSize().padding(top = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 20.dp),
            ) {
                items(books.size, key = { books[it].id }) { index ->
                    val book = books[index]
                    val cached = cacheInfo[book.id]
                    val downloading = downloadingId == book.id
                    val stale = cached != null && BookCache.isStale(cached.version, book.version)
                    var menuOpen by remember(book.id) { mutableStateOf(false) }
                    Card(
                        modifier = Modifier.fillMaxWidth().clickable { onOpenBook(book) },
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
                    ) {
                        Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                            BookCover(api = api, book = book)
                            Spacer(Modifier.width(12.dp))
                            Column(modifier = Modifier.weight(1f)) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Text(
                                        book.title,
                                        style = MaterialTheme.typography.titleMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    BookStatusPill(book.status)
                                }
                                if (!book.author.isNullOrBlank()) {
                                    Text(
                                        book.author.orEmpty(),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Spacer(Modifier.height(6.dp))
                                LinearProgressIndicator(
                                    progress = { book.progress.coerceIn(0, 100) / 100f },
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .semantics { contentDescription = "阅读进度 ${book.progress}%" },
                                    trackColor = MaterialTheme.colorScheme.surfaceVariant,
                                )
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    buildString {
                                        append("进度 ${book.progress}%")
                                        if (!book.category.isNullOrBlank()) append(" · ${book.category}")
                                        if (book.lastReadAt != null && book.lastReadAt!! > 0L) append(" · 最近阅读")
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Spacer(Modifier.height(2.dp))
                                Text(
                                    when {
                                        cached == null -> "未缓存到本地"
                                        stale -> "已缓存 ${formatCacheSize(cached.size)} · 有新版本"
                                        else -> "已缓存 ${formatCacheSize(cached.size)}"
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = when {
                                        stale -> MaterialTheme.colorScheme.tertiary
                                        cached != null -> MaterialTheme.colorScheme.primary
                                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                                    },
                                )
                            }
                            Spacer(Modifier.width(4.dp))
                            Box(modifier = Modifier.width(48.dp), contentAlignment = Alignment.Center) {
                                when {
                                    downloading -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                        val pct = downloadPercent
                                        if (pct != null) {
                                            CircularProgressIndicator(
                                                progress = { pct / 100f },
                                                modifier = Modifier.size(28.dp),
                                                strokeWidth = 3.dp,
                                            )
                                        } else {
                                            CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 3.dp)
                                        }
                                        Spacer(Modifier.height(2.dp))
                                        Text(
                                            pct?.let { "${it.roundToInt()}%" } ?: "缓存中",
                                            style = MaterialTheme.typography.labelSmall,
                                        )
                                    }
                                    cached == null -> IconButton(
                                        onClick = { downloadBook(book) },
                                        enabled = downloadingId == null,
                                    ) {
                                        Icon(Icons.Filled.Download, contentDescription = "下载到本地")
                                    }
                                    stale -> IconButton(
                                        onClick = { downloadBook(book) },
                                        enabled = downloadingId == null,
                                    ) {
                                        Icon(Icons.Filled.Refresh, contentDescription = "更新本地缓存")
                                    }
                                    else -> Box {
                                        IconButton(onClick = { menuOpen = true }) {
                                            Icon(Icons.Filled.MoreVert, contentDescription = "缓存操作")
                                        }
                                        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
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
                                                    pendingRemoval = book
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
            text = { Text("确定删除《${removing.title}》的本地缓存吗？删除后需要联网才能阅读。") },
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
private fun BookStatusPill(status: String?) {
    val (label, container, content) = when (status) {
        "reading" -> Triple("在读", MaterialTheme.colorScheme.primaryContainer, MaterialTheme.colorScheme.onPrimaryContainer)
        "read" -> Triple("已读", MaterialTheme.colorScheme.secondaryContainer, MaterialTheme.colorScheme.onSecondaryContainer)
        else -> Triple("未读", MaterialTheme.colorScheme.surfaceVariant, MaterialTheme.colorScheme.onSurfaceVariant)
    }
    Surface(shape = RoundedCornerShape(8.dp), color = container, contentColor = content) {
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
        )
    }
}

private fun formatCacheSize(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    else -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

@Composable
private fun BookCover(api: JtApi, book: BookItem) {
    var bitmap by remember(book.coverUrl) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(book.coverUrl) {
        val url = book.coverUrl
        if (url.isNullOrBlank()) return@LaunchedEffect
        val image = withContext(Dispatchers.IO) {
            val bytes = runCatching { api.fetchImageBytes(url) }.getOrNull()
            bytes?.let { runCatching { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() }.getOrNull() }
        }
        bitmap = image
    }
    Box(
        modifier = Modifier
            .size(width = 56.dp, height = 78.dp)
            .background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(8.dp)),
        contentAlignment = Alignment.Center,
    ) {
        val image = bitmap
        if (image != null) {
            Image(
                bitmap = image,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Text(
                book.title.take(1),
                style = MaterialTheme.typography.titleLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}
