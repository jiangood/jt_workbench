package com.jt.workbench.ui

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.data.BookCache
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.io.File
import kotlin.math.roundToInt

/** 渲染 PDF 页面的简单持有器；PdfRenderer 不是线程安全的，所有操作加锁串行执行。 */
private class PdfDocumentHolder(file: File) : Closeable {
    private val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    private val renderer = PdfRenderer(descriptor)
    val pageCount: Int = renderer.pageCount

    @Synchronized
    fun render(index: Int, targetWidth: Int): Bitmap {
        if (index !in 0 until pageCount) throw IllegalArgumentException("页码超出范围")
        val page = renderer.openPage(index)
        try {
            val width = targetWidth.coerceAtLeast(1)
            val ratio = if (page.width > 0) page.height.toDouble() / page.width else 1.414
            val height = (width * ratio).toInt().coerceAtLeast(1)
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            bitmap.eraseColor(Color.WHITE)
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            return bitmap
        } finally {
            page.close()
        }
    }

    @Synchronized
    override fun close() {
        runCatching { renderer.close() }
        runCatching { descriptor.close() }
    }
}

@Composable
fun PdfReaderScreen(
    api: JtApi,
    book: BookItem,
    onBack: () -> Unit,
    onUnauthorized: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val bookCache = remember(context) { BookCache(File(context.filesDir, "books")) }
    val density = LocalDensity.current.density
    val screenWidthDp = LocalConfiguration.current.screenWidthDp
    val targetWidth = (screenWidthDp * density).toInt().coerceIn(360, 1600)
    val scrollState = rememberScrollState()
    val requestTransferNotification = rememberTransferNotificationRequester()

    var holder by remember(book.id) { mutableStateOf<PdfDocumentHolder?>(null) }
    var pageCount by remember(book.id) { mutableIntStateOf(0) }
    var pageIndex by remember(book.id) { mutableIntStateOf(0) }
    var pageBitmap by remember(book.id) { mutableStateOf<ImageBitmap?>(null) }
    var loading by remember(book.id) { mutableStateOf(true) }
    var loadingText by remember(book.id) { mutableStateOf("正在打开 PDF…") }
    var error by remember(book.id) { mutableStateOf<String?>(null) }
    var reloadKey by remember(book.id) { mutableIntStateOf(0) }

    BackHandler(onBack = onBack)
    DisposableEffect(holder) {
        val current = holder
        onDispose { current?.close() }
    }

    LaunchedEffect(book.id, reloadKey) {
        loading = true
        error = null
        loadingText = "正在打开 PDF…"
        holder = null
        pageBitmap = null
        pageCount = 0
        try {
            if (!bookCache.isCached(book.id)) {
                requestTransferNotification()
                TransferNotifications.start(
                    context,
                    TransferKind.DOWNLOAD,
                    "正在下载书籍",
                    "《${book.title}》准备下载…",
                )
                val temp = bookCache.newTempFile(book.id)
                try {
                    loadingText = "正在下载 PDF…"
                    val downloaded = api.downloadBookToFile(book.id, temp) { received, total ->
                        val pct = if (total != null && total > 0L) {
                            (received * 100f / total).coerceIn(0f, 100f)
                        } else {
                            null
                        }
                        TransferNotifications.update(
                            context,
                            TransferKind.DOWNLOAD,
                            "正在下载书籍",
                            "《${book.title}》${pct?.let { " ${it.roundToInt()}%" } ?: " 下载中…"}",
                            pct,
                        )
                    }
                    withContext(Dispatchers.IO) {
                        bookCache.commit(book.id, temp, downloaded.version, "pdf")
                    }
                    TransferNotifications.finish(context, "书籍下载完成", "《${book.title}》已缓存到本地")
                } catch (e: Throwable) {
                    runCatching { temp.delete() }
                    TransferNotifications.finish(
                        context,
                        "书籍下载失败",
                        "《${book.title}》${e.message?.let { "：$it" } ?: ""}",
                        error = true,
                    )
                    throw e
                }
            }
            loadingText = "正在解析 PDF…"
            val file = bookCache.bookFile(book.id, "pdf")
            val opened = withContext(Dispatchers.IO) { PdfDocumentHolder(file) }
            val total = opened.pageCount
            if (total <= 0) {
                opened.close()
                error = "PDF 没有可显示的页面"
                loading = false
                return@LaunchedEffect
            }
            holder = opened
            pageCount = total
            pageIndex = if (book.progress > 0) {
                ((book.progress.coerceIn(0, 100) / 100f) * (total - 1)).roundToInt().coerceIn(0, total - 1)
            } else {
                0
            }
            loading = false
            scope.launch { runCatching { api.markBookReading(book.id) } }
        } catch (e: CancellationException) {
            throw e
        } catch (e: UnauthorizedException) {
            loading = false
            onUnauthorized()
        } catch (e: Throwable) {
            loading = false
            error = e.message ?: "打开 PDF 失败"
        }
    }

    LaunchedEffect(holder, pageIndex, targetWidth) {
        val current = holder ?: return@LaunchedEffect
        if (pageCount <= 0) return@LaunchedEffect
        try {
            val rendered = withContext(Dispatchers.IO) { current.render(pageIndex, targetWidth) }
            pageBitmap = rendered.asImageBitmap()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            error = e.message ?: "渲染 PDF 失败"
        }
    }

    LaunchedEffect(pageIndex, pageCount) {
        scrollState.scrollTo(0)
        if (pageCount > 0) {
            val pct = if (pageCount <= 1) 100 else {
                (pageIndex.toFloat() / (pageCount - 1) * 100f).roundToInt().coerceIn(0, 100)
            }
            scope.launch { runCatching { api.saveBookProgress(book.id, pct) } }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = onBack, enabled = !loading) { Text("返回") }
            Text(
                book.title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(horizontal = 6.dp),
            )
            if (pageCount > 0) {
                Text(
                    "${pageIndex + 1} / $pageCount",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentAlignment = Alignment.Center,
        ) {
            when {
                loading -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    CircularProgressIndicator()
                    Spacer(Modifier.height(12.dp))
                    Text(loadingText, style = MaterialTheme.typography.bodyMedium)
                }
                error != null -> Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        error.orEmpty(),
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    TextButton(onClick = { reloadKey++ }) { Text("重试") }
                    TextButton(onClick = onBack) { Text("返回书架") }
                }
                else -> {
                    val bitmap = pageBitmap
                    if (bitmap != null) {
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .verticalScroll(scrollState)
                                .padding(horizontal = 4.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Image(
                                bitmap = bitmap,
                                contentDescription = "PDF 第 ${pageIndex + 1} 页",
                                contentScale = ContentScale.Fit,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .aspectRatio(
                                        bitmap.width.toFloat() / bitmap.height.coerceAtLeast(1).toFloat(),
                                    ),
                            )
                        }
                    } else {
                        Text("暂无内容", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }

        if (pageCount > 0 && !loading) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    onClick = { pageIndex = (pageIndex - 1).coerceAtLeast(0) },
                    enabled = pageIndex > 0,
                ) { Text("上一页") }
                Spacer(Modifier.width(8.dp))
                TextButton(
                    onClick = { pageIndex = (pageIndex + 1).coerceAtMost(pageCount - 1) },
                    enabled = pageIndex < pageCount - 1,
                ) { Text("下一页") }
            }
        }
    }
}
