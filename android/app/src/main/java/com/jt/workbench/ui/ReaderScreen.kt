package com.jt.workbench.ui

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.scrollBy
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
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Text
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.jt.workbench.TransferKind
import com.jt.workbench.TransferNotifications
import com.jt.workbench.TtsService
import com.jt.workbench.data.BookCache
import com.jt.workbench.data.BookItem
import com.jt.workbench.data.EpubBlock
import com.jt.workbench.data.EpubParser
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.ParsedEpub
import com.jt.workbench.data.SpeechPlan
import com.jt.workbench.data.UnauthorizedException
import com.jt.workbench.data.buildSpeechPlan
import com.jt.workbench.data.netdiskBookId
import com.jt.workbench.data.positionToProgress
import com.jt.workbench.data.progressToPosition
import com.jt.workbench.data.sliceSpeechPlan
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.abs
import kotlin.math.roundToInt

private val readerPersistScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

private data class ChapterAnchor(
    val itemIndex: Int,
    val itemOffset: Int,
    val fraction: Float,
)

@Composable
fun ReaderScreen(
    api: JtApi,
    book: BookItem,
    onBack: () -> Unit,
    onUnauthorized: () -> Unit,
) {
    val context = LocalContext.current
    val view = LocalView.current
    val activity = remember(context) { context.findActivity() }
    val scope = rememberCoroutineScope()
    val requestTransferNotification = rememberTransferNotificationRequester()
    val prefs = remember(context) {
        context.getSharedPreferences(ReaderPrefsStore.PREFS_NAME, Context.MODE_PRIVATE)
    }
    var readerPrefs by remember { mutableStateOf(ReaderPrefsStore.load(prefs)) }
    val theme = remember(readerPrefs.theme) { readerTheme(readerPrefs.theme) }

    val bookCache = remember(context) { BookCache(File(context.filesDir, "books")) }
    val netdiskPath = book.netdiskPath?.takeIf { it.isNotBlank() }
    val readerKey = remember(book.id, netdiskPath) { netdiskPath?.let(::netdiskBookId) ?: book.id }
    val syncServerProgress = netdiskPath == null
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    var parsed by remember { mutableStateOf<ParsedEpub?>(null) }
    var loading by remember { mutableStateOf(true) }
    var loadingText by remember { mutableStateOf("正在打开书籍…") }
    var error by remember { mutableStateOf<String?>(null) }
    var reloadKey by remember { mutableIntStateOf(0) }
    var chapterIndex by remember { mutableIntStateOf(0) }
    var chapterFraction by remember { mutableFloatStateOf(0f) }
    var pendingRestore by remember { mutableStateOf(ChapterAnchor(0, 0, 0f)) }
    var controlsVisible by remember { mutableStateOf(true) }
    var showSettings by remember { mutableStateOf(false) }
    var previewImage by remember { mutableStateOf<Pair<ImageBitmap, String>?>(null) }
    var seekPreview by remember { mutableStateOf<Int?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    val chapterPositions = remember(readerKey) { mutableMapOf<Int, ChapterAnchor>() }
    val listState = rememberLazyListState()
    val drawerState = rememberDrawerState(DrawerValue.Closed)

    var ttsService by remember { mutableStateOf<TtsService?>(null) }
    var ttsState by remember { mutableStateOf(TtsUiState.IDLE) }
    var listenMode by remember { mutableStateOf(false) }
    var ttsPlan by remember { mutableStateOf<SpeechPlan?>(null) }
    var ttsChunkIndex by remember { mutableIntStateOf(-1) }
    var ttsDoneTick by remember { mutableIntStateOf(0) }
    var pendingTtsContinue by remember { mutableStateOf(false) }
    var menuBlockIndex by remember { mutableStateOf<Int?>(null) }
    var menuOffset by remember { mutableStateOf(IntOffset.Zero) }
    val notifyPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}

    fun saveCurrentPosition() {
        val current = parsed ?: return
        if (current.chapters.isEmpty()) return
        val index = chapterIndex.coerceIn(0, current.chapters.lastIndex)
        val anchor = ChapterAnchor(
            itemIndex = listState.firstVisibleItemIndex.coerceAtLeast(0),
            itemOffset = listState.firstVisibleItemScrollOffset.coerceAtLeast(0),
            fraction = chapterFraction,
        )
        chapterPositions[index] = anchor
        ReaderPrefsStore.savePosition(
            prefs,
            readerKey,
            ReaderPosition(index, anchor.itemIndex, anchor.itemOffset, anchor.fraction),
        )
        val pct = positionToProgress(index, anchor.fraction, current.chapters.size)
        if (syncServerProgress) {
            readerPersistScope.launch { runCatching { api.saveBookProgress(book.id, pct) } }
        }
    }

    fun stopSpeechInternal() {
        listenMode = false
        runCatching { ttsService?.stop() }
        ttsState = TtsUiState.IDLE
        ttsChunkIndex = -1
        ttsPlan = null
    }

    fun startSpeechForChapter(
        service: TtsService,
        current: ParsedEpub,
        index: Int,
        startBlockIndex: Int = 0,
    ) {
        val chapter = current.chapters.getOrNull(index) ?: return
        val fullPlan = buildSpeechPlan(chapter.blocks)
        val plan = if (startBlockIndex <= 0) fullPlan else sliceSpeechPlan(fullPlan, startBlockIndex)
        if (plan == null || plan.chunks.isEmpty()) {
            listenMode = false
            runCatching { service.stop() }
            ttsState = TtsUiState.IDLE
            ttsChunkIndex = -1
            ttsPlan = null
            notice = if (startBlockIndex > 0) "当前位置之后没有可朗读的内容" else "本章没有可朗读的内容"
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            runCatching { notifyPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS) }
        }
        runCatching { service.setRate(readerPrefs.speechRate) }
        runCatching { service.setVolume(readerPrefs.speechVolume) }
        ttsPlan = plan
        ttsChunkIndex = -1
        ttsState = TtsUiState.PLAYING
        listenMode = true
        service.startQueue(plan.chunks, chapter.title, book.title)
    }

    fun toggleSpeech() {
        val service = ttsService
        if (service == null) {
            notice = "语音服务尚未就绪"
            return
        }
        when (ttsState) {
            TtsUiState.PLAYING -> {
                runCatching { service.pause() }
                ttsState = TtsUiState.PAUSED
            }
            TtsUiState.PAUSED -> {
                runCatching { service.resume() }
                ttsState = TtsUiState.PLAYING
            }
            TtsUiState.IDLE -> {
                val current = parsed ?: return
                if (current.chapters.getOrNull(chapterIndex)?.blocks.isNullOrEmpty()) {
                    notice = "本章没有可朗读的内容"
                    return
                }
                startSpeechForChapter(service, current, chapterIndex)
            }
        }
    }

    fun goToChapter(target: Int, fromTts: Boolean = false, atEnd: Boolean = false) {
        val current = parsed ?: return
        if (target !in current.chapters.indices || target == chapterIndex) return
        menuBlockIndex = null
        if (!fromTts) {
            saveCurrentPosition()
            stopSpeechInternal()
        }
        val blockCount = current.chapters[target].blocks.size.coerceAtLeast(1)
        val remembered = if (atEnd || fromTts) null else chapterPositions[target]
        val anchor = when {
            atEnd -> ChapterAnchor(blockCount, 0, 1f)
            remembered != null -> ChapterAnchor(
                itemIndex = remembered.itemIndex.coerceIn(0, blockCount),
                itemOffset = remembered.itemOffset.coerceAtLeast(0),
                fraction = remembered.fraction.coerceIn(0f, 1f),
            )
            else -> ChapterAnchor(0, 0, 0f)
        }
        pendingRestore = anchor
        chapterFraction = anchor.fraction
        chapterIndex = target
    }

    fun jumpToProgress(progress: Int) {
        val current = parsed ?: return
        val total = current.chapters.size
        if (total <= 0) return
        val (targetChapter, fraction) = progressToPosition(progress, total)
        val blockCount = current.chapters.getOrNull(targetChapter)?.blocks?.size?.coerceAtLeast(1) ?: 1
        val anchor = ChapterAnchor((fraction * blockCount).toInt().coerceIn(0, blockCount), 0, fraction)
        if (targetChapter == chapterIndex) {
            pendingRestore = anchor
            chapterFraction = fraction
            scope.launch { runCatching { listState.scrollToItem(anchor.itemIndex, 0) } }
            return
        }
        saveCurrentPosition()
        stopSpeechInternal()
        pendingRestore = anchor
        chapterFraction = fraction
        chapterIndex = targetChapter
    }

    fun exitReader() {
        saveCurrentPosition()
        stopSpeechInternal()
        onBack()
    }

    fun cycleTheme() {
        val idx = READER_THEMES.indexOfFirst { it.key == readerPrefs.theme }.coerceAtLeast(0)
        val next = READER_THEMES[(idx + 1) % READER_THEMES.size]
        readerPrefs = readerPrefs.copy(theme = next.key)
    }

    fun cycleSpeechRate() {
        val idx = SPEECH_RATES.indexOfFirst { abs(it - readerPrefs.speechRate) < 0.01f }.coerceAtLeast(0)
        val next = SPEECH_RATES[(idx + 1) % SPEECH_RATES.size]
        readerPrefs = readerPrefs.copy(speechRate = next)
    }

    LaunchedEffect(readerPrefs) {
        ReaderPrefsStore.save(prefs, readerPrefs)
    }

    LaunchedEffect(readerPrefs.speechRate, readerPrefs.speechVolume, ttsService) {
        val service = ttsService ?: return@LaunchedEffect
        runCatching { service.setRate(readerPrefs.speechRate) }
        runCatching { service.setVolume(readerPrefs.speechVolume) }
    }

    LaunchedEffect(notice) {
        val message = notice ?: return@LaunchedEffect
        Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
        notice = null
    }

    DisposableEffect(activity, view) {
        view.keepScreenOn = true
        onDispose {
            view.keepScreenOn = false
            val window = activity?.window
            if (window != null) {
                val controller = WindowCompat.getInsetsController(window, view)
                controller.show(WindowInsetsCompat.Type.systemBars())
                controller.isAppearanceLightStatusBars = true
                controller.isAppearanceLightNavigationBars = true
            }
        }
    }

    LaunchedEffect(controlsVisible, theme.isDark) {
        val window = activity?.window ?: return@LaunchedEffect
        val controller = WindowCompat.getInsetsController(window, view)
        controller.isAppearanceLightStatusBars = !theme.isDark
        controller.isAppearanceLightNavigationBars = !theme.isDark
        if (!controlsVisible) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    DisposableEffect(Unit) {
        val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
                val svc = (service as? TtsService.LocalBinder)?.service() ?: return
                ttsService = svc
                svc.listener = object : TtsService.Listener {
                    override fun onEvent(event: String, index: Int) {
                        when (event) {
                            "start" -> if (listenMode) ttsState = TtsUiState.PLAYING
                            "resumed" -> if (listenMode || ttsState == TtsUiState.PAUSED) ttsState = TtsUiState.PLAYING
                            "chunk" -> if (listenMode || ttsState != TtsUiState.IDLE) {
                                ttsState = TtsUiState.PLAYING
                                ttsChunkIndex = index
                            }
                            "progress" -> if (ttsState != TtsUiState.IDLE) ttsState = TtsUiState.PLAYING
                            "downloading" -> if (index <= 0 && ttsState != TtsUiState.IDLE) {
                                notice = "首次听书正在下载离线语音模型（约 170MB），请稍候…"
                            }
                            "neural-fallback" -> if (ttsState != TtsUiState.IDLE) {
                                notice = "离线神经语音暂不可用，已切换系统语音继续朗读"
                            }
                            "paused" -> if (ttsState != TtsUiState.IDLE) ttsState = TtsUiState.PAUSED
                            "stopped" -> if (!listenMode) {
                                ttsState = TtsUiState.IDLE
                                ttsChunkIndex = -1
                            }
                            "done" -> {
                                ttsState = TtsUiState.IDLE
                                ttsChunkIndex = -1
                                ttsDoneTick += 1
                            }
                            "error" -> {
                                listenMode = false
                                ttsState = TtsUiState.IDLE
                                ttsChunkIndex = -1
                                ttsPlan = null
                                notice = "朗读失败，请稍后重试"
                            }
                            "no-engine" -> {
                                listenMode = false
                                ttsState = TtsUiState.IDLE
                                ttsChunkIndex = -1
                                ttsPlan = null
                                notice = "未找到可用的语音引擎，请先在系统设置中安装文字转语音引擎"
                            }
                            "no-voice" -> {
                                listenMode = false
                                ttsState = TtsUiState.IDLE
                                ttsChunkIndex = -1
                                ttsPlan = null
                                notice = "当前语音引擎缺少中文语音包，请安装后重试"
                            }
                        }
                    }
                }
            }

            override fun onServiceDisconnected(name: ComponentName?) {
                ttsService = null
                listenMode = false
                ttsState = TtsUiState.IDLE
                ttsChunkIndex = -1
            }
        }
        val bound = runCatching {
            context.bindService(Intent(context, TtsService::class.java), connection, Context.BIND_AUTO_CREATE)
        }.getOrDefault(false)
        onDispose {
            runCatching { ttsService?.stop() }
            runCatching { ttsService?.listener = null }
            if (bound) runCatching { context.unbindService(connection) }
            ttsService = null
        }
    }

    LaunchedEffect(readerKey, book.version, reloadKey) {
        loading = true
        loadingText = "正在打开书籍…"
        error = null
        stopSpeechInternal()
        ttsPlan = null
        try {
            val bookFormat = book.format ?: "epub"
            val file = bookCache.bookFile(readerKey, bookFormat)
            val cached = bookCache.info(readerKey)
            val stale = netdiskPath != null && BookCache.isStale(cached?.version, book.version)
            if (!bookCache.isCached(readerKey) || stale) {
                requestTransferNotification()
                TransferNotifications.start(
                    context,
                    TransferKind.DOWNLOAD,
                    "正在下载书籍",
                    "《${book.title}》准备下载…",
                )
                val temp = bookCache.newTempFile(readerKey)
                try {
                    loadingText = "正在下载全书…"
                    fun reportDownload(received: Long, total: Long?) {
                        val pct = if (total != null && total > 0) {
                            ((received * 100) / total).coerceIn(0, 100).toInt()
                        } else {
                            null
                        }
                        mainHandler.post {
                            loadingText = if (pct != null) "正在下载全书… $pct%" else "正在下载全书…"
                            TransferNotifications.update(
                                context,
                                TransferKind.DOWNLOAD,
                                "正在下载书籍",
                                "《${book.title}》${pct?.let { " $it%" } ?: " 下载中…"}",
                                pct?.toFloat(),
                            )
                        }
                    }
                    val version = if (netdiskPath != null) {
                        api.downloadNetdiskToFile(netdiskPath, temp) { received, total ->
                            reportDownload(received, total)
                        }
                        book.version
                    } else {
                        api.downloadBookToFile(book.id, temp) { received, total ->
                            reportDownload(received, total)
                        }.version
                    }
                    withContext(Dispatchers.IO) { bookCache.commit(readerKey, temp, version, bookFormat) }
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
            val result = withContext(Dispatchers.IO) { EpubParser.parse(file.readBytes()) }
            val total = result.chapters.size
            val saved = ReaderPrefsStore.loadPosition(prefs, readerKey)
            val anchor: ChapterAnchor
            val startChapter: Int
            if (saved != null && saved.chapterIndex in 0 until total) {
                startChapter = saved.chapterIndex
                val blocks = result.chapters[startChapter].blocks.size.coerceAtLeast(1)
                anchor = ChapterAnchor(
                    itemIndex = saved.itemIndex.coerceIn(0, blocks),
                    itemOffset = saved.itemOffset.coerceAtLeast(0),
                    fraction = saved.fraction.coerceIn(0f, 1f),
                )
            } else {
                val (idx, fraction) = progressToPosition(book.progress, total)
                startChapter = idx
                val blocks = result.chapters.getOrNull(startChapter)?.blocks?.size?.coerceAtLeast(1) ?: 1
                anchor = ChapterAnchor((fraction * blocks).toInt().coerceIn(0, blocks), 0, fraction)
            }
            chapterPositions.clear()
            chapterPositions[startChapter] = anchor
            chapterFraction = anchor.fraction
            pendingRestore = anchor
            chapterIndex = startChapter
            parsed = result
            loading = false
            if (syncServerProgress) {
                readerPersistScope.launch { runCatching { api.markBookReading(book.id) } }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: UnauthorizedException) {
            loading = false
            onUnauthorized()
        } catch (e: Throwable) {
            error = e.message ?: "打开书籍失败"
            loading = false
        }
    }

    LaunchedEffect(chapterIndex, parsed) {
        val current = parsed ?: return@LaunchedEffect
        val chapter = current.chapters.getOrNull(chapterIndex) ?: return@LaunchedEffect
        val blockCount = chapter.blocks.size.coerceAtLeast(1)
        val anchor = pendingRestore
        val targetIndex = anchor.itemIndex.coerceIn(0, blockCount)
        runCatching { listState.scrollToItem(targetIndex, anchor.itemOffset.coerceAtLeast(0)) }
        if (pendingTtsContinue) {
            pendingTtsContinue = false
            val service = ttsService
            if (service != null && listenMode) {
                startSpeechForChapter(service, current, chapterIndex)
            } else {
                listenMode = false
            }
        }
        delay(80)
        snapshotFlow {
            Triple(
                listState.firstVisibleItemIndex,
                listState.firstVisibleItemScrollOffset,
                listState.canScrollForward,
            )
        }.distinctUntilChanged().collectLatest { (index, offset) ->
            val first = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.index == index }
            val itemFraction = if (first != null && first.size > 0) {
                (offset.toFloat() / first.size).coerceIn(0f, 1f)
            } else {
                0f
            }
            val computed = if (!listState.canScrollForward) {
                1f
            } else {
                ((index + itemFraction) / blockCount).coerceIn(0f, 1f)
            }
            chapterFraction = computed
            val pos = ChapterAnchor(index, offset, computed)
            chapterPositions[chapterIndex] = pos
            delay(700)
            ReaderPrefsStore.savePosition(
                prefs,
                readerKey,
                ReaderPosition(chapterIndex, pos.itemIndex, pos.itemOffset, pos.fraction),
            )
            val pct = positionToProgress(chapterIndex, computed, current.chapters.size)
            if (syncServerProgress) {
                runCatching { api.saveBookProgress(book.id, pct) }
            }
        }
    }

    LaunchedEffect(ttsDoneTick) {
        if (ttsDoneTick == 0 || !listenMode) return@LaunchedEffect
        val current = parsed ?: return@LaunchedEffect
        if (chapterIndex < current.chapters.lastIndex) {
            pendingTtsContinue = true
            goToChapter(chapterIndex + 1, fromTts = true)
        } else {
            listenMode = false
            runCatching { ttsService?.stop() }
            ttsPlan = null
            notice = "已朗读到最后一章"
        }
    }

    LaunchedEffect(readerPrefs.autoScrollSpeed, chapterIndex, parsed, loading) {
        val current = parsed ?: return@LaunchedEffect
        val speed = readerPrefs.autoScrollSpeed
        if (speed <= 0 || loading) return@LaunchedEffect
        val dpPerSecond = when (speed) {
            1 -> 18f
            2 -> 32f
            else -> 56f
        }
        val pxPerTick = dpPerSecond * context.resources.displayMetrics.density / 30f
        while (isActive) {
            delay(33)
            if (controlsVisible) continue
            if (!listState.canScrollForward) {
                if (chapterIndex < current.chapters.lastIndex) {
                    goToChapter(chapterIndex + 1)
                } else {
                    readerPrefs = readerPrefs.copy(autoScrollSpeed = 0)
                    notice = "已读到末尾，自动滚动已关闭"
                }
                break
            }
            listState.scrollBy(pxPerTick)
        }
    }

    BackHandler {
        when {
            showSettings -> showSettings = false
            drawerState.isOpen -> scope.launch { drawerState.close() }
            !controlsVisible -> controlsVisible = true
            else -> exitReader()
        }
    }

    val current = parsed
    val chapterCount = current?.chapters?.size ?: 0
    val activeChapter = current?.chapters?.getOrNull(chapterIndex)
    val tocEntries = remember(current) { current?.let { buildTocEntries(it) }.orEmpty() }
    val progressPercent = seekPreview ?: positionToProgress(chapterIndex, chapterFraction, chapterCount)
    val marginDp = marginHorizontalDp(readerPrefs.margin)
    val chunkText = ttsPlan?.chunks?.getOrNull(ttsChunkIndex).orEmpty()
    val chunkCount = ttsPlan?.chunks?.size ?: 0
    val speakingBlockIndex = if (ttsState != TtsUiState.IDLE && ttsChunkIndex >= 0) {
        ttsPlan?.blockIndices?.getOrNull(ttsChunkIndex) ?: -1
    } else {
        -1
    }
    val speakingRange = if (ttsState != TtsUiState.IDLE && ttsChunkIndex >= 0) {
        ttsPlan?.chunkRanges?.getOrNull(ttsChunkIndex)
    } else {
        null
    }

    LaunchedEffect(speakingBlockIndex, ttsState) {
        if (ttsState != TtsUiState.PLAYING || speakingBlockIndex < 0) return@LaunchedEffect
        val blocksSize = parsed?.chapters?.getOrNull(chapterIndex)?.blocks?.size ?: return@LaunchedEffect
        if (speakingBlockIndex > blocksSize) return@LaunchedEffect
        if (listState.layoutInfo.visibleItemsInfo.none { it.index == speakingBlockIndex }) {
            runCatching { listState.animateScrollToItem(speakingBlockIndex) }
        }
    }

    ModalNavigationDrawer(
        drawerState = drawerState,
        gesturesEnabled = current != null && !loading,
        drawerContent = {
            ModalDrawerSheet(
                modifier = Modifier.width(320.dp),
                drawerContainerColor = theme.panel,
                drawerContentColor = theme.fg,
            ) {
                ReaderTocContent(
                    theme = theme,
                    bookTitle = current?.title ?: book.title,
                    author = current?.author,
                    toc = tocEntries,
                    currentChapter = chapterIndex,
                    progressPercent = positionToProgress(chapterIndex, chapterFraction, chapterCount),
                    onSelect = { entry ->
                        scope.launch { drawerState.close() }
                        if (entry.chapterIndex == chapterIndex) {
                            scope.launch { runCatching { listState.animateScrollToItem(0) } }
                        } else {
                            goToChapter(entry.chapterIndex)
                        }
                    },
                )
            }
        },
    ) {
        Column(Modifier.fillMaxSize().background(theme.bg).safeDrawingPadding()) {
            AnimatedVisibility(visible = controlsVisible) {
                ReaderTopBar(
                    bookTitle = current?.title ?: book.title,
                    subtitle = activeChapter?.title ?: current?.author.orEmpty(),
                    theme = theme,
                    ttsState = ttsState,
                    ttsAvailable = ttsService != null,
                    onBack = { exitReader() },
                    onToggleSpeech = { toggleSpeech() },
                    onOpenToc = { scope.launch { runCatching { drawerState.open() } } },
                    onOpenSettings = { showSettings = true },
                    onCycleTheme = { cycleTheme() },
                    onStopSpeech = { stopSpeechInternal() },
                )
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .background(theme.bg),
            ) {
                when {
                    loading -> Column(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.Center,
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        CircularProgressIndicator(color = theme.fg)
                        Spacer(Modifier.height(12.dp))
                        Text(loadingText, color = theme.sub)
                    }
                    error != null -> Column(
                        modifier = Modifier.fillMaxSize().padding(24.dp),
                        verticalArrangement = Arrangement.Center,
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            text = error ?: "",
                            color = theme.fg,
                            textAlign = TextAlign.Center,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        Spacer(Modifier.height(16.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            ReaderPillButton("重试", enabled = true, theme = theme) { reloadKey += 1 }
                            ReaderPillButton("返回", enabled = true, theme = theme) { exitReader() }
                        }
                    }
                    current != null && activeChapter != null -> {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .fillMaxSize()
                                .pointerInput(controlsVisible, chapterIndex, current) {
                                    detectTapGestures(onTap = { offset ->
                                        if (controlsVisible) {
                                            controlsVisible = false
                                            return@detectTapGestures
                                        }
                                        val width = size.width.toFloat()
                                        val page = (listState.layoutInfo.viewportSize.height * 0.82f).coerceAtLeast(200f)
                                        when {
                                            offset.x < width * 0.3f -> scope.launch {
                                                if (listState.canScrollBackward) {
                                                    runCatching { listState.animateScrollBy(-page) }
                                                } else if (chapterIndex > 0) {
                                                    goToChapter(chapterIndex - 1, atEnd = true)
                                                }
                                            }
                                            offset.x > width * 0.7f -> scope.launch {
                                                if (listState.canScrollForward) {
                                                    runCatching { listState.animateScrollBy(page) }
                                                } else if (chapterIndex < current.chapters.size - 1) {
                                                    goToChapter(chapterIndex + 1)
                                                }
                                            }
                                            else -> controlsVisible = true
                                        }
                                    }, onLongPress = { offset ->
                                        val chapter = current.chapters.getOrNull(chapterIndex) ?: return@detectTapGestures
                                        val hit = listState.layoutInfo.visibleItemsInfo.firstOrNull { item ->
                                            offset.y >= item.offset && offset.y < item.offset + item.size
                                        }
                                        val index = hit?.index ?: return@detectTapGestures
                                        if (index in chapter.blocks.indices && chapter.blocks[index] is EpubBlock.Text) {
                                            menuOffset = IntOffset(offset.x.roundToInt(), offset.y.roundToInt())
                                            menuBlockIndex = index
                                        }
                                    })
                                },
                            contentPadding = PaddingValues(horizontal = marginDp.dp, vertical = 18.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            itemsIndexed(activeChapter.blocks) { index, block ->
                                when (block) {
                                    is EpubBlock.Text -> ReaderTextBlock(
                                        block = block,
                                        prefs = readerPrefs,
                                        theme = theme,
                                        highlightRange = if (speakingBlockIndex == index) speakingRange else null,
                                    )
                                    is EpubBlock.Image -> ReaderImageBlock(
                                        bytes = current.images[block.path],
                                        alt = block.alt,
                                        theme = theme,
                                        onOpen = { bitmap -> previewImage = bitmap to (block.alt ?: "插图") },
                                    )
                                }
                            }
                            item(key = "chapter-footer") {
                                Column(
                                    modifier = Modifier.fillMaxWidth().padding(top = 16.dp, bottom = 12.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    Text("— 本章完 —", color = theme.sub, style = MaterialTheme.typography.labelSmall)
                                    Spacer(Modifier.height(12.dp))
                                    if (chapterIndex < chapterCount - 1) {
                                        ReaderPillButton(
                                            text = "下一章：${current.chapters[chapterIndex + 1].title}",
                                            enabled = true,
                                            theme = theme,
                                        ) { goToChapter(chapterIndex + 1) }
                                    } else {
                                        Text("已读到最后一章", color = theme.sub, style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                            }
                        }
                    }
                    else -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text("暂无内容", color = theme.sub)
                    }
                }

                val contextMenuBlock = menuBlockIndex
                if (current != null && activeChapter != null && contextMenuBlock != null) {
                    val blockText = (activeChapter.blocks.getOrNull(contextMenuBlock) as? EpubBlock.Text)?.text.orEmpty()
                    ReaderTextContextMenu(
                        offset = menuOffset,
                        theme = theme,
                        ttsAvailable = ttsService != null,
                        onStartSpeech = {
                            menuBlockIndex = null
                            val service = ttsService
                            if (service == null) {
                                notice = "语音服务尚未就绪"
                            } else {
                                startSpeechForChapter(service, current, chapterIndex, contextMenuBlock)
                            }
                        },
                        onCopy = {
                            menuBlockIndex = null
                            if (blockText.isNotBlank()) {
                                val clipboard = context.getSystemService(ClipboardManager::class.java)
                                clipboard?.setPrimaryClip(ClipData.newPlainText("段落", blockText))
                                notice = "已复制本段"
                            }
                        },
                        onDismiss = { menuBlockIndex = null },
                    )
                }
            }

            if (ttsState != TtsUiState.IDLE) {
                Box(modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp)) {
                    TtsMiniBar(
                        theme = theme,
                        state = ttsState,
                        chapterTitle = activeChapter?.title ?: book.title,
                        chunkText = chunkText,
                        chunkIndex = ttsChunkIndex,
                        chunkCount = chunkCount,
                        speechRate = readerPrefs.speechRate,
                        onToggle = { toggleSpeech() },
                        onPrev = { ttsService?.skipPrevious() },
                        onNext = { ttsService?.skipNext() },
                        onStop = { stopSpeechInternal() },
                        onCycleRate = { cycleSpeechRate() },
                    )
                }
            }

            AnimatedVisibility(visible = controlsVisible && current != null && activeChapter != null) {
                ReaderBottomBar(
                    theme = theme,
                    chapterTitle = activeChapter?.title ?: book.title,
                    chapterIndex = chapterIndex,
                    chapterCount = chapterCount,
                    progressPercent = progressPercent,
                    sliderValue = progressPercent / 100f,
                    onSliderChange = { value ->
                        seekPreview = (value * 100f).roundToInt().coerceIn(0, 100)
                    },
                    onSliderFinished = {
                        val target = seekPreview
                        seekPreview = null
                        if (target != null) jumpToProgress(target)
                    },
                    onPrevChapter = { goToChapter(chapterIndex - 1) },
                    onNextChapter = { goToChapter(chapterIndex + 1) },
                )
            }
        }
    }

    if (showSettings) {
        ReaderSettingsSheet(
            prefs = readerPrefs,
            onChange = { updated ->
                if (updated.autoScrollSpeed > 0 && readerPrefs.autoScrollSpeed == 0) {
                    notice = "隐藏控制栏后开始自动滚动"
                }
                readerPrefs = updated
            },
            onDismiss = { showSettings = false },
        )
    }

    previewImage?.let { (bitmap, label) ->
        ReaderImageDialog(bitmap = bitmap, label = label, onDismiss = { previewImage = null })
    }
}

private fun buildTocEntries(parsed: ParsedEpub): List<ReaderTocEntry> {
    val chapterIndexByPath = HashMap<String, Int>()
    parsed.chapters.forEachIndexed { index, chapter -> chapterIndexByPath[chapter.path] = index }
    val resolved = parsed.toc.mapNotNull { item ->
        val index = chapterIndexByPath[item.path] ?: return@mapNotNull null
        ReaderTocEntry(label = item.label, chapterIndex = index, depth = item.depth)
    }
    if (resolved.isNotEmpty()) return resolved
    return parsed.chapters.mapIndexed { index, chapter ->
        ReaderTocEntry(label = chapter.title, chapterIndex = index, depth = 0)
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
