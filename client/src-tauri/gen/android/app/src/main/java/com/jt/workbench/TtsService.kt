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
import android.media.PlaybackParams
import android.media.audiofx.LoudnessEnhancer
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.roundToInt
import kotlin.math.tanh

data class CloudSentenceInput(
    val text: String,
    val startMs: Long,
    val endMs: Long,
)

data class CloudUnitInput(
    val file: String,
    val sentences: List<CloudSentenceInput>,
)

/**
 * 原生听书（TTS）服务。
 *
 * <p>朗读队列放在原生侧，网页只需在开始/续读下一章时把切好的文本或云端音频地址发过来；
 * 后台播放时 WebView 的 JS 定时器可能被节流，但由原生直接续读，不依赖网页回调。</p>
 *
 * <p>合成来源支持两种：</p>
 * <ul>
 *   <li>系统文本合成：Android [android.speech.tts.TextToSpeech] 逐段 synthesizeToFile 生成 WAV，
 *   统一做响度归一与软限幅后用 MediaPlayer + LoudnessEnhancer 播放；</li>
 *   <li>云端预生成音频：播放本机缓存的章节音频文件，并按 manifest 的句子时间轴回传高亮进度。</li>
 * </ul>
 *
 * <p>前台服务 + 常亮锁保证锁屏/切后台后继续朗读，通知栏提供暂停/继续/上一句/下一句/停止。</p>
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
        /** 当前合成段之外最多提前合成的段数 */
        private const val PREFETCH_GROUPS = 3
        /** 同一自然段内单次连续合成最多合并的文本字符数（尽量整段合成，
         * 仅超过系统引擎单次输入上限时按句边界拆开，避免从句子中间断读） */
        private const val MAX_SYNTH_GROUP_CHARS = 3800
        /** 自然段结束后的停顿 */
        private const val PARAGRAPH_PAUSE_SECONDS = 0.42
        /** 同一自然段因长度拆段时的段间停顿 */
        private const val GROUP_PAUSE_SECONDS = 0.12
        /** 段内多句播放时更新当前句高亮/进度的时间间隔 */
        private const val SENTENCE_TICK_MS = 120L
        /** 首个片段就绪即开始播放 */
        private const val START_BUFFER_READY = 1
        private const val SOFT_LIMIT_KNEE = 0.82f
        private const val SOFT_LIMIT_CEILING = 0.97f
    }

    interface Listener {
        fun onEvent(event: String, index: Int, text: String)
    }

    inner class LocalBinder : Binder() {
        fun service(): TtsService = this@TtsService
    }

    private data class SynthClip(
        val index: Int,
        val endIndex: Int,
        val id: String,
        val file: File,
        val paragraphEnd: Boolean = false,
        val sentenceWeights: IntArray = intArrayOf(1),
        var ready: Boolean = false,
        var skipped: Boolean = false,
        var future: Future<*>? = null,
        val cancelled: AtomicBoolean = AtomicBoolean(false),
    )

    private data class CloudUnit(
        val file: String,
        val sentences: List<CloudSentenceInput>,
        val chunkBase: Int,
    )

    private val binder = LocalBinder()
    private val main = Handler(Looper.getMainLooper())

    /* ---------------- 系统语音合成 ---------------- */

    private val synthExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread({
            try {
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_AUDIO)
            } catch (_: Exception) {
            }
            runnable.run()
        }, "jt-system-tts").apply { isDaemon = true }
    }

    @Volatile
    private var ttsEngine: TtsEngine? = null
    private var loadedVoiceId = ""
    private var systemMode = false
    private var systemLoading = false
    private var prepareToken = 0

    private val chunks = ArrayList<String>()
    private val paragraphEnds = ArrayList<Boolean>()
    private var cursor = 0
    private var activeClip: SynthClip? = null
    private var activeSentenceIndex = -1
    private var sentenceTicker: Runnable? = null
    private var speaking = false
    private var waiting = false
    private var paused = false
    private var rate = 1.0f
    private var voiceId = ""
    private var label = ""
    private var bookTitle = ""
    @Volatile
    private var runId = 0
    private var waitingForBuffer = false

    /* ---------------- 云端音频播放 ---------------- */

    private var cloudMode = false
    private val cloudUnits = ArrayList<CloudUnit>()
    private var cloudTotalChunks = 0
    private var cloudUnitIndex = -1
    private var activeCloudUnit: CloudUnit? = null
    private var cloudSentenceIndex = -1
    private var cloudTicker: Runnable? = null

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
    @Volatile
    private var synthEpoch = 0
    private var synthSeq = 0
    private val synthClips = HashMap<Int, SynthClip>()
    private var player: MediaPlayer? = null
    private var enhancer: LoudnessEnhancer? = null
    private var currentPlayFile: File? = null

    private var mediaSession: MediaSession? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false
    private var sleepRunnable: Runnable? = null

    var listener: Listener? = null

    override fun onCreate() {
        super.onCreate()
        cleanupTempFiles()
        cleanupLegacyModelDirs()
        createChannel()
        setupMediaSession()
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
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        runId += 1
        clearSleepTimer()
        cancelPrepare()
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseEngine()
        systemMode = false
        cloudMode = false
        cloudUnits.clear()
        try {
            synthExecutor.shutdownNow()
        } catch (_: Exception) {
        }
        releaseWakeLock()
        mediaSession?.isActive = false
        mediaSession?.release()
        mediaSession = null
        super.onDestroy()
    }

    fun isReady(): Boolean = speechReady()

    /** 旧版离线模型目录（MOSS/Kokoro/MeloTTS/Piper）不再使用，清理以释放空间 */
    private fun cleanupLegacyModelDirs() {
        try {
            val root = File(filesDir, "tts")
            if (root.isDirectory) {
                root.listFiles()?.forEach { child ->
                    val name = child.name
                    if (name.startsWith("moss-") ||
                        name.startsWith("kokoro-") ||
                        name.startsWith("vits-")
                    ) {
                        child.deleteRecursively()
                    }
                }
            }
        } catch (_: Exception) {
        }
    }

    /* ---------------- 系统语音队列 ---------------- */

    fun startQueue(
        list: List<String>,
        title: String,
        bookTitle: String = "",
        paragraphEnd: List<Boolean> = emptyList(),
    ) {
        if (list.isEmpty()) return
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        pausedByFocus = false
        label = title
        this.bookTitle = bookTitle
        chunks.clear()
        chunks.addAll(list)
        paragraphEnds.clear()
        paragraphEnds.addAll(normalizeParagraphEnds(list.size, paragraphEnd))
        cursor = 0
        paused = false
        speaking = true
        waiting = false
        waitingForBuffer = true
        cloudMode = false
        cloudUnits.clear()
        cloudTotalChunks = 0
        cloudUnitIndex = -1
        activeCloudUnit = null
        cloudSentenceIndex = -1
        runId += 1
        acquireWakeLock()
        ensureForeground()
        if (!speaking) return
        ensureStarted()
        playOrPrepare()
        updateNotification()
        emit("start")
    }

    fun appendQueue(
        list: List<String>,
        title: String,
        bookTitle: String = "",
        paragraphEnd: List<Boolean> = emptyList(),
    ) {
        if (list.isEmpty()) return
        if (title.isNotBlank()) label = title
        if (bookTitle.isNotBlank()) this.bookTitle = bookTitle
        val idle = !speaking && !paused
        if (cursor >= chunks.size) {
            chunks.clear()
            paragraphEnds.clear()
            cursor = 0
        }
        chunks.addAll(list)
        paragraphEnds.addAll(normalizeParagraphEnds(list.size, paragraphEnd))
        if (idle) {
            releasePlayer()
            cancelPendingSynth()
            cloudMode = false
            paused = false
            pausedByFocus = false
            waiting = false
            speaking = true
            waitingForBuffer = false
            runId += 1
            acquireWakeLock()
            ensureForeground()
            if (!speaking) return
            ensureStarted()
            playOrPrepare()
            emit("start")
        } else if (systemMode && !systemLoading) {
            fillPrefetch()
        }
        updateNotification()
    }

    private fun speechReady(): Boolean = when {
        cloudMode -> true
        else -> !systemLoading && systemMode
    }

    private fun normalizeParagraphEnds(size: Int, values: List<Boolean>): List<Boolean> =
        List(size) { index -> values.getOrNull(index) ?: true }

    private fun playOrPrepare() {
        if (systemMode && loadedVoiceId == voiceId && ttsEngine != null) {
            requestAudioFocus()
            playCurrent()
            return
        }
        if (systemMode || ttsEngine != null) releaseEngine()
        prepareSystemThenPlay()
    }

    private fun prepareSystemThenPlay() {
        cancelPrepare()
        val rid = runId
        val token = prepareToken
        systemLoading = true
        updateNotification()
        loadSystemAsync(rid, token)
    }

    private fun loadSystemAsync(rid: Int, token: Int) {
        systemLoading = true
        emit("loading")
        val targetVoice = voiceId
        synthExecutor.execute {
            var loaded: TtsEngine? = null
            var errorCode: String? = null
            try {
                if (rid != runId || token != prepareToken) return@execute
                loaded = SystemTtsEngine(this, targetVoice)
            } catch (t: TtsUnavailableException) {
                errorCode = t.code
            } catch (t: Throwable) {
                Log.e(TAG, "初始化系统语音失败", t)
                errorCode = "tts-unavailable"
            }
            if (rid != runId || token != prepareToken) {
                loaded?.let { try { it.close() } catch (_: Exception) {} }
                return@execute
            }
            if (loaded != null) {
                ttsEngine?.let { old -> try { old.close() } catch (_: Exception) {} }
            }
            main.post {
                if (rid != runId || token != prepareToken) {
                    loaded?.let { try { it.close() } catch (_: Exception) {} }
                    return@post
                }
                systemLoading = false
                if (loaded != null) {
                    ttsEngine = loaded
                    loadedVoiceId = targetVoice
                    systemMode = true
                    updateNotification()
                    if (speaking && !paused && !cloudMode) {
                        requestAudioFocus()
                        playCurrent()
                    }
                } else {
                    fail(errorCode ?: "tts-unavailable")
                }
            }
        }
    }

    private fun cancelPrepare() {
        prepareToken += 1
        systemLoading = false
    }

    private fun releaseEngine() {
        val engine = ttsEngine
        ttsEngine = null
        loadedVoiceId = ""
        systemMode = false
        if (engine == null) return
        try {
            synthExecutor.execute {
                try {
                    engine.close()
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
            try {
                engine.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun ensureStarted() {
        try {
            startService(Intent(this, TtsService::class.java).setAction(ACTION_START))
        } catch (_: Exception) {
        }
    }

    /* ---------------- 云端音频队列 ---------------- */

    fun startCloudQueue(
        units: List<CloudUnitInput>,
        title: String,
        bookTitle: String = "",
    ) {
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        cancelPrepare()
        releaseEngine()
        pausedByFocus = false
        label = title
        this.bookTitle = bookTitle
        chunks.clear()
        paragraphEnds.clear()
        cursor = 0
        cloudUnits.clear()
        cloudTotalChunks = 0
        cloudUnitIndex = -1
        activeCloudUnit = null
        cloudSentenceIndex = -1
        addCloudUnits(units)
        cloudMode = true
        systemLoading = false
        paused = false
        speaking = true
        waiting = false
        waitingForBuffer = false
        runId += 1
        acquireWakeLock()
        ensureForeground()
        if (!speaking) return
        ensureStarted()
        emit("start")
        if (cloudUnits.isEmpty()) {
            fail("error")
            return
        }
        playCloudUnit(0)
        updateNotification()
    }

    fun appendCloudQueue(
        units: List<CloudUnitInput>,
        title: String,
        bookTitle: String = "",
    ) {
        if (units.isEmpty()) return
        if (title.isNotBlank()) label = title
        if (bookTitle.isNotBlank()) this.bookTitle = bookTitle
        cloudMode = true
        val idle = !speaking && !paused
        if (idle) {
            releasePlayer()
            cancelPendingSynth()
            cloudUnits.clear()
            cloudTotalChunks = 0
            cloudUnitIndex = -1
            activeCloudUnit = null
            cloudSentenceIndex = -1
            paused = false
            pausedByFocus = false
            waiting = false
            speaking = true
            waitingForBuffer = false
            runId += 1
            addCloudUnits(units)
            acquireWakeLock()
            ensureForeground()
            if (!speaking) return
            ensureStarted()
            emit("start")
            if (cloudUnits.isEmpty()) {
                fail("error")
                return
            }
            playCloudUnit(0)
        } else {
            addCloudUnits(units)
        }
        updateNotification()
    }

    private fun addCloudUnits(inputs: List<CloudUnitInput>) {
        for (input in inputs) {
            val sentences = input.sentences.filter { it.text.isNotBlank() }
            if (input.file.isBlank() || sentences.isEmpty()) continue
            val unit = CloudUnit(
                file = input.file,
                sentences = sentences,
                chunkBase = cloudTotalChunks,
            )
            cloudUnits.add(unit)
            cloudTotalChunks += sentences.size
        }
    }

    private fun playCloudUnit(index: Int, startSentence: Int = 0) {
        if (!speaking || paused || !cloudMode) return
        if (index >= cloudUnits.size) {
            onDrained()
            return
        }
        val unit = cloudUnits[index]
        if (unit.sentences.isEmpty()) {
            playCloudUnit(index + 1)
            return
        }
        val file = File(unit.file)
        if (!file.isFile || file.length() <= 0L) {
            Log.w(TAG, "云端朗读音频不存在：${unit.file}")
            fail("error")
            return
        }
        releasePlayer()
        val mp = MediaPlayer()
        player = mp
        activeCloudUnit = unit
        cloudUnitIndex = index
        cloudSentenceIndex = -1
        try {
            mp.setAudioAttributes(audioAttributes)
            mp.setDataSource(unit.file)
            mp.setOnCompletionListener { completed ->
                if (completed === mp) main.post { onCloudUnitComplete(mp, unit) }
            }
            mp.setOnErrorListener { _, what, extra ->
                Log.w(TAG, "云端音频播放错误 what=$what extra=$extra")
                main.post { if (player === mp) fail("error") }
                true
            }
            mp.prepare()
            applyVolumeGain()
            applyPlaybackSpeed()
            mp.start()
            val startIdx = startSentence.coerceIn(0, unit.sentences.size - 1)
            if (startIdx > 0) {
                try {
                    mp.seekTo(unit.sentences[startIdx].startMs.toInt())
                } catch (_: Exception) {
                }
            }
            cloudSentenceIndex = startIdx
            emit("chunk", unit.chunkBase + startIdx, unit.sentences[startIdx].text)
            emit("progress")
            startCloudTicker(unit)
            updateNotification()
        } catch (e: Exception) {
            Log.w(TAG, "云端音频播放失败", e)
            releasePlayer()
            fail("error")
        }
    }

    private fun startCloudTicker(unit: CloudUnit) {
        stopCloudTicker()
        val runnable = object : Runnable {
            override fun run() {
                if (activeCloudUnit !== unit) return
                val mp = player
                if (mp == null || paused || !speaking) return
                val position = try {
                    mp.currentPosition.toLong()
                } catch (_: Exception) {
                    0L
                }
                var idx = 0
                for (i in unit.sentences.indices) {
                    if (unit.sentences[i].startMs <= position) idx = i else break
                }
                if (idx in unit.sentences.indices && idx != cloudSentenceIndex) {
                    cloudSentenceIndex = idx
                    emit("chunk", unit.chunkBase + idx, unit.sentences[idx].text)
                    emit("progress")
                    updateNotification()
                }
                main.postDelayed(this, SENTENCE_TICK_MS)
            }
        }
        cloudTicker = runnable
        main.postDelayed(runnable, SENTENCE_TICK_MS)
    }

    private fun stopCloudTicker() {
        cloudTicker?.let { main.removeCallbacks(it) }
        cloudTicker = null
    }

    private fun onCloudUnitComplete(mp: MediaPlayer, unit: CloudUnit) {
        if (player !== mp || activeCloudUnit !== unit) return
        releasePlayer()
        if (!speaking || paused) return
        emit("progress")
        val next = cloudUnitIndex + 1
        if (next < cloudUnits.size) playCloudUnit(next) else onDrained()
    }

    private fun cloudSkip(delta: Int) {
        val unit = activeCloudUnit ?: return
        val mp = player ?: return
        if (!cloudMode || !speaking) return
        val target = cloudSentenceIndex + delta
        when {
            target in unit.sentences.indices -> {
                try {
                    mp.seekTo(unit.sentences[target].startMs.toInt())
                } catch (_: Exception) {
                    return
                }
                cloudSentenceIndex = target
                emit("chunk", unit.chunkBase + target, unit.sentences[target].text)
                emit("progress")
                updateNotification()
            }
            target < 0 -> {
                val prev = cloudUnitIndex - 1
                if (prev >= 0) {
                    val prevUnit = cloudUnits[prev]
                    releasePlayer()
                    playCloudUnit(prev, prevUnit.sentences.lastIndex)
                }
            }
            else -> {
                val next = cloudUnitIndex + 1
                if (next < cloudUnits.size) {
                    releasePlayer()
                    playCloudUnit(next, 0)
                }
            }
        }
    }

    /* ---------------- 队列控制 ---------------- */

    fun skipPrevious() {
        if (cloudMode) {
            cloudSkip(-1)
            return
        }
        skipTo(cursor - 1, restartAtEdge = true)
    }

    fun skipNext() {
        if (cloudMode) {
            cloudSkip(1)
            return
        }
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
        stopSentenceTicker()
        stopCloudTicker()
        releaseWakeLock()
        val mp = player
        if (mp != null) {
            try {
                if (mp.isPlaying) mp.pause()
            } catch (_: Exception) {
            }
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
        acquireWakeLock()
        emit("resumed")
        if (cloudMode) {
            if (activeCloudUnit != null) {
                speaking = true
                waiting = false
                requestAudioFocus()
                val mp = player
                if (mp != null) {
                    try {
                        mp.start()
                        applyPlaybackSpeed()
                        activeCloudUnit?.let { startCloudTicker(it) }
                        updateNotification()
                    } catch (_: Exception) {
                        releasePlayer()
                        playCloudUnit(cloudUnitIndex.coerceAtLeast(0), cloudSentenceIndex.coerceAtLeast(0))
                    }
                } else {
                    playCloudUnit(cloudUnitIndex.coerceAtLeast(0), cloudSentenceIndex.coerceAtLeast(0))
                }
            } else if (cloudUnitIndex >= 0 && cloudUnitIndex < cloudUnits.size) {
                speaking = true
                waiting = false
                requestAudioFocus()
                playCloudUnit(cloudUnitIndex)
            }
            updateNotification()
            return
        }
        if (cursor < chunks.size) {
            speaking = true
            waiting = false
            requestAudioFocus()
            val mp = player
            if (mp != null) {
                try {
                    mp.start()
                    applyPlaybackSpeed()
                    activeClip?.let { startSentenceTicker(it) }
                    fillPrefetch()
                } catch (_: Exception) {
                    releasePlayer()
                    playCurrent()
                }
            } else {
                playCurrent()
            }
        }
        updateNotification()
    }

    fun stop() {
        val wasActive = speaking || waiting || paused
        clearSleepTimer()
        speaking = false
        waiting = false
        paused = false
        pausedByFocus = false
        chunks.clear()
        paragraphEnds.clear()
        cursor = 0
        label = ""
        bookTitle = ""
        waitingForBuffer = false
        cloudMode = false
        cloudUnits.clear()
        cloudTotalChunks = 0
        cloudUnitIndex = -1
        activeCloudUnit = null
        cloudSentenceIndex = -1
        runId += 1
        cancelPrepare()
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseEngine()
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        if (wasActive) emit("stopped")
        stopSelf()
    }

    fun setRate(value: Float) {
        rate = value.coerceIn(0.5f, 2.0f)
        if (!speaking || paused) return
        if (cloudMode) {
            applyPlaybackSpeed()
            return
        }
        if (systemLoading || !systemMode) return
        applyPlaybackSpeed()
    }

    fun setVoice(value: String) {
        val requested = value.trim()
        if (requested == voiceId) return
        voiceId = requested
        if (!speaking || cloudMode) return
        cancelPendingSynth()
        releasePlayer()
        val sameEngine = systemMode && !systemLoading && ttsEngine != null && loadedVoiceId == requested
        if (!sameEngine) {
            releaseEngine()
            prepareSystemThenPlay()
            return
        }
        if (!paused) {
            emit("voice-switching")
            playCurrent(suppressBuffering = true)
        }
    }

    fun setVolume(value: Float) {
        volumeGain = value.coerceIn(MIN_VOLUME, MAX_VOLUME)
        applyVolumeGain()
    }

    fun setSleepTimer(seconds: Int) {
        clearSleepTimer()
        if (seconds <= 0) return
        val delayMs = seconds.toLong() * 1000L
        val runnable = object : Runnable {
            override fun run() {
                if (sleepRunnable !== this) return
                sleepRunnable = null
                emit("sleep-timer-done")
                stop()
            }
        }
        sleepRunnable = runnable
        main.postDelayed(runnable, delayMs)
    }

    private fun clearSleepTimer() {
        sleepRunnable?.let { main.removeCallbacks(it) }
        sleepRunnable = null
    }

    /* ---------------- 系统语音合成与播放 ---------------- */

    private fun playCurrent(suppressBuffering: Boolean = false) {
        if (!speaking || paused || systemLoading || !systemMode || cloudMode) return
        while (true) {
            if (cursor >= chunks.size) {
                onDrained()
                return
            }
            val text = chunks.getOrNull(cursor)
            if (text.isNullOrBlank()) {
                onDrained()
                return
            }
            if (SpeechTextNormalizer.sanitize(text).isBlank()) {
                synthClips.remove(cursor)
                cursor += 1
                emit("progress")
                fillPrefetch()
                continue
            }
            val clip = synthClips[cursor]
            if (clip != null) {
                if (!clip.ready) return
                if (clip.skipped) {
                    synthClips.remove(cursor)
                    cursor = clip.endIndex + 1
                    emit("progress")
                    fillPrefetch()
                    continue
                }
                if (waitingForBuffer) {
                    val hasMore = (clip.endIndex + 1 until chunks.size).any {
                        SpeechTextNormalizer.sanitize(chunks.getOrNull(it)).isNotBlank()
                    }
                    val readyCount = synthClips.values.count { it.ready && !it.skipped }
                    if (hasMore && readyCount < START_BUFFER_READY) return
                    waitingForBuffer = false
                }
                synthClips.remove(cursor)
                startPlayer(clip)
                return
            }
            scheduleSynth(cursor, groupEndFor(cursor))
            fillPrefetch()
            if (speaking && !paused && !suppressBuffering) emit("buffering")
            return
        }
    }

    private fun groupEndFor(start: Int): Int {
        if (start >= chunks.size) return start
        var end = start
        var total = 0
        var index = start
        while (index < chunks.size) {
            val weight = SpeechTextNormalizer.sanitize(chunks.getOrNull(index)).length.coerceAtLeast(1)
            if (index > start && total + weight > MAX_SYNTH_GROUP_CHARS) break
            total += weight
            end = index
            if (paragraphEnds.getOrElse(index) { true }) break
            index += 1
        }
        return end.coerceIn(start, chunks.size - 1)
    }

    private fun scheduleSynth(start: Int, end: Int) {
        if (!systemMode || systemLoading || cloudMode) return
        if (synthClips.containsKey(start)) return
        val texts = (start..end).map { index ->
            SpeechTextNormalizer.sanitize(chunks.getOrNull(index))
        }
        val joined = texts.filter { it.isNotBlank() }.joinToString("")
        if (joined.isBlank()) return
        val engine = ttsEngine ?: return
        val weights = IntArray(end - start + 1) { index ->
            texts[index].length.coerceAtLeast(1)
        }
        val paragraphEnd = paragraphEnds.getOrElse(end) { true }
        val file = newSynthFile(start)
        val clip = SynthClip(
            index = start,
            endIndex = end,
            id = "jt-n-$runId-$synthEpoch-$synthSeq-$start",
            file = file,
            paragraphEnd = paragraphEnd,
            sentenceWeights = weights,
        )
        synthClips[start] = clip
        val rid = runId
        val epoch = synthEpoch
        val requestedVoice = voiceId
        val cancelled = clip.cancelled
        clip.future = synthExecutor.submit {
            var ok = false
            var skipped = false
            var errorCode: String? = null
            try {
                if (rid == runId && epoch == synthEpoch && !cancelled.get()) {
                    val audio = engine.synthesize(joined, requestedVoice) {
                        cancelled.get() || rid != runId || epoch != synthEpoch
                    }
                    if (audio.samples.isEmpty()) {
                        skipped = true
                        ok = true
                    } else if (rid == runId && epoch == synthEpoch && !cancelled.get()) {
                        val sampleRate = audio.sampleRate.takeIf { it > 0 } ?: 24000
                        val trailingPause = if (paragraphEnd) PARAGRAPH_PAUSE_SECONDS else GROUP_PAUSE_SECONDS
                        ok = saveNormalizedWav(audio.samples, sampleRate, file, trailingPause)
                    }
                }
            } catch (_: SynthesisCancelledException) {
            } catch (t: TtsUnavailableException) {
                errorCode = t.code
            } catch (t: Throwable) {
                if (!cancelled.get() && rid == runId && epoch == synthEpoch) {
                    Log.e(TAG, "系统语音合成失败", t)
                    errorCode = "synth-failed"
                }
            }
            if (!ok) deleteFile(file)
            if (cancelled.get() || rid != runId || epoch != synthEpoch) return@submit
            main.post {
                if (cancelled.get() || rid != runId || epoch != synthEpoch) {
                    deleteFile(file)
                    return@post
                }
                if (!ok) {
                    onSynthError(clip, errorCode ?: "synth-failed")
                    return@post
                }
                if (skipped) {
                    Log.i(TAG, "跳过无可发音内容的句子")
                    clip.skipped = true
                }
                onSynthDone(clip)
            }
        }
    }

    private fun fillPrefetch() {
        if (!speaking || paused || systemLoading || !systemMode || cloudMode) return
        var next = activeClip?.let { it.endIndex + 1 } ?: cursor
        var scheduled = 0
        while (next < chunks.size && scheduled < PREFETCH_GROUPS) {
            val existing = synthClips[next]
            if (existing != null) {
                next = existing.endIndex + 1
                scheduled += 1
                continue
            }
            if (SpeechTextNormalizer.sanitize(chunks.getOrNull(next)).isBlank()) {
                next += 1
                continue
            }
            val end = groupEndFor(next)
            scheduleSynth(next, end)
            next = end + 1
            scheduled += 1
        }
    }

    private fun saveNormalizedWav(
        samples: FloatArray,
        sampleRate: Int,
        file: File,
        trailingSilenceSeconds: Double = 0.0,
    ): Boolean {
        if (samples.isEmpty() || sampleRate <= 0) return false
        val frameLen = maxOf(1, sampleRate / 50)
        val frameCount = (samples.size + frameLen - 1) / frameLen
        val frameEnergy = DoubleArray(frameCount)
        for (i in samples.indices) {
            val value = samples[i].toDouble()
            frameEnergy[i / frameLen] += value * value
        }
        var maxFrameEnergy = 0.0
        for (energy in frameEnergy) {
            if (energy > maxFrameEnergy) maxFrameEnergy = energy
        }
        val threshold = maxFrameEnergy * 0.01
        var activeSq = 0.0
        var activeSamples = 0
        for (i in frameEnergy.indices) {
            val energy = frameEnergy[i]
            if (energy >= threshold && energy > 1e-9) {
                val start = i * frameLen
                val end = minOf(samples.size, start + frameLen)
                activeSq += energy
                activeSamples += (end - start)
            }
        }
        val rms = if (activeSamples > 0) kotlin.math.sqrt(activeSq / activeSamples) else 0.0
        val gain = if (rms > 1e-4) (0.11 / rms).coerceIn(0.15, 8.0).toFloat() else 1.0f
        val trailingSamples = (sampleRate * trailingSilenceSeconds.coerceAtLeast(0.0)).roundToInt()
        val dataSize = (samples.size + trailingSamples) * 2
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
        val fade = minOf(sampleRate / 200, samples.size / 4)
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
                        value = softLimit(value)
                        val pcm = (value.coerceIn(-1f, 1f) * 32767f).roundToInt()
                        chunk[index] = (pcm and 0xff).toByte()
                        chunk[index + 1] = ((pcm shr 8) and 0xff).toByte()
                        index += 2
                    }
                    out.write(chunk, 0, index)
                    offset += count
                }
                val silence = ByteArray(4096 * 2)
                var remaining = trailingSamples
                while (remaining > 0) {
                    val count = minOf(4096, remaining)
                    out.write(silence, 0, count * 2)
                    remaining -= count
                }
            }
            true
        } catch (e: Exception) {
            Log.w(TAG, "写入系统语音 WAV 失败", e)
            deleteFile(file)
            false
        }
    }

    private fun softLimit(value: Float): Float {
        val magnitude = abs(value)
        if (magnitude <= SOFT_LIMIT_KNEE) return value
        val sign = if (value < 0f) -1f else 1f
        val span = SOFT_LIMIT_CEILING - SOFT_LIMIT_KNEE
        val limited = SOFT_LIMIT_KNEE + span * tanh((magnitude - SOFT_LIMIT_KNEE) / span)
        return sign * minOf(limited, SOFT_LIMIT_CEILING)
    }

    private fun onSynthError(clip: SynthClip, event: String) {
        if (synthClips[clip.index] === clip) synthClips.remove(clip.index)
        deleteFile(clip.file)
        Log.w(TAG, "系统语音合成失败：$event")
        fail(event)
    }

    private fun onSynthDone(clip: SynthClip) {
        val current = synthClips[clip.index]
        if (current !== clip) {
            deleteFile(clip.file)
            return
        }
        clip.ready = true
        if (speaking && !paused && player == null) {
            val current = synthClips[cursor]
            if (current != null && current.ready) playCurrent()
        }
    }

    private fun startPlayer(clip: SynthClip) {
        releasePlayer()
        if (!speaking || paused) {
            deleteFile(clip.file)
            return
        }
        val mp = MediaPlayer()
        player = mp
        currentPlayFile = clip.file
        try {
            mp.setAudioAttributes(audioAttributes)
            mp.setDataSource(clip.file.absolutePath)
            mp.setOnCompletionListener { completed ->
                if (completed === mp) main.post { onPlaybackComplete(mp, clip) }
            }
            mp.setOnErrorListener { _, what, extra ->
                Log.w(TAG, "MediaPlayer 播放错误 what=$what extra=$extra")
                main.post { onPlaybackError(mp, clip) }
                true
            }
            mp.prepare()
            applyVolumeGain()
            mp.start()
            applyPlaybackSpeed()
            applyVolumeGain()
            activeClip = clip
            activeSentenceIndex = clip.index
            cursor = clip.index
            emit("chunk", clip.index, chunks.getOrNull(clip.index).orEmpty())
            updateNotification()
            startSentenceTicker(clip)
            fillPrefetch()
        } catch (e: Exception) {
            Log.w(TAG, "语音播放失败", e)
            releasePlayer()
            fail("error")
        }
    }

    private fun startSentenceTicker(clip: SynthClip) {
        stopSentenceTicker()
        if (clip.endIndex <= clip.index) return
        val runnable = object : Runnable {
            override fun run() {
                val current = activeClip
                if (current !== clip) return
                val mp = player
                if (mp == null || paused || !speaking) return
                val duration = try {
                    mp.duration
                } catch (_: Exception) {
                    0
                }
                val position = try {
                    mp.currentPosition
                } catch (_: Exception) {
                    0
                }
                if (duration > 0 && position >= 0) {
                    val fraction = (position.toDouble() / duration.toDouble()).coerceIn(0.0, 1.0)
                    val sentence = sentenceAt(current, fraction)
                    if (sentence != activeSentenceIndex && sentence in current.index..current.endIndex) {
                        activeSentenceIndex = sentence
                        cursor = sentence
                        emit("chunk", sentence, chunks.getOrNull(sentence).orEmpty())
                        emit("progress")
                        updateNotification()
                    }
                }
                main.postDelayed(this, SENTENCE_TICK_MS)
            }
        }
        sentenceTicker = runnable
        main.postDelayed(runnable, SENTENCE_TICK_MS)
    }

    private fun stopSentenceTicker() {
        sentenceTicker?.let { main.removeCallbacks(it) }
        sentenceTicker = null
    }

    private fun sentenceAt(clip: SynthClip, fraction: Double): Int {
        val weights = clip.sentenceWeights
        val total = weights.sum().coerceAtLeast(1)
        val target = (fraction * total).toInt().coerceIn(0, total - 1)
        var acc = 0
        for (index in weights.indices) {
            acc += weights[index].coerceAtLeast(1)
            if (target < acc) return clip.index + index
        }
        return clip.endIndex
    }

    private fun onPlaybackComplete(mp: MediaPlayer, clip: SynthClip) {
        if (player !== mp || activeClip !== clip) return
        releasePlayer()
        if (!speaking || paused) return
        cursor = clip.endIndex + 1
        emit("progress")
        fillPrefetch()
        if (cursor < chunks.size) playCurrent() else onDrained()
    }

    private fun onPlaybackError(mp: MediaPlayer, clip: SynthClip) {
        if (player !== mp || activeClip !== clip) return
        releasePlayer()
        Log.w(TAG, "语音播放中断")
        fail("error")
    }

    private fun onDrained() {
        releasePlayer()
        cancelPendingSynth()
        speaking = false
        waiting = true
        waitingForBuffer = false
        abandonAudioFocus()
        updateNotification()
        emit("done")
    }

    private fun fail(event: String = "error") {
        clearSleepTimer()
        speaking = false
        waiting = false
        paused = false
        pausedByFocus = false
        waitingForBuffer = false
        chunks.clear()
        paragraphEnds.clear()
        cursor = 0
        cloudMode = false
        cloudUnits.clear()
        cloudTotalChunks = 0
        cloudUnitIndex = -1
        activeCloudUnit = null
        cloudSentenceIndex = -1
        runId += 1
        cancelPrepare()
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseEngine()
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        emit(event)
    }

    /* ---------------- 音量与临时文件 ---------------- */

    private fun applyPlaybackSpeed() {
        val mp = player ?: return
        try {
            val params = (mp.playbackParams ?: PlaybackParams()).setSpeed(rate.coerceIn(0.5f, 2.0f))
            params.setPitch(1.0f)
            mp.playbackParams = params
        } catch (e: Exception) {
            Log.w(TAG, "调整播放语速失败", e)
        }
    }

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
        stopSentenceTicker()
        stopCloudTicker()
        activeClip = null
        activeSentenceIndex = -1
        activeCloudUnit = null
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
        val pending = synthClips.values.toList()
        synthClips.clear()
        pending.forEach { clip ->
            clip.cancelled.set(true)
            clip.future?.cancel(false)
            deleteFile(clip.file)
        }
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
                pausedByFocus = false
                waitingForBuffer = false
                cloudMode = false
                cancelPrepare()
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
            systemLoading -> "正在准备系统语音…"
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
        val raw = if (cloudMode) {
            val unit = activeCloudUnit ?: cloudUnits.getOrNull(cloudUnitIndex)
            val sentence = unit?.sentences?.getOrNull(cloudSentenceIndex.coerceAtLeast(0))
            sentence?.text
        } else {
            chunks.getOrNull(cursor)
        }
        val text = raw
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

    private fun emit(event: String, index: Int = -1, text: String = "") {
        try {
            listener?.onEvent(event, index, text)
        } catch (_: Exception) {
        }
    }
}
