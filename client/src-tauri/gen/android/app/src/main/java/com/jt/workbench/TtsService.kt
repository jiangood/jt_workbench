package com.jt.workbench

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.MediaPlayer
import android.media.audiofx.LoudnessEnhancer
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.log10
import kotlin.math.roundToInt

/**
 * 原生语音合成（听书）。
 *
 * <p>朗读队列放在原生侧，网页只需在开始/续读下一章时把切好的文本发过来；后台播放时
 * WebView 的 JS 定时器可能被节流，但每句读完由原生直接续读，不依赖网页回调。</p>
 *
 * <p>优先使用免费开源的端侧神经语音 sherpa-onnx + MeloTTS 中文模型（首次听书时按需下载约 170MB
 * 模型到应用私有目录，离线可用）；模型不可用或合成失败时回退到系统 TextToSpeech 引擎。</p>
 *
 * <p>句子合成到临时 WAV 后用 MediaPlayer + LoudnessEnhancer 播放，以便走媒体音量流并支持
 * 音量增强；合成或播放器不可用时回退到 TextToSpeech 直接朗读。</p>
 *
 * <p>前台服务 + 常亮锁保证锁屏/切后台后继续朗读，通知栏提供暂停/继续/停止。</p>
 */
class TtsService : Service() {

    companion object {
        const val ACTION_START = "com.jt.workbench.tts.START"
        const val ACTION_TOGGLE = "com.jt.workbench.tts.TOGGLE"
        const val ACTION_PREV = "com.jt.workbench.tts.PREV"
        const val ACTION_NEXT = "com.jt.workbench.tts.NEXT"
        const val ACTION_STOP = "com.jt.workbench.tts.STOP"

        private const val CHANNEL_ID = "jt_tts"
        private const val NOTIFICATION_ID = 4101
        private const val TAG = "JtTts"
        private const val TTS_DIR = "tts"
        private const val MIN_VOLUME = 1.0f
        private const val MAX_VOLUME = 2.0f
        private const val NEURAL_MODEL_DIR = "tts/vits-melo-tts-zh_en"
        private const val NEURAL_TASK_ID = "tts-melo-model"
        private const val NEURAL_MODEL_REVISION = "a0d5c6a264c0ef92d70d8661d8cc502d79627cd6"
        private val NEURAL_MODEL_FILES = listOf(
            // 实测 int8 量化模型在 CPU 上反而比 fp32 慢数倍（RTF 约 2.8 vs 0.44），因此使用 fp32
            ModelFile("model.onnx", 170429550L, "bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d"),
            ModelFile("lexicon.txt", 6837671L, "7236884b02435ac5d10cf69b4be40a61b45aa676b5300f0e412f185748fee528"),
            ModelFile("tokens.txt", 655L, "d18664a7e12bd7ea1022ddaf951e534e136815016c5a809d6b64156bffb4369d"),
            ModelFile("date.fst", 59154L, "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718"),
            ModelFile("number.fst", 64482L, "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd"),
            ModelFile("phone.fst", 88630L, "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7"),
            ModelFile("new_heteronym.fst", 21974L, "ca14b2127e27baa571664e4bb791e143e7425f56a6bc29db08d74f97e6aa4e29"),
        )
        private val NEURAL_MODEL_BASES = listOf(
            "https://hf-mirror.com/csukuangfj/vits-melo-tts-zh_en/resolve/$NEURAL_MODEL_REVISION/",
            "https://huggingface.co/csukuangfj/vits-melo-tts-zh_en/resolve/$NEURAL_MODEL_REVISION/",
        )

        private fun neuralModelTaskSpec(): DownloadTaskSpec = DownloadTaskSpec(
            id = NEURAL_TASK_ID,
            title = "正在下载离线语音模型",
            destDir = NEURAL_MODEL_DIR,
            files = NEURAL_MODEL_FILES.map { entry ->
                DownloadFileSpec(
                    name = entry.name,
                    urls = NEURAL_MODEL_BASES.map { base -> base + entry.name },
                    size = entry.size,
                    sha256 = entry.sha256,
                )
            },
            completionTitle = "离线语音模型已就绪",
            completionText = "下次听书将使用离线神经语音，无须重新下载",
            failureTitle = "离线语音模型下载失败",
            cleanDestination = true,
        )
    }

    private data class ModelFile(val name: String, val size: Long, val sha256: String)

    interface Listener {
        fun onEvent(event: String, index: Int)
    }

    inner class LocalBinder : Binder() {
        fun service(): TtsService = this@TtsService
    }

    private data class SynthClip(
        val index: Int,
        val id: String,
        val file: File,
        var ready: Boolean = false
    )

    private val binder = LocalBinder()
    private val main = Handler(Looper.getMainLooper())

    private var tts: TextToSpeech? = null
    private var ready = false
    private var unsupported = false
    private var unsupportedReason = "no-engine"
    private var pendingPlay = false
    private val triedEngines = mutableSetOf<String>()
    private var anyEngine = false
    private var engineGeneration = 0

    /* ---------------- 端侧神经语音 ---------------- */

    private val neuralExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "jt-neural-tts").apply { isDaemon = true }
    }
    private var neuralTts: OfflineTts? = null
    private var neuralMode = false
    private var neuralLoading = false
    private var neuralUnavailable = false
    private var neuralModelVerified = false
    private var prepareToken = 0
    private var downloadPercent = -1
    private var downloadListener: DownloadListener? = null

    private val chunks = ArrayList<String>()
    private var cursor = 0
    private var speaking = false
    private var waiting = false
    private var paused = false
    private var rate = 1.0f
    private var label = ""
    private var bookTitle = ""
    private var runId = 0

    /* ---------------- 音频输出 ---------------- */

    private val audioAttributes: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    private val audioManager: AudioManager? by lazy { getSystemService(AudioManager::class.java) }

    private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { change ->
        main.post { handleAudioFocusChange(change) }
    }

    private var focusRequest: AudioFocusRequest? = null
    private var focusHeld = false
    private var pausedByFocus = false

    private var volumeGain = MIN_VOLUME
    private var directFallback = false
    private var directUtterance = ""
    private var synthEpoch = 0
    private var synthSeq = 0
    private var currentSynth: SynthClip? = null
    private var prefetch: SynthClip? = null
    private var player: MediaPlayer? = null
    private var enhancer: LoudnessEnhancer? = null
    private var currentPlayFile: File? = null

    private var mediaSession: MediaSession? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false

    var listener: Listener? = null

    override fun onCreate() {
        super.onCreate()
        cleanupTempFiles()
        createChannel()
        setupMediaSession()
        initEngine(null)
    }

    /** 初始化指定引擎；null 表示系统默认引擎 */
    private fun initEngine(engine: String?) {
        try {
            tts?.shutdown()
        } catch (_: Exception) {
        }
        tts = null
        triedEngines.add(engine ?: "")
        val generation = ++engineGeneration
        Log.i(TAG, "初始化语音引擎：${engine ?: "系统默认"}")
        try {
            tts = if (engine.isNullOrBlank()) {
                TextToSpeech(this) { status -> main.post { onTtsInit(status, null, generation) } }
            } else {
                TextToSpeech(this, { status ->
                    main.post { onTtsInit(status, engine, generation) }
                }, engine)
            }
        } catch (e: Exception) {
            Log.w(TAG, "创建 TextToSpeech 失败：${engine ?: "系统默认"}", e)
            main.post { tryNextEngine() }
        }
    }

    /** 当前引擎不可用：换下一个系统引擎；全部试完再提示 */
    private fun tryNextEngine() {
        val next = try {
            tts?.getEngines()?.map { it.name }?.firstOrNull { it !in triedEngines }
        } catch (e: Exception) {
            Log.w(TAG, "读取语音引擎列表失败", e)
            null
        }
        if (next != null) {
            initEngine(next)
            return
        }
        markUnsupported(if (anyEngine) "no-voice" else "no-engine")
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> main.post { if (speaking || paused || waiting) ensureForeground() }
            ACTION_TOGGLE -> main.post { if (paused) resume() else pause() }
            ACTION_PREV -> main.post { skipPrevious() }
            ACTION_NEXT -> main.post { skipNext() }
            ACTION_STOP -> main.post { stop() }
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // 和媒体播放一样：划掉最近任务后朗读继续，由通知栏 / 锁屏控制停止
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        runId += 1
        cancelNeuralPrepare()
        directUtterance = ""
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        try {
            tts?.stop()
        } catch (_: Exception) {
        }
        try {
            tts?.shutdown()
        } catch (_: Exception) {
        }
        tts = null
        ready = false
        try {
            neuralTts?.release()
        } catch (_: Exception) {
        }
        neuralTts = null
        neuralMode = false
        try {
            neuralExecutor.shutdownNow()
        } catch (_: Exception) {
        }
        releaseWakeLock()
        mediaSession?.isActive = false
        mediaSession?.release()
        mediaSession = null
        super.onDestroy()
    }

    fun isReady(): Boolean = speechReady()

    /* ---------------- 队列控制 ---------------- */

    fun startQueue(list: List<String>, title: String, bookTitle: String = "") {
        if (list.isEmpty()) return
        if (unsupported) {
            // 用户可能刚安装了语音引擎：重新扫描一次
            unsupported = false
            triedEngines.clear()
            anyEngine = false
            ready = false
            initEngine(null)
        }
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        directFallback = false
        pausedByFocus = false
        neuralUnavailable = false
        label = title
        this.bookTitle = bookTitle
        chunks.clear()
        chunks.addAll(list)
        cursor = 0
        paused = false
        speaking = true
        waiting = false
        pendingPlay = false
        runId += 1
        acquireWakeLock()
        ensureForeground()
        if (!speaking) return
        ensureStarted()
        playOrPrepare()
        updateNotification()
        emit("start")
    }

    fun appendQueue(list: List<String>, title: String, bookTitle: String = "") {
        if (list.isEmpty()) return
        if (title.isNotBlank()) label = title
        if (bookTitle.isNotBlank()) this.bookTitle = bookTitle
        val idle = !speaking && !paused
        if (cursor >= chunks.size) {
            chunks.clear()
            cursor = 0
        }
        chunks.addAll(list)
        if (idle) {
            releasePlayer()
            cancelPendingSynth()
            directFallback = false
            paused = false
            pausedByFocus = false
            waiting = false
            speaking = true
            pendingPlay = false
            runId += 1
            acquireWakeLock()
            ensureForeground()
            if (!speaking) return
            ensureStarted()
            playOrPrepare()
            emit("start")
        }
        updateNotification()
    }

    /** 当前是否具备开始朗读的条件：神经语音已就绪，或系统语音引擎已就绪且不在准备神经语音 */
    private fun speechReady(): Boolean = !neuralLoading && (neuralMode || ready)

    private fun playOrPrepare() {
        if (neuralMode) {
            requestAudioFocus()
            playCurrent()
            return
        }
        if (neuralUnavailable) {
            if (ready) {
                requestAudioFocus()
                playCurrent()
            } else {
                pendingPlay = true
            }
            return
        }
        prepareNeuralThenPlay()
    }

    private fun prepareNeuralThenPlay() {
        cancelNeuralPrepare()
        val rid = runId
        val token = prepareToken
        // JNI 库只打包了 arm64-v8a；其他 ABI 直接走系统语音，避免白下载模型
        if (!neuralAbiSupported()) {
            neuralLoading = true
            handleNeuralUnavailable(rid, token)
            return
        }
        if (neuralModelInstalled()) {
            neuralLoading = true
            downloadPercent = -1
            updateNotification()
            loadNeuralAsync(rid, token)
            return
        }
        enqueueNeuralDownload(rid, token)
    }

    private fun enqueueNeuralDownload(rid: Int, token: Int) {
        neuralLoading = true
        downloadPercent = 0
        emit("downloading", 0)
        updateNotification()
        val listener = object : DownloadListener {
            override fun onDownloadState(snapshot: DownloadSnapshot) {
                main.post {
                    if (rid != runId || token != prepareToken) return@post
                    when (snapshot.status) {
                        DownloadStatus.QUEUED, DownloadStatus.DOWNLOADING -> {
                            neuralLoading = true
                            downloadPercent = snapshot.percent.coerceIn(0, 100)
                            emit("downloading", downloadPercent)
                            updateNotification()
                        }
                        DownloadStatus.COMPLETED -> {
                            detachDownloadListener()
                            downloadPercent = -1
                            if (neuralModelInstalled()) {
                                // 下载服务已逐个文件校验大小与 SHA-256
                                neuralModelVerified = true
                                loadNeuralAsync(rid, token)
                            } else {
                                handleNeuralUnavailable(rid, token)
                            }
                        }
                        DownloadStatus.FAILED, DownloadStatus.CANCELLED -> {
                            detachDownloadListener()
                            handleNeuralUnavailable(rid, token)
                        }
                    }
                }
            }
        }
        downloadListener = listener
        val snapshot = DownloadService.enqueue(
            applicationContext,
            neuralModelTaskSpec(),
            listener,
        )
        if (snapshot.status == DownloadStatus.QUEUED || snapshot.status == DownloadStatus.DOWNLOADING) {
            downloadPercent = snapshot.percent.coerceIn(0, 100)
            emit("downloading", downloadPercent)
            updateNotification()
        }
    }

    private fun loadNeuralAsync(rid: Int, token: Int) {
        neuralLoading = true
        neuralExecutor.execute {
            val dir = neuralModelDir()
            var corrupt = false
            // 校验完整 SHA-256，避免上次中断/异常残留的同尺寸损坏模型被交给原生引擎导致闪退
            if (!neuralModelVerified) {
                val invalid = NEURAL_MODEL_FILES.filter { entry ->
                    val file = File(dir, entry.name)
                    !file.isFile || file.length() != entry.size || !verifyFileSha256(file, entry.sha256)
                }
                if (invalid.isNotEmpty()) {
                    corrupt = true
                    Log.w(TAG, "离线神经语音模型校验失败，清理并重新下载：${invalid.joinToString(",") { it.name }}")
                    invalid.forEach { entry ->
                        try {
                            File(dir, entry.name).delete()
                        } catch (_: Exception) {
                        }
                    }
                } else {
                    neuralModelVerified = true
                }
            }
            var loaded: OfflineTts? = null
            if (!corrupt) {
                try {
                    loaded = createNeuralTts(dir)
                } catch (t: Throwable) {
                    Log.e(TAG, "初始化离线神经语音失败", t)
                }
            }
            if (rid != runId || token != prepareToken) {
                try {
                    loaded?.release()
                } catch (_: Exception) {
                }
                return@execute
            }
            main.post {
                if (rid != runId || token != prepareToken) {
                    try {
                        loaded?.release()
                    } catch (_: Exception) {
                    }
                    return@post
                }
                neuralLoading = false
                downloadPercent = -1
                pendingPlay = false
                if (loaded != null) {
                    try {
                        neuralTts?.release()
                    } catch (_: Exception) {
                    }
                    neuralTts = loaded
                    neuralMode = true
                    neuralUnavailable = false
                    updateNotification()
                    if (speaking && !paused) {
                        requestAudioFocus()
                        playCurrent()
                    }
                } else if (corrupt) {
                    neuralModelVerified = false
                    enqueueNeuralDownload(rid, token)
                } else {
                    handleNeuralUnavailable(rid, token)
                }
            }
        }
    }

    private fun handleNeuralUnavailable(rid: Int, token: Int) {
        if (rid != runId || token != prepareToken) return
        neuralLoading = false
        downloadPercent = -1
        pendingPlay = false
        neuralMode = false
        neuralUnavailable = true
        Log.w(TAG, "离线神经语音不可用，回退系统语音")
        emit("neural-fallback")
        updateNotification()
        if (speaking && !paused) {
            if (ready) {
                requestAudioFocus()
                playCurrent()
            } else {
                pendingPlay = true
                if (unsupported) emit(unsupportedReason)
            }
        }
    }

    private fun detachDownloadListener() {
        downloadListener?.let { DownloadService.removeListener(NEURAL_TASK_ID, it) }
        downloadListener = null
    }

    private fun cancelNeuralPrepare() {
        prepareToken += 1
        neuralLoading = false
        downloadPercent = -1
        detachDownloadListener()
    }

    private fun neuralAbiSupported(): Boolean =
        Build.SUPPORTED_ABIS.any { it == "arm64-v8a" }

    private fun neuralModelDir(): File = File(filesDir, NEURAL_MODEL_DIR)

    /** 快速检查模型文件是否齐全且尺寸正确；完整 SHA-256 在后台加载前校验 */
    private fun neuralModelInstalled(): Boolean {
        if (neuralModelVerified) return true
        val dir = neuralModelDir()
        return NEURAL_MODEL_FILES.all { entry ->
            val file = File(dir, entry.name)
            file.isFile && file.length() == entry.size
        }
    }

    private fun createNeuralTts(dir: File): OfflineTts {
        val config = OfflineTtsConfig(
            model = OfflineTtsModelConfig(
                vits = OfflineTtsVitsModelConfig(
                    model = File(dir, "model.onnx").absolutePath,
                    lexicon = File(dir, "lexicon.txt").absolutePath,
                    tokens = File(dir, "tokens.txt").absolutePath,
                ),
                numThreads = 4,
                debug = false,
                provider = "cpu",
            ),
            ruleFsts = listOf("phone.fst", "date.fst", "number.fst", "new_heteronym.fst")
                .joinToString(",") { File(dir, it).absolutePath },
            maxNumSentences = 1,
            silenceScale = 0.2f,
        )
        return OfflineTts(config = config)
    }

    /** 标记为已启动服务：解绑 Activity 后仍继续后台朗读 */
    private fun ensureStarted() {
        try {
            startService(Intent(this, TtsService::class.java).setAction(ACTION_START))
        } catch (_: Exception) {
        }
    }

    /** 上一句 / 下一句（通知栏、锁屏与前端迷你条共用） */
    fun skipPrevious() {
        skipTo(cursor - 1, restartAtEdge = true)
    }

    fun skipNext() {
        skipTo(cursor + 1, restartAtEdge = false)
    }

    private fun skipTo(target: Int, restartAtEdge: Boolean) {
        if (chunks.isEmpty() || (!speaking && !paused)) return
        val clamped = target.coerceIn(0, chunks.size - 1)
        if (clamped == cursor && !restartAtEdge) return
        cursor = clamped
        releasePlayer()
        cancelPendingSynth()
        if (speaking && !paused) {
            if (!speechReady()) {
                pendingPlay = true
                updateNotification()
                return
            }
            playCurrent()
        } else {
            updateNotification()
        }
    }

    fun pause() {
        if ((!speaking && !waiting) || paused) return
        pausedByFocus = false
        abandonAudioFocus()
        pauseInternal()
    }

    private fun pauseInternal() {
        if ((!speaking && !waiting) || paused) return
        paused = true
        val mp = player
        if (mp != null) {
            try {
                if (mp.isPlaying) mp.pause()
            } catch (_: Exception) {
            }
        } else {
            // 当前句还在合成或系统直读：取消后由 resume() 重新开始当前句
            cancelPendingSynth()
        }
        updateNotification()
        emit("paused")
    }

    fun resume() {
        if (!paused) return
        pausedByFocus = false
        resumeInternal()
    }

    private fun resumeInternal() {
        if (!paused) return
        paused = false
        if (cursor < chunks.size) {
            speaking = true
            waiting = false
            requestAudioFocus()
            val mp = player
            if (mp != null) {
                try {
                    mp.start()
                    prefetchNext()
                } catch (_: Exception) {
                    releasePlayer()
                    playCurrent()
                }
            } else {
                playCurrent()
            }
        }
        updateNotification()
        emit("resumed")
    }

    fun stop() {
        val wasActive = speaking || waiting || paused
        speaking = false
        waiting = false
        paused = false
        pendingPlay = false
        pausedByFocus = false
        chunks.clear()
        cursor = 0
        label = ""
        bookTitle = ""
        directUtterance = ""
        runId += 1
        cancelNeuralPrepare()
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        if (wasActive) emit("stopped")
        stopSelf()
    }

    fun setRate(value: Float) {
        rate = value.coerceIn(0.5f, 2.0f)
        try {
            tts?.setSpeechRate(rate)
        } catch (_: Exception) {
        }
        // 预合成的下一句是旧语速：丢弃并取消，下一句按新语速重新合成
        val hadPrefetch = prefetch != null
        if (hadPrefetch) {
            discardPrefetch()
            if (!neuralMode) {
                try {
                    tts?.stop()
                } catch (_: Exception) {
                }
            }
        }
        if (!directFallback && hadPrefetch && speaking && !paused &&
            player == null && currentSynth == null && cursor < chunks.size
        ) {
            playCurrent()
        }
    }

    fun setVolume(value: Float) {
        volumeGain = value.coerceIn(MIN_VOLUME, MAX_VOLUME)
        applyVolumeGain()
    }

    /* ---------------- 语音引擎 ---------------- */

    private fun onTtsInit(status: Int, requestedEngine: String?, generation: Int) {
        if (generation != engineGeneration) return
        val engine = tts
        if (status != TextToSpeech.SUCCESS || engine == null) {
            Log.w(TAG, "语音引擎初始化失败：${requestedEngine ?: "系统默认"} status=$status")
            tryNextEngine()
            return
        }
        anyEngine = true
        Log.i(TAG, "语音引擎已连接：${engine.defaultEngine ?: requestedEngine ?: "系统默认"}")
        try {
            engine.setAudioAttributes(audioAttributes)
        } catch (_: Exception) {
        }
        var language = try {
            engine.setLanguage(Locale.SIMPLIFIED_CHINESE)
        } catch (_: Exception) {
            TextToSpeech.LANG_NOT_SUPPORTED
        }
        if (language == TextToSpeech.LANG_MISSING_DATA || language == TextToSpeech.LANG_NOT_SUPPORTED) {
            language = try {
                engine.setLanguage(Locale.CHINESE)
            } catch (_: Exception) {
                TextToSpeech.LANG_NOT_SUPPORTED
            }
        }
        Log.i(TAG, "中文语音支持结果：$language")
        if (language == TextToSpeech.LANG_MISSING_DATA || language == TextToSpeech.LANG_NOT_SUPPORTED) {
            Log.w(TAG, "引擎 ${engine.defaultEngine ?: requestedEngine ?: "系统默认"} 不支持中文")
            tryNextEngine()
            return
        }
        try {
            engine.setSpeechRate(rate)
        } catch (_: Exception) {
        }
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {
                main.post {
                    if (directUtterance.isNotBlank() && utteranceId == directUtterance) {
                        emit("start")
                    }
                }
            }

            override fun onDone(utteranceId: String?) {
                main.post { onUtteranceDone(utteranceId) }
            }

            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) {
                main.post { onUtteranceError(utteranceId) }
            }

            override fun onError(utteranceId: String?, errorCode: Int) {
                main.post { onUtteranceError(utteranceId) }
            }

            override fun onStop(utteranceId: String?, interrupted: Boolean) {
                // 暂停 / 停止时主动调用 stop() 触发，不需要处理
            }
        })
        ready = true
        emit("ready")
        if (pendingPlay && speaking && !paused && !neuralLoading && !neuralMode) {
            pendingPlay = false
            requestAudioFocus()
            playCurrent()
        }
    }

    /** reason: no-engine（没有可用引擎）/ no-voice（有引擎但没有中文语音包） */
    private fun markUnsupported(reason: String) {
        unsupported = true
        unsupportedReason = reason
        ready = false
        try {
            tts?.shutdown()
        } catch (_: Exception) {
        }
        tts = null
        Log.w(TAG, "系统语音引擎不可用：$reason")
        if (neuralMode || neuralLoading) return
        speaking = false
        waiting = false
        paused = false
        pendingPlay = false
        pausedByFocus = false
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        emit(reason)
    }

    /* ---------------- 合成与播放 ---------------- */

    private fun playCurrent() {
        if (!speaking || paused || neuralLoading) return
        if (!neuralMode && !ready) {
            if (unsupported && speaking) markUnsupported(unsupportedReason)
            return
        }
        if (cursor >= chunks.size) {
            onDrained()
            return
        }
        val text = chunks.getOrNull(cursor)
        if (text.isNullOrBlank()) {
            onDrained()
            return
        }
        val pending = prefetch
        if (pending != null && pending.index == cursor) {
            if (pending.ready) {
                prefetch = null
                startPlayer(pending.file, pending.index)
                prefetchNext()
            }
            return
        }
        if (neuralMode) {
            discardPrefetch()
            startSynth(cursor, isPrefetch = false)
            return
        }
        if (directFallback) {
            speakDirect(cursor)
            return
        }
        discardPrefetch()
        startSynth(cursor, isPrefetch = false)
    }

    /**
     * 朗读前的轻量文本清理：去掉零宽字符、脚注编号与 URL（避免把网址逐字符念出来），
     * 保持正文与高亮映射不变，只影响送给合成引擎的文本。
     */
    private fun sanitizeSpeechText(text: String?): String {
        if (text.isNullOrBlank()) return ""
        var value = text.replace(Regex("[\\u200B-\\u200F\\uFEFF\\u00AD]"), "")
        value = value.replace(Regex("(?i)https?://\\S+"), "链接")
        value = value.replace(Regex("[\\[［【]\\s*(?:\\d{1,3}|注|图|表|插图|链接)\\s*[\\]］】]"), "")
        value = value.replace(Regex("\\s+"), " ").trim()
        return value.ifBlank { text.trim() }
    }

    private fun startSynth(index: Int, isPrefetch: Boolean) {
        val text = sanitizeSpeechText(chunks.getOrNull(index))
        if (neuralMode) {
            if (text.isBlank()) {
                if (!isPrefetch) onDrained()
                return
            }
            startNeuralSynth(index, isPrefetch, text)
            return
        }
        val engine = tts
        if (engine == null || text.isBlank()) {
            if (!isPrefetch) fail()
            return
        }
        val file = newSynthFile(index)
        val id = "jt-$runId-$synthEpoch-$synthSeq-$index-${if (isPrefetch) "n" else "c"}"
        val clip = SynthClip(index, id, file)
        if (isPrefetch) prefetch = clip else currentSynth = clip
        val params = Bundle().apply {
            putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f)
        }
        val result = try {
            engine.setSpeechRate(rate)
            engine.synthesizeToFile(text, params, file, id)
        } catch (_: Exception) {
            TextToSpeech.ERROR
        }
        if (result != TextToSpeech.SUCCESS) {
            if (isPrefetch) {
                if (prefetch === clip) prefetch = null
                deleteFile(file)
            } else {
                if (currentSynth === clip) currentSynth = null
                deleteFile(file)
                Log.w(TAG, "合成语音文件失败，回退系统直读")
                fallbackToDirect(index)
            }
        }
    }

    private fun startNeuralSynth(index: Int, isPrefetch: Boolean, text: String) {
        val engine = neuralTts
        if (engine == null) {
            if (isPrefetch) {
                discardPrefetch()
            } else {
                fallbackFromNeural(index)
            }
            return
        }
        val file = newSynthFile(index)
        val id = "jt-n-$runId-$synthEpoch-$synthSeq-$index-${if (isPrefetch) "n" else "c"}"
        val clip = SynthClip(index, id, file)
        if (isPrefetch) prefetch = clip else currentSynth = clip
        val rid = runId
        val epoch = synthEpoch
        val speed = rate
        neuralExecutor.execute {
            var ok = false
            try {
                if (rid == runId && epoch == synthEpoch) {
                    val audio = engine.generate(text, 0, speed)
                    if (audio.samples.isNotEmpty()) {
                        ok = saveNormalizedWav(audio.samples, audio.sampleRate, file)
                    }
                }
            } catch (t: Throwable) {
                Log.e(TAG, "神经语音合成失败", t)
            }
            if (!ok) deleteFile(file)
            main.post {
                if (rid != runId || epoch != synthEpoch) {
                    deleteFile(file)
                    return@post
                }
                if (!ok) {
                    onNeuralSynthError(clip)
                    return@post
                }
                onSynthDone(clip.id)
            }
        }
    }

    /**
     * 把神经语音 PCM 写成 16-bit WAV：按句做响度归一（目标 RMS 约 -18dBFS，峰值限幅 0.97），
     * 并加 5ms 淡入淡出，避免逐句合成带来的音量忽大忽小和播放边界爆音。
     */
    private fun saveNormalizedWav(samples: FloatArray, sampleRate: Int, file: File): Boolean {
        if (samples.isEmpty() || sampleRate <= 0) return false
        var sumSq = 0.0
        var peak = 0.0
        for (sample in samples) {
            val value = sample.toDouble()
            sumSq += value * value
            val magnitude = kotlin.math.abs(value)
            if (magnitude > peak) peak = magnitude
        }
        val rms = kotlin.math.sqrt(sumSq / samples.size)
        var gain = if (rms > 1e-4) (0.12 / rms).coerceIn(0.25, 4.0).toFloat() else 1.0f
        if (peak > 1e-5 && peak * gain > 0.97) gain = (0.97 / peak).toFloat()
        val dataSize = samples.size * 2
        val header = ByteArray(44)
        fun putInt(offset: Int, value: Int) {
            header[offset] = (value and 0xff).toByte()
            header[offset + 1] = ((value shr 8) and 0xff).toByte()
            header[offset + 2] = ((value shr 16) and 0xff).toByte()
            header[offset + 3] = ((value shr 24) and 0xff).toByte()
        }
        fun putShort(offset: Int, value: Int) {
            header[offset] = (value and 0xff).toByte()
            header[offset + 1] = ((value shr 8) and 0xff).toByte()
        }
        header[0] = 'R'.code.toByte()
        header[1] = 'I'.code.toByte()
        header[2] = 'F'.code.toByte()
        header[3] = 'F'.code.toByte()
        putInt(4, 36 + dataSize)
        header[8] = 'W'.code.toByte()
        header[9] = 'A'.code.toByte()
        header[10] = 'V'.code.toByte()
        header[11] = 'E'.code.toByte()
        header[12] = 'f'.code.toByte()
        header[13] = 'm'.code.toByte()
        header[14] = 't'.code.toByte()
        header[15] = ' '.code.toByte()
        putInt(16, 16)
        putShort(20, 1)
        putShort(22, 1)
        putInt(24, sampleRate)
        putInt(28, sampleRate * 2)
        putShort(32, 2)
        putShort(34, 16)
        header[36] = 'd'.code.toByte()
        header[37] = 'a'.code.toByte()
        header[38] = 't'.code.toByte()
        header[39] = 'a'.code.toByte()
        putInt(40, dataSize)
        val fade = minOf(220, samples.size / 4)
        return try {
            FileOutputStream(file).use { out ->
                out.write(header)
                val chunk = ByteArray(4096 * 2)
                var offset = 0
                while (offset < samples.size) {
                    val count = minOf(4096, samples.size - offset)
                    var index = 0
                    for (i in 0 until count) {
                        val sourceIndex = offset + i
                        var value = samples[sourceIndex] * gain
                        if (fade > 0) {
                            if (sourceIndex < fade) value *= sourceIndex.toFloat() / fade
                            else if (sourceIndex >= samples.size - fade) {
                                value *= (samples.size - 1 - sourceIndex).toFloat() / fade
                            }
                        }
                        val pcm = (value.coerceIn(-1f, 1f) * 32767f).roundToInt()
                        chunk[index] = (pcm and 0xff).toByte()
                        chunk[index + 1] = ((pcm shr 8) and 0xff).toByte()
                        index += 2
                    }
                    out.write(chunk, 0, index)
                    offset += count
                }
            }
            true
        } catch (e: Exception) {
            Log.w(TAG, "写入神经语音 WAV 失败", e)
            deleteFile(file)
            false
        }
    }

    private fun onNeuralSynthError(clip: SynthClip) {
        if (currentSynth === clip) {
            currentSynth = null
            deleteFile(clip.file)
            Log.w(TAG, "神经语音合成当前句失败，回退系统语音")
            fallbackFromNeural(clip.index)
        } else if (prefetch === clip) {
            prefetch = null
            deleteFile(clip.file)
            Log.w(TAG, "神经语音合成下一句失败，回退系统语音")
            fallbackFromNeural(clip.index)
        }
    }

    private fun fallbackFromNeural(index: Int) {
        if (!neuralMode) return
        neuralMode = false
        neuralUnavailable = true
        try {
            neuralTts?.release()
        } catch (_: Exception) {
        }
        neuralTts = null
        discardPrefetch()
        currentSynth?.let { deleteFile(it.file) }
        currentSynth = null
        directFallback = false
        emit("neural-fallback")
        if (!speaking || paused) return
        if (player == null && cursor == index) {
            if (ready) {
                playCurrent()
            } else {
                pendingPlay = true
                if (unsupported) emit(unsupportedReason)
            }
        }
    }

    private fun prefetchNext() {
        if (!speechReady() || paused || !speaking) return
        if (!neuralMode && directFallback) return
        val nextIndex = cursor + 1
        if (nextIndex >= chunks.size) return
        val existing = prefetch
        if (existing != null && existing.index == nextIndex) return
        discardPrefetch()
        startSynth(nextIndex, isPrefetch = true)
    }

    private fun onSynthDone(utteranceId: String) {
        val current = currentSynth
        if (current != null && current.id == utteranceId) {
            currentSynth = null
            if (!speaking || paused || current.index != cursor) {
                deleteFile(current.file)
                return
            }
            startPlayer(current.file, current.index)
            prefetchNext()
            return
        }
        val next = prefetch
        if (next != null && next.id == utteranceId) {
            next.ready = true
            if (speaking && !paused && player == null && currentSynth == null && next.index == cursor) {
                prefetch = null
                startPlayer(next.file, next.index)
                prefetchNext()
            }
        }
    }

    private fun startPlayer(file: File, index: Int) {
        releasePlayer()
        if (!speaking || paused) {
            deleteFile(file)
            return
        }
        val mp = MediaPlayer()
        player = mp
        currentPlayFile = file
        try {
            mp.setAudioAttributes(audioAttributes)
            mp.setDataSource(file.absolutePath)
            mp.setOnCompletionListener { completed ->
                if (completed === mp) main.post { onPlaybackComplete(mp, index) }
            }
            mp.setOnErrorListener { _, what, extra ->
                Log.w(TAG, "MediaPlayer 播放错误 what=$what extra=$extra")
                main.post { onPlaybackError(mp, index) }
                true
            }
            mp.prepare()
            applyVolumeGain()
            mp.start()
            emit("chunk", index)
            updateNotification()
        } catch (e: Exception) {
            Log.w(TAG, "合成语音播放失败，回退系统直读", e)
            releasePlayer()
            fallbackToDirect(index)
        }
    }

    private fun onPlaybackComplete(mp: MediaPlayer, index: Int) {
        if (player !== mp) return
        releasePlayer()
        if (!speaking || paused) return
        if (index != cursor) return
        cursor += 1
        emit("progress")
        if (cursor < chunks.size) playCurrent() else onDrained()
    }

    private fun onPlaybackError(mp: MediaPlayer, index: Int) {
        if (player !== mp) return
        releasePlayer()
        Log.w(TAG, "合成语音播放中断，回退系统直读")
        fallbackToDirect(index)
    }

    private fun fallbackToDirect(index: Int) {
        directFallback = true
        val hadPrefetch = prefetch != null
        discardPrefetch()
        if (hadPrefetch) {
            try {
                tts?.stop()
            } catch (_: Exception) {
            }
        }
        if (speaking && !paused && cursor == index) speakDirect(index)
    }

    private fun speakDirect(index: Int) {
        val engine = tts
        if (engine == null) {
            fail()
            return
        }
        val text = sanitizeSpeechText(chunks.getOrNull(index))
        if (text.isBlank()) {
            onDrained()
            return
        }
        val id = "jt-$runId-$synthEpoch-$synthSeq-$index-direct"
        directUtterance = id
        emit("chunk", index)
        updateNotification()
        val params = Bundle().apply {
            putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f)
        }
        val result = try {
            engine.setSpeechRate(rate)
            engine.speak(text, TextToSpeech.QUEUE_FLUSH, params, id)
        } catch (_: Exception) {
            TextToSpeech.ERROR
        }
        if (result != TextToSpeech.SUCCESS) fail()
    }

    private fun onUtteranceDone(utteranceId: String?) {
        if (utteranceId.isNullOrBlank()) return
        if (utteranceId == directUtterance) {
            directUtterance = ""
            if (!speaking || paused) return
            cursor += 1
            emit("progress")
            if (cursor < chunks.size) playCurrent() else onDrained()
            return
        }
        onSynthDone(utteranceId)
    }

    private fun onUtteranceError(utteranceId: String?) {
        if (utteranceId.isNullOrBlank()) return
        if (utteranceId == directUtterance) {
            directUtterance = ""
            fail()
            return
        }
        val current = currentSynth
        if (current != null && current.id == utteranceId) {
            currentSynth = null
            deleteFile(current.file)
            Log.w(TAG, "合成当前句失败，回退系统直读")
            fallbackToDirect(current.index)
            return
        }
        val next = prefetch
        if (next != null && next.id == utteranceId) {
            discardPrefetch()
            if (speaking && !paused && player == null && currentSynth == null && cursor == next.index) {
                Log.w(TAG, "合成下一句失败，回退系统直读")
                fallbackToDirect(next.index)
            }
        }
    }

    private fun onDrained() {
        releasePlayer()
        cancelPendingSynth()
        speaking = false
        waiting = true
        abandonAudioFocus()
        updateNotification()
        emit("done")
    }

    private fun fail() {
        speaking = false
        waiting = false
        paused = false
        pendingPlay = false
        pausedByFocus = false
        chunks.clear()
        cursor = 0
        directUtterance = ""
        runId += 1
        cancelNeuralPrepare()
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        emit("error")
    }

    /* ---------------- 音量与临时文件 ---------------- */

    private fun applyVolumeGain() {
        val mp = player ?: return
        if (volumeGain <= MIN_VOLUME + 0.001f) {
            try {
                enhancer?.enabled = false
            } catch (_: Exception) {
            }
            return
        }
        try {
            val effect = enhancer ?: LoudnessEnhancer(mp.audioSessionId).also { enhancer = it }
            effect.setTargetGain(gainToMillibels(volumeGain))
            effect.enabled = true
        } catch (e: Exception) {
            Log.w(TAG, "音量增强不可用，按原音量播放", e)
            try {
                enhancer?.release()
            } catch (_: Exception) {
            }
            enhancer = null
        }
    }

    private fun gainToMillibels(gain: Float): Int =
        (20.0 * log10(gain.toDouble()) * 100.0).roundToInt().coerceAtLeast(0)

    private fun releasePlayer() {
        val mp = player
        player = null
        try {
            enhancer?.enabled = false
        } catch (_: Exception) {
        }
        try {
            enhancer?.release()
        } catch (_: Exception) {
        }
        enhancer = null
        if (mp != null) {
            try {
                mp.setOnCompletionListener(null)
                mp.setOnErrorListener(null)
            } catch (_: Exception) {
            }
            try {
                mp.stop()
            } catch (_: Exception) {
            }
            try {
                mp.reset()
            } catch (_: Exception) {
            }
            try {
                mp.release()
            } catch (_: Exception) {
            }
        }
        currentPlayFile?.let { deleteFile(it) }
        currentPlayFile = null
    }

    private fun cancelPendingSynth() {
        synthEpoch += 1
        val current = currentSynth
        currentSynth = null
        current?.let { deleteFile(it.file) }
        discardPrefetch()
        directUtterance = ""
        try {
            tts?.stop()
        } catch (_: Exception) {
        }
    }

    private fun discardPrefetch() {
        val pending = prefetch
        prefetch = null
        pending?.let { deleteFile(it.file) }
    }

    private fun ttsDir(): File = File(cacheDir, TTS_DIR)

    private fun newSynthFile(index: Int): File {
        synthSeq += 1
        val dir = ttsDir()
        if (!dir.exists()) dir.mkdirs()
        val file = File(dir, "speech-$runId-$synthEpoch-$synthSeq-$index.wav")
        deleteFile(file)
        return file
    }

    private fun cleanupTempFiles() {
        try {
            ttsDir().listFiles()?.forEach { deleteFile(it) }
        } catch (e: Exception) {
            Log.w(TAG, "清理临时语音文件失败", e)
        }
    }

    private fun deleteFile(file: File) {
        try {
            if (file.exists()) file.delete()
        } catch (_: Exception) {
        }
    }

    /* ---------------- 音频焦点 ---------------- */

    private fun requestAudioFocus(): Boolean {
        if (focusHeld) return true
        val manager = audioManager ?: return false
        val request = focusRequest ?: try {
            AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(audioAttributes)
                .setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener(audioFocusListener, main)
                .build()
                .also { focusRequest = it }
        } catch (e: Exception) {
            Log.w(TAG, "创建音频焦点请求失败", e)
            return false
        }
        val result = try {
            manager.requestAudioFocus(request)
        } catch (e: Exception) {
            Log.w(TAG, "申请音频焦点失败", e)
            AudioManager.AUDIOFOCUS_REQUEST_FAILED
        }
        focusHeld = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        return focusHeld
    }

    private fun abandonAudioFocus() {
        if (!focusHeld) return
        focusHeld = false
        try {
            focusRequest?.let { audioManager?.abandonAudioFocusRequest(it) }
        } catch (_: Exception) {
        }
    }

    private fun handleAudioFocusChange(change: Int) {
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                focusHeld = false
                if (speaking && !paused) {
                    // 永久失去焦点：暂停等待用户手动继续，避免自动抢占其他音频
                    pausedByFocus = false
                    pauseInternal()
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                if (speaking && !paused) {
                    pausedByFocus = true
                    pauseInternal()
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                if (pausedByFocus) {
                    focusHeld = true
                    pausedByFocus = false
                    if (paused) resumeInternal()
                }
            }
        }
    }

    /* ---------------- 前台服务 / 通知 ---------------- */

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "听书朗读",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "语音朗读时的播放控制"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun ensureForeground() {
        val notification = buildNotification()
        if (!foreground) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                    )
                } else {
                    startForeground(NOTIFICATION_ID, notification)
                }
            } catch (_: Exception) {
                speaking = false
                waiting = false
                paused = false
                pendingPlay = false
                pausedByFocus = false
                cancelNeuralPrepare()
                releasePlayer()
                cancelPendingSynth()
                abandonAudioFocus()
                releaseWakeLock()
                emit("error")
                return
            }
            foreground = true
        } else {
            getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
        }
        updatePlaybackState()
    }

    private fun removeForeground() {
        if (!foreground) return
        stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
    }

    private fun updateNotification() {
        if (!foreground) return
        getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, buildNotification())
        updatePlaybackState()
    }

    private fun buildNotification(): Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        } ?: Intent()
        val open = PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val prev = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_previous),
            "上一句",
            serviceIntent(ACTION_PREV)
        ).build()
        val toggle = if (paused) {
            Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_play),
                "继续",
                serviceIntent(ACTION_TOGGLE)
            ).build()
        } else {
            Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_pause),
                "暂停",
                serviceIntent(ACTION_TOGGLE)
            ).build()
        }
        val next = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_next),
            "下一句",
            serviceIntent(ACTION_NEXT)
        ).build()
        val stop = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
            "停止",
            serviceIntent(ACTION_STOP)
        ).build()

        val preview = currentPreview()
        val titleText = label.ifBlank { bookTitle.ifBlank { "听书" } }
        val contentText = when {
            downloadPercent >= 0 && downloadPercent < 100 ->
                "正在下载离线语音模型 $downloadPercent%（约 170MB）"
            neuralLoading && downloadPercent >= 0 -> "正在加载离线语音模型…"
            paused -> if (preview.isNotBlank()) "已暂停 · $preview" else "已暂停"
            speaking -> preview.ifBlank { "正在朗读…" }
            waiting -> "已读完本章"
            else -> preview.ifBlank { "点击返回阅读" }
        }
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        builder
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(titleText)
            .setContentText(contentText)
            .setSubText(bookTitle.takeIf { it.isNotBlank() && it != titleText })
            .setContentIntent(open)
            .setDeleteIntent(serviceIntent(ACTION_STOP))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(prev)
            .addAction(toggle)
            .addAction(next)
            .addAction(stop)

        val style = Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2)
        mediaSession?.let { style.setMediaSession(it.sessionToken) }
        return builder.setStyle(style).build()
    }

    private fun currentPreview(): String {
        val text = chunks.getOrNull(cursor)
            ?.replace(Regex("\\s+"), " ")
            ?.trim()
            .orEmpty()
        return if (text.length > 64) text.take(64) + "…" else text
    }

    private fun serviceIntent(action: String): PendingIntent =
        PendingIntent.getService(
            this,
            action.hashCode(),
            Intent(this, TtsService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

    private fun setupMediaSession() {
        mediaSession = MediaSession(this, "JtWorkbenchTts").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() {
                    main.post { resume() }
                }

                override fun onPause() {
                    main.post { pause() }
                }

                override fun onSkipToPrevious() {
                    main.post { skipPrevious() }
                }

                override fun onSkipToNext() {
                    main.post { skipNext() }
                }

                override fun onStop() {
                    main.post { stop() }
                }
            })
        }
    }

    private fun updatePlaybackState() {
        val session = mediaSession ?: return
        val titleText = label.ifBlank { bookTitle.ifBlank { "听书" } }
        session.setMetadata(
            MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, titleText)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, bookTitle.ifBlank { "个人工作台" })
                .putString(MediaMetadata.METADATA_KEY_ALBUM, currentPreview())
                .build()
        )
        val state = when {
            paused -> PlaybackState.STATE_PAUSED
            speaking -> PlaybackState.STATE_PLAYING
            waiting -> PlaybackState.STATE_BUFFERING
            else -> PlaybackState.STATE_STOPPED
        }
        session.setPlaybackState(
            PlaybackState.Builder()
                .setActions(
                    PlaybackState.ACTION_PLAY or
                        PlaybackState.ACTION_PAUSE or
                        PlaybackState.ACTION_PLAY_PAUSE or
                        PlaybackState.ACTION_STOP or
                        PlaybackState.ACTION_SKIP_TO_PREVIOUS or
                        PlaybackState.ACTION_SKIP_TO_NEXT
                )
                .setState(
                    state,
                    PlaybackState.PLAYBACK_POSITION_UNKNOWN,
                    if (paused) 0f else 1f
                )
                .build()
        )
        session.isActive = state != PlaybackState.STATE_STOPPED
    }

    /* ---------------- 常亮 ---------------- */

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        try {
            val power = getSystemService(PowerManager::class.java) ?: return
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jt-workbench:tts").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.takeIf { it.isHeld }?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun emit(event: String, index: Int = -1) {
        try {
            listener?.onEvent(event, index)
        } catch (_: Exception) {
        }
    }
}
