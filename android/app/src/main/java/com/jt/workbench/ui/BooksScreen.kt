package com.jt.workbench.ui

import android.graphics.BitmapFactory
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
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
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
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
    var error by remember { mutableStateOf<String?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    val scope = rememberCoroutineScope()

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
        downloadingId = book.id
        downloadPercent = null
        error = null
        scope.launch {
            val temp = withContext(Dispatchers.IO) { bookCache.newTempFile(book.id) }
            try {
                val result = api.downloadBookToFile(book.id, temp) { received, total ->
                    val pct = if (total != null && total > 0) {
                        (received * 100f / total).coerceIn(0f, 100f)
                    } else {
                        null
                    }
                    mainHandler.post {
                        if (downloadingId == book.id) downloadPercent = pct
                    }
                }
                val info = withContext(Dispatchers.IO) {
                    bookCache.commit(book.id, temp, result.version)
                }
                cacheInfo = cacheInfo + (book.id to info)
            } catch (e: UnauthorizedException) {
                runCatching { temp.delete() }
                onUnauthorized()
            } catch (e: Throwable) {
                runCatching { temp.delete() }
                error = e.message ?: "下载缓存失败"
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

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            uploading = true
            error = null
            try {
                val resolver = context.contentResolver
                var name = "book.epub"
                resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (idx >= 0) name = cursor.getString(idx) ?: name
                    }
                }
                val bytes = withContext(Dispatchers.IO) {
                    resolver.openInputStream(uri)?.use { it.readBytes() } ?: throw ApiException("读取文件失败")
                }
                api.uploadBook(name, bytes)
                keyword = ""
                refreshKey++
            } catch (e: UnauthorizedException) {
                onUnauthorized()
            } catch (e: Throwable) {
                error = e.message ?: "上传失败"
            } finally {
                uploading = false
            }
        }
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
                placeholder = { Text("搜索书名或出版社") },
            )
            IconButton(onClick = { refreshKey++ }) {
                Icon(Icons.Filled.Refresh, contentDescription = "刷新")
            }
            Button(onClick = { picker.launch(arrayOf("application/epub+zip", "application/octet-stream", "*/*")) }, enabled = !uploading) {
                Icon(Icons.Filled.UploadFile, contentDescription = null)
                Spacer(Modifier.width(4.dp))
                Text(if (uploading) "上传中…" else "上传 EPUB")
            }
        }
        if (error != null) {
            Text(error ?: "", color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(vertical = 4.dp))
        }
        if (books.isEmpty() && loading) {
            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { Text("加载中…") }
        }
        if (books.isEmpty() && !loading && error == null) {
            Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("书架为空，点击右上角上传 EPUB", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        androidx.compose.foundation.lazy.LazyColumn(
            modifier = Modifier.fillMaxSize().padding(top = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 16.dp),
        ) {
            items(books.size, key = { books[it].id }) { index ->
                val book = books[index]
                val cached = cacheInfo[book.id]
                val downloading = downloadingId == book.id
                val stale = cached != null && BookCache.isStale(cached.version, book.version)
                Card(modifier = Modifier.fillMaxWidth().clickable { onOpenBook(book) }) {
                    Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        BookCover(api = api, book = book)
                        Spacer(Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    book.title,
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.weight(1f),
                                )
                                val statusLabel = when (book.status) {
                                    "reading" -> "在读"
                                    "read" -> "已读"
                                    else -> "未读"
                                }
                                Text(statusLabel, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
                            }
                            if (!book.author.isNullOrBlank()) {
                                Text(
                                    book.author.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            Spacer(Modifier.height(6.dp))
                            LinearProgressIndicator(
                                progress = { book.progress.coerceIn(0, 100) / 100f },
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Spacer(Modifier.height(4.dp))
                            Text(
                                buildString {
                                    append("进度 ${book.progress}%")
                                    if (!book.category.isNullOrBlank()) append(" · ${book.category}")
                                    if (!book.lastReadAt.isNullOrZero()) append(" · 最近阅读")
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                when {
                                    cached == null -> "未缓存"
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
                        Box(modifier = Modifier.width(44.dp), contentAlignment = Alignment.Center) {
                            when {
                                downloading -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                    val pct = downloadPercent
                                    if (pct != null) {
                                        CircularProgressIndicator(
                                            progress = { pct / 100f },
                                            modifier = Modifier.size(26.dp),
                                            strokeWidth = 3.dp,
                                        )
                                    } else {
                                        CircularProgressIndicator(modifier = Modifier.size(26.dp), strokeWidth = 3.dp)
                                    }
                                    Spacer(Modifier.height(2.dp))
                                    Text(
                                        pct?.let { "${it.roundToInt()}%" } ?: "缓存中",
                                        style = MaterialTheme.typography.labelSmall,
                                    )
                                }
                                cached != null && !stale -> IconButton(
                                    onClick = { pendingRemoval = book },
                                    enabled = downloadingId == null,
                                ) {
                                    Icon(Icons.Filled.DeleteOutline, contentDescription = "删除本地缓存")
                                }
                                else -> IconButton(
                                    onClick = { downloadBook(book) },
                                    enabled = downloadingId == null,
                                ) {
                                    Icon(
                                        if (stale) Icons.Filled.Refresh else Icons.Filled.Download,
                                        contentDescription = if (stale) "更新本地缓存" else "下载到本地",
                                    )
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
                }) { Text("删除") }
            },
            dismissButton = {
                TextButton(onClick = { pendingRemoval = null }) { Text("取消") }
            },
        )
    }
}

private fun Long?.isNullOrZero(): Boolean = this == null || this <= 0L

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
            .background(MaterialTheme.colorScheme.surfaceVariant),
        contentAlignment = Alignment.Center,
    ) {
        val image = bitmap
        if (image != null) {
            Image(
                bitmap = image,
                contentDescription = book.title,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Text(book.title.take(1), style = MaterialTheme.typography.titleLarge)
        }
    }
}
