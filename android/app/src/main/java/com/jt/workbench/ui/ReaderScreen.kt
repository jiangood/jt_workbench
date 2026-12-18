package com.jt.workbench.ui

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.os.Build
import android.os.IBinder
import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.graphics.Color as ComposeColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.jt.workbench.data.BlockStyle
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.EpubBlock
import com.jt.workbench.data.EpubParser
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.ParsedEpub
import com.jt.workbench.data.UnauthorizedException
import com.jt.workbench.TtsService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

@Composable
fun ReaderScreen(
    api: JtApi,
    book: BookItem,
    onBack: () -> Unit,
    onUnauthorized: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var parsed by remember { mutableStateOf<ParsedEpub?>(null) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var chapterIndex by remember { mutableIntStateOf(0) }
    val prefs = remember(context) { context.getSharedPreferences("reader_prefs", android.content.Context.MODE_PRIVATE) }
    var fontSize by remember { mutableIntStateOf(prefs.getInt("font_size", 17)) }
    var showToc by remember { mutableStateOf(false) }
    var speaking by remember { mutableStateOf(false) }
    var ttsService by remember { mutableStateOf<TtsService?>(null) }
    val listState = androidx.compose.foundation.lazy.rememberLazyListState()
    val notifyPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }

    DisposableEffect(Unit) {
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
                val svc = (service as? TtsService.LocalBinder)?.service()
                ttsService = svc
                svc?.listener = object : TtsService.Listener {
                    override fun onEvent(event: String, index: Int) {
                        speaking = when (event) {
                            "start", "resumed", "ready", "chunk", "progress" -> true
                            "paused", "stopped", "done", "error" -> false
                            else -> speaking
                        }
                    }
                }
            }

            override fun onServiceDisconnected(name: ComponentName?) {
                ttsService = null
                speaking = false
            }
        }
        val bound = runCatching {
            context.bindService(Intent(context, TtsService::class.java), connection, Context.BIND_AUTO_CREATE)
        }.getOrDefault(false)
        onDispose {
            runCatching { ttsService?.stop() }
            if (bound) runCatching { context.unbindService(connection) }
            ttsService = null
        }
    }

    BackHandler {
        runCatching { ttsService?.stop() }
        onBack()
    }

    LaunchedEffect(book.id) {
        loading = true
        error = null
        try {
            val cacheDir = File(context.cacheDir, "books").apply { mkdirs() }
            val file = File(cacheDir, "${book.id}.epub")
            if (!file.isFile || file.length() <= 0L) {
                val bytes = api.bookBytes(book.id)
                withContext(Dispatchers.IO) { file.writeBytes(bytes) }
            }
            val result = withContext(Dispatchers.IO) {
                EpubParser.parse(file.readBytes())
            }
            parsed = result
            val total = result.chapters.size
            chapterIndex = if (total > 0) {
                ((book.progress.coerceIn(0, 100) / 100.0) * (total - 1)).toInt().coerceIn(0, total - 1)
            } else 0
            loading = false
            scope.launch { runCatching { api.markBookReading(book.id) } }
        } catch (e: UnauthorizedException) {
            onUnauthorized()
        } catch (e: Throwable) {
            error = e.message ?: "打开书籍失败"
            loading = false
        }
    }

    LaunchedEffect(fontSize) {
        prefs.edit().putInt("font_size", fontSize).apply()
    }

    LaunchedEffect(chapterIndex, parsed) {
        val current = parsed ?: return@LaunchedEffect
        if (current.chapters.isEmpty()) return@LaunchedEffect
        runCatching { ttsService?.stop() }
        speaking = false
        listState.scrollToItem(0)
        delay(500)
        runCatching {
            val pct = ((chapterIndex + 1) * 100 / current.chapters.size).coerceIn(0, 100)
            api.saveBookProgress(book.id, pct)
        }
    }

    fun toggleSpeech() {
        val service = ttsService ?: return
        if (speaking) {
            runCatching { service.stop() }
            speaking = false
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notifyPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
        }
        val current = parsed ?: return
        val chapter = current.chapters.getOrNull(chapterIndex) ?: return
        val text = chapter.blocks.mapNotNull { block ->
            (block as? EpubBlock.Text)?.text
        }.joinToString("\n")
        val chunks = splitSpeechText(text)
        if (chunks.isEmpty()) return
        speaking = true
        service.startQueue(chunks, chapter.title)
    }

    Column(modifier = Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = {
                runCatching { ttsService?.stop() }
                onBack()
            }) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
            }
            Text(
                parsed?.chapters?.getOrNull(chapterIndex)?.title ?: book.title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = { showToc = true }, enabled = parsed != null) {
                Icon(Icons.AutoMirrored.Filled.List, contentDescription = "目录")
            }
            IconButton(onClick = { fontSize = (fontSize - 1).coerceAtLeast(12) }) {
                Text("A-", style = MaterialTheme.typography.labelLarge)
            }
            IconButton(onClick = { fontSize = (fontSize + 1).coerceAtMost(28) }) {
                Text("A+", style = MaterialTheme.typography.labelLarge)
            }
            IconButton(onClick = { toggleSpeech() }, enabled = ttsService != null) {
                Icon(
                    if (speaking) Icons.Filled.Stop else Icons.Filled.PlayArrow,
                    contentDescription = if (speaking) "停止朗读" else "朗读本章",
                )
            }
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .background(ComposeColor(0xFFFFFDF8)),
        ) {
            val current = parsed
            when {
                loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                error != null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(error ?: "", color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(20.dp))
                }
                current != null && current.chapters.isNotEmpty() -> {
                    val chapter = current.chapters[chapterIndex]
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = androidx.compose.foundation.layout.PaddingValues(18.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        itemsIndexed(chapter.blocks) { _, block ->
                            when (block) {
                                is EpubBlock.Text -> ReaderTextBlock(block, fontSize)
                                is EpubBlock.Image -> {
                                    val bmp = remember(block.path) {
                                        current.images[block.path]?.let { data ->
                                            runCatching { BitmapFactory.decodeByteArray(data, 0, data.size) }.getOrNull()
                                        }
                                    }
                                    if (bmp != null) {
                                        Image(
                                            bitmap = bmp.asImageBitmap(),
                                            contentDescription = null,
                                            contentScale = ContentScale.FillWidth,
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                else -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text("暂无内容") }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            val total = parsed?.chapters?.size ?: 0
            Button(onClick = {
                if (chapterIndex > 0) chapterIndex--
            }, enabled = !loading && chapterIndex > 0) { Text("上一章") }
            Text(
                if (total > 0) "${chapterIndex + 1} / $total" else "—",
                style = MaterialTheme.typography.labelLarge,
            )
            Button(onClick = {
                if (total > 0 && chapterIndex < total - 1) chapterIndex++
            }, enabled = !loading && total > 0 && chapterIndex < total - 1) { Text("下一章") }
        }
    }

    if (showToc) {
        val current = parsed
        AlertDialog(
            onDismissRequest = { showToc = false },
            title = { Text("目录") },
            text = {
                if (current == null) {
                    Text("暂无目录")
                } else {
                    LazyColumn(modifier = Modifier.height(420.dp)) {
                        itemsIndexed(current.chapters) { index, chapter ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(
                                        if (index == chapterIndex) MaterialTheme.colorScheme.primaryContainer
                                        else MaterialTheme.colorScheme.surface
                                    )
                                    .clickable {
                                        chapterIndex = index
                                        showToc = false
                                    }
                                    .padding(vertical = 10.dp, horizontal = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = "${index + 1}. ${chapter.title}",
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { showToc = false }) { Text("关闭") }
            },
        )
    }
}

@Composable
private fun ReaderTextBlock(block: EpubBlock.Text, fontSize: Int) {
    val baseColor = ComposeColor(0xFF1E2420)
    when (block.style) {
        BlockStyle.TITLE -> Text(
            block.text,
            fontSize = (fontSize + 8).sp,
            lineHeight = (fontSize + 16).sp,
            fontWeight = FontWeight.Bold,
            color = baseColor,
        )
        BlockStyle.HEADING -> Text(
            block.text,
            fontSize = (fontSize + 4).sp,
            lineHeight = (fontSize + 10).sp,
            fontWeight = FontWeight.Bold,
            color = ComposeColor(0xFF1F3D2E),
        )
        BlockStyle.SUBHEADING -> Text(
            block.text,
            fontSize = (fontSize + 1).sp,
            lineHeight = (fontSize + 7).sp,
            fontWeight = FontWeight.SemiBold,
            color = baseColor,
        )
        BlockStyle.QUOTE -> Text(
            "“${block.text}”",
            fontSize = fontSize.sp,
            lineHeight = (fontSize * 1.7f).sp,
            fontStyle = FontStyle.Italic,
            color = ComposeColor(0xFF4A514B),
            modifier = Modifier.padding(start = 12.dp),
        )
        BlockStyle.LIST -> Text(
            block.text,
            fontSize = fontSize.sp,
            lineHeight = (fontSize * 1.65f).sp,
            color = baseColor,
            modifier = Modifier.padding(start = 12.dp),
        )
        BlockStyle.CODE -> Text(
            block.text,
            fontSize = (fontSize - 2).sp,
            lineHeight = (fontSize * 1.4f).sp,
            color = ComposeColor(0xFF1F3D2E),
            modifier = Modifier
                .fillMaxWidth()
                .background(ComposeColor(0xFFF1F3EF))
                .padding(10.dp),
        )
        BlockStyle.BODY -> Text(
            block.text,
            fontSize = fontSize.sp,
            lineHeight = (fontSize * 1.75f).sp,
            color = baseColor,
        )
    }
}

private fun splitSpeechText(text: String): List<String> {
    if (text.isBlank()) return emptyList()
    val parts = Regex("[^。！？!?\\n]+[。！？!?\\n]?").findAll(text)
        .map { it.value.trim() }
        .filter { it.isNotEmpty() }
        .toList()
    val out = ArrayList<String>()
    val buffer = StringBuilder()
    for (part in parts) {
        if (part.length > 180) {
            if (buffer.isNotEmpty()) { out.add(buffer.toString()); buffer.clear() }
            part.chunked(180).forEach { out.add(it) }
            continue
        }
        if (buffer.length + part.length > 180 && buffer.isNotEmpty()) {
            out.add(buffer.toString())
            buffer.clear()
        }
        buffer.append(part)
    }
    if (buffer.isNotEmpty()) out.add(buffer.toString())
    return out
}
