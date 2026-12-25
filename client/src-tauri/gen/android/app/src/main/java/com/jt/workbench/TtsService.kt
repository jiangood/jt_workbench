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
import kotlin.math.log10
import kotlin.math.roundToInt

/**
 * 原生语音合成（听书）。
 *
 * <p>朗读队列放在原生侧，网页只需在开始/续读下一章时把切好的文本发过来；后台播放时
 * WebView 的 JS 定时器可能被节流，但每句读完由原生直接续读，不依赖网页回调。</p>
 *
 * <p>使用端侧离线语音 MOSS-TTS-Nano（ONNX Runtime CPU 推理，6 个中文参考音色，
 * 模型由下载界面提前安装到应用私有目录，朗读时完全离线、无兜底引擎）。每句合成到临时 WAV 后做
 * 响度归一，用 MediaPlayer + LoudnessEnhancer 播放，语速通过 MediaPlayer 播放参数调整；
 * 后台按顺序提前合成后续一句，尽量消除句子/段落之间的停顿；同时限制线程数并在机身温度偏高时
 * 暂停后台预取，降低手机持续推理发热。</p>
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
        /** 当前句之外最多提前合成的句数：MOSS 自回归推理较耗电，只预取 1 句以降低发热 */
        private const val PREFETCH_AHEAD = 1
        /** 首个片段就绪即开始播放，避免等待缓冲带来的首句静默 */
        private const val START_BUFFER_READY = 1
    }

    interface Listener {
        fun onEvent(event: String, index: Int, text: String)
    }

    inner class LocalBinder : Binder() {
        fun service(): TtsService = this@TtsService
    }

    private data class SynthClip(
        val index: Int,
        val id: String,
        val file: File,
        var ready: Boolean = false,
        /** 文本无可发音内容（纯英文/符号等），跳过该句而不是报合成失败 */
        var skipped: Boolean = false,
        var future: Future<*>? = null,
        val cancelled: AtomicBoolean = AtomicBoolean(false)
    )

    private val binder = LocalBinder()
    private val main = Handler(Looper.getMainLooper())

    /* ---------------- 端侧神经语音 ---------------- */

    private val neuralExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread({
            try {
                // 神经语音合成本身已受限线程数，用后台优先级让出 UI/音频线程，避免抢占导致整机功耗抬升
                android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND)
            } catch (_: Exception) {
            }
            runnable.run()
        }, "jt-neural-tts").apply { isDaemon = true }
    }
    @Volatile
    private var ttsEngine: TtsEngine? = null
    @Volatile
    private var thermalReduced = false
    private var thermalListener: Any? = null
    private var loadedVoiceId = TtsModel.DEFAULT_VOICE_INDEX
    private var neuralMode = false
    private var neuralLoading = false
    private var prepareToken = 0

    private val chunks = ArrayList<String>()
    private var cursor = 0
    private var speaking = false
    private var waiting = false
    private var paused = false
    private var rate = 1.0f
    private var voiceId = TtsModel.DEFAULT_VOICE_INDEX
    private var label = ""
    private var bookTitle = ""
    @Volatile
    private var runId = 0
    /** 新一轮朗读开始时等待缓冲达到 START_BUFFER_READY 再播放，降低开头卡顿 */
    private var waitingForBuffer = false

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

    private var volumeGain = TtsModel.MIN_VOLUME
    @Volatile
    private var synthEpoch = 0
    private var synthSeq = 0
    /** 已提交合成的音频：key 为句子下标，value 包含合成中/已就绪的片段 */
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
        TtsModel.cleanupLegacy(this)
        createChannel()
        setupMediaSession()
        setupThermalListener()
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
        clearSleepTimer()
        teardownThermalListener()
        cancelNeuralPrepare()
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseEngine()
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
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        pausedByFocus = false
        label = title
        this.bookTitle = bookTitle
        chunks.clear()
        chunks.addAll(list)
        cursor = 0
        paused = false
        speaking = true
        waiting = false
        waitingForBuffer = true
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
        } else if (neuralMode && !neuralLoading) {
            fillPrefetch()
        }
        updateNotification()
    }

    /** 当前是否具备开始朗读的条件：离线神经语音已就绪且不在准备模型 */
    private fun speechReady(): Boolean = !neuralLoading && neuralMode

    private fun sameEngineModel(first: Int, second: Int): Boolean {
        val a = TtsModel.voice(TtsModel.normalizeVoice(first))
        val b = TtsModel.voice(TtsModel.normalizeVoice(second))
        return a.engine == b.engine && a.modelDir == b.modelDir
    }

    private fun createEngine(voice: TtsModel.Voice): TtsEngine =
        MossTtsEngine(
            modelRoot = TtsModel.ttsModelDir(this),
            tokenizerFile = TtsModel.tokenizerFile(this),
            cpuThreads = TtsModel.mossThreadCount(),
        )

    private fun playOrPrepare() {
        if (neuralMode && sameEngineModel(loadedVoiceId, voiceId) && ttsEngine != null) {
            requestAudioFocus()
            playCurrent()
            return
        }
        // 音色共用同一 MOSS 模型包；只有模型未加载或需要重建引擎时才重新加载
        if (neuralMode || ttsEngine != null) releaseEngine()
        prepareNeuralThenPlay()
    }

    private fun prepareNeuralThenPlay() {
        cancelNeuralPrepare()
        val rid = runId
        val token = prepareToken
        // 仅提供 arm64-v8a 的 ONNX Runtime 与 INT8 模型
        if (!TtsModel.abiSupported()) {
            neuralLoading = true
            failNeural("unsupported", rid, token)
            return
        }
        neuralLoading = true
        updateNotification()
        loadNeuralAsync(rid, token)
    }

    private fun loadNeuralAsync(rid: Int, token: Int) {
        neuralLoading = true
        emit("loading")
        val targetIndex = TtsModel.normalizeVoice(voiceId)
        val targetVoice = TtsModel.voice(targetIndex)
        neuralExecutor.execute {
            var loaded: TtsEngine? = null
            var missingModel = false
            try {
                if (!targetVoice.installed(this)) {
                    missingModel = true
                } else {
                    if (rid != runId || token != prepareToken) return@execute
                    loaded = createEngine(targetVoice)
                }
            } catch (t: Throwable) {
                Log.e(TAG, "初始化离线语音失败", t)
            }
            if (rid != runId || token != prepareToken) {
                loaded?.let { try { it.close() } catch (_: Exception) {} }
                return@execute
            }
            if (loaded != null) {
                // 旧引擎在合成线程上关闭，避免与正在进行的推理并发
                ttsEngine?.let { old -> try { old.close() } catch (_: Exception) {} }
            }
            main.post {
                if (rid != runId || token != prepareToken) {
                    loaded?.let { try { it.close() } catch (_: Exception) {} }
                    return@post
                }
                neuralLoading = false
                if (loaded != null) {
                    ttsEngine = loaded
                    loadedVoiceId = targetIndex
                    neuralMode = true
                    updateNotification()
                    if (speaking && !paused) {
                        requestAudioFocus()
                        playCurrent()
                    }
                } else if (missingModel) {
                    failNeural("neural-model-missing", rid, token)
                } else {
                    failNeural("neural-load-failed", rid, token)
                }
            }
        }
    }

    /** 离线语音准备失败：停止当前会话并通知前端（无兜底引擎） */
    private fun failNeural(event: String, rid: Int = runId, token: Int = prepareToken) {
        if (rid != runId || token != prepareToken) return
        Log.w(TAG, "离线语音不可用：$event")
        fail(event)
    }

    private fun cancelNeuralPrepare() {
        prepareToken += 1
        neuralLoading = false
    }

    /** 释放 ONNX Runtime 会话（在合成线程中顺序关闭，避免和推理并发） */
    private fun releaseEngine() {
        val engine = ttsEngine
        ttsEngine = null
        loadedVoiceId = -1
        neuralMode = false
        if (engine == null) return
        try {
            neuralExecutor.execute {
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
        // 暂停后不再后台预合成，避免锁屏暂停时继续跑 CPU 推理
        cancelPendingSynth()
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
        if (cursor < chunks.size) {
            speaking = true
            waiting = false
            requestAudioFocus()
            val mp = player
            if (mp != null) {
                try {
                    mp.start()
                    applyPlaybackSpeed()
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
        cursor = 0
        label = ""
        bookTitle = ""
        waitingForBuffer = false
        runId += 1
        cancelNeuralPrepare()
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
        if (!speaking || neuralLoading || !neuralMode || paused) return
        applyPlaybackSpeed()
    }

    /** 切换音色：所有音色共用 MOSS 模型包，仅用新的参考音色重新合成当前句 */
    fun setVoice(value: Int) {
        val requested = TtsModel.normalizeVoice(value)
        if (requested == voiceId) return
        voiceId = requested
        if (!speaking) return
        cancelPendingSynth()
        releasePlayer()
        val sameEngine = neuralMode && !neuralLoading && ttsEngine != null &&
            sameEngineModel(loadedVoiceId, requested)
        if (!sameEngine) {
            // 模型尚未加载或需要重建：释放旧引擎并异步加载，完成后自动从当前句继续
            releaseEngine()
            prepareNeuralThenPlay()
            return
        }
        if (!paused) {
            emit("voice-switching")
            playCurrent(suppressBuffering = true)
        }
    }

    fun setVolume(value: Float) {
        volumeGain = value.coerceIn(TtsModel.MIN_VOLUME, TtsModel.MAX_VOLUME)
        applyVolumeGain()
    }

    /** 定时关闭：seconds <= 0 取消；后台/锁屏时仍由原生计时并停止播放 */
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

    /* ---------------- 合成与播放 ---------------- */

    private fun playCurrent(suppressBuffering: Boolean = false) {
        if (!speaking || paused || neuralLoading || !neuralMode) return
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
            val clip = synthClips[cursor]
            if (clip != null) {
                if (!clip.ready) return
                if (clip.skipped) {
                    // 该句没有可发音内容（如纯英文/符号）：直接续读下一句
                    synthClips.remove(cursor)
                    cursor += 1
                    emit("progress")
                    fillPrefetch()
                    continue
                }
                if (waitingForBuffer) {
                    val hasMore = (cursor + 1 until chunks.size).any {
                        sanitizeSpeechText(chunks.getOrNull(it)).isNotBlank()
                    }
                    val readyCount = synthClips.values.count { it.ready && !it.skipped }
                    if (hasMore && readyCount < START_BUFFER_READY) return
                    waitingForBuffer = false
                }
                synthClips.remove(cursor)
                startPlayer(clip.file, cursor)
                return
            }
            scheduleSynth(cursor)
            fillPrefetch()
            if (speaking && !paused && !suppressBuffering) emit("buffering")
            return
        }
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

    /** 提交一句合成；后续多句会按顺序排在同一个合成线程里提前生成 */
    private fun scheduleSynth(index: Int) {
        if (!neuralMode || neuralLoading) return
        if (synthClips.containsKey(index)) return
        val text = sanitizeSpeechText(chunks.getOrNull(index))
        if (text.isBlank()) return
        val engine = ttsEngine ?: return
        val file = newSynthFile(index)
        val clip = SynthClip(index, "jt-n-$runId-$synthEpoch-$synthSeq-$index", file)
        synthClips[index] = clip
        val rid = runId
        val epoch = synthEpoch
        val requestedVoice = TtsModel.voiceName(voiceId)
        val cancelled = clip.cancelled
        clip.future = neuralExecutor.submit {
            var ok = false
            var skipped = false
            try {
                if (rid == runId && epoch == synthEpoch && !cancelled.get()) {
                    val audio = engine.synthesize(text, requestedVoice) {
                        cancelled.get() || rid != runId || epoch != synthEpoch
                    }
                    if (audio.samples.isEmpty()) {
                        // 纯符号/表情等无可发音内容：底层返回空音频，标记跳过当前句
                        skipped = true
                        ok = true
                    } else if (rid == runId && epoch == synthEpoch && !cancelled.get()) {
                        val sampleRate = audio.sampleRate.takeIf { it > 0 } ?: TtsModel.SAMPLE_RATE
                        ok = saveNormalizedWav(audio.samples, sampleRate, file)
                    }
                }
            } catch (_: SynthesisCancelledException) {
                // 切音色/跳句/暂停已放弃这段合成，立刻让出推理线程给新任务
            } catch (t: Throwable) {
                if (!cancelled.get() && rid == runId && epoch == synthEpoch) {
                    Log.e(TAG, "离线语音合成失败", t)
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
                    onNeuralSynthError(clip)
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

    /** 提前合成当前句之后的一句，填满播放缓冲，减少句子/段落之间等待合成的停顿 */
    private fun fillPrefetch() {
        if (thermalReduced || !speaking || paused || neuralLoading || !neuralMode) return
        val last = minOf(chunks.size - 1, cursor + PREFETCH_AHEAD)
        if (last <= cursor) return
        for (index in (cursor + 1)..last) {
            if (!synthClips.containsKey(index)) scheduleSynth(index)
        }
    }

    /** 机身温度偏高时暂停后台预取，并取消尚未播放的待合成片段，降低持续 CPU 负载 */
    private fun trimPrefetch() {
        val pending = synthClips.entries.filter { it.key > cursor }.map { it.value }
        if (pending.isEmpty()) return
        for (clip in pending) {
            if (synthClips[clip.index] === clip) synthClips.remove(clip.index)
            clip.cancelled.set(true)
            clip.future?.cancel(false)
            deleteFile(clip.file)
        }
        Log.i(TAG, "机身温度偏高，暂停后台预合成")
    }

    /**
     * 把神经语音 PCM 写成 16-bit WAV：按有效语音帧（忽略静音/气声）做响度归一，
     * 目标 RMS 约 -19dBFS，峰值限幅 0.97，并加 5ms 淡入淡出，
     * 避免逐句合成带来的音量忽大忽小和播放边界爆音。
     */
    private fun saveNormalizedWav(samples: FloatArray, sampleRate: Int, file: File): Boolean {
        if (samples.isEmpty() || sampleRate <= 0) return false
        val frameLen = maxOf(1, sampleRate / 50)
        val frameCount = (samples.size + frameLen - 1) / frameLen
        val frameEnergy = DoubleArray(frameCount)
        var peak = 0.0
        for (i in samples.indices) {
            val value = samples[i].toDouble()
            frameEnergy[i / frameLen] += value * value
            val magnitude = kotlin.math.abs(value)
            if (magnitude > peak) peak = magnitude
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
        var gain = if (rms > 1e-4) (0.11 / rms).coerceIn(0.2, 6.0).toFloat() else 1.0f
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
            Log.w(TAG, "写入离线语音 WAV 失败", e)
            deleteFile(file)
            false
        }
    }

    private fun onNeuralSynthError(clip: SynthClip) {
        if (synthClips[clip.index] === clip) synthClips.remove(clip.index)
        deleteFile(clip.file)
        Log.w(TAG, "离线语音合成失败，停止朗读")
        failNeural("neural-synth-failed")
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
            applyPlaybackSpeed()
            applyVolumeGain()
            emit("chunk", index, chunks.getOrNull(index).orEmpty())
            updateNotification()
            fillPrefetch()
        } catch (e: Exception) {
            Log.w(TAG, "语音播放失败", e)
            releasePlayer()
            fail("error")
        }
    }

    private fun onPlaybackComplete(mp: MediaPlayer, index: Int) {
        if (player !== mp) return
        releasePlayer()
        if (!speaking || paused) return
        if (index != cursor) return
        cursor += 1
        emit("progress")
        fillPrefetch()
        if (cursor < chunks.size) playCurrent() else onDrained()
    }

    private fun onPlaybackError(mp: MediaPlayer, index: Int) {
        if (player !== mp) return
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
        cursor = 0
        runId += 1
        cancelNeuralPrepare()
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

    /** 语速通过 MediaPlayer 的时间拉伸播放参数实现（保持音高，不需要重新合成） */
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
        if (volumeGain <= TtsModel.MIN_VOLUME + 0.001f) {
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
        val pending = synthClips.values.toList()
        synthClips.clear()
        pending.forEach { clip ->
            // 排队中的任务直接取消，正在推理的任务通过协作标记在下一帧中止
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
                pausedByFocus = false
                waitingForBuffer = false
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
            neuralLoading -> "正在加载离线语音模型…"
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

    /* ---------------- 机身温度 ---------------- */

    private fun setupThermalListener() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        val power = getSystemService(PowerManager::class.java) ?: return
        try {
            thermalReduced = power.currentThermalStatus >= PowerManager.THERMAL_STATUS_MODERATE
            val listener = PowerManager.OnThermalStatusChangedListener { status ->
                thermalReduced = status >= PowerManager.THERMAL_STATUS_MODERATE
                if (thermalReduced) main.post { trimPrefetch() }
            }
            thermalListener = listener
            power.addThermalStatusListener(listener)
        } catch (_: Exception) {
        }
    }

    private fun teardownThermalListener() {
        val listener = thermalListener as? PowerManager.OnThermalStatusChangedListener ?: return
        thermalListener = null
        try {
            getSystemService(PowerManager::class.java)?.removeThermalStatusListener(listener)
        } catch (_: Exception) {
        }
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
