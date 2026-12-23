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
import java.io.File
import java.util.Locale
import kotlin.math.log10
import kotlin.math.roundToInt

/**
 * 原生语音合成（听书）。
 *
 * <p>朗读队列放在原生侧，网页只需在开始/续读下一章时把切好的文本发过来；后台播放时
 * WebView 的 JS 定时器可能被节流，但每句读完由原生直接续读，不依赖网页回调。</p>
 *
 * <p>优先把句子合成到临时 WAV 再用 MediaPlayer + LoudnessEnhancer 播放，以便走媒体音量流并
 * 支持音量增强；合成或播放器不可用时回退到 TextToSpeech 直接朗读。</p>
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
    }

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
    private var pendingPlay = false
    private val triedEngines = mutableSetOf<String>()
    private var anyEngine = false
    private var engineGeneration = 0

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
        releaseWakeLock()
        mediaSession?.isActive = false
        mediaSession?.release()
        mediaSession = null
        super.onDestroy()
    }

    fun isReady(): Boolean = ready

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
        if (ready) {
            requestAudioFocus()
            playCurrent()
        } else {
            pendingPlay = true
        }
        updateNotification()
        emit("start")
    }

    fun appendQueue(list: List<String>, title: String, bookTitle: String = "") {
        if (list.isEmpty() || unsupported) return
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
            if (ready) {
                requestAudioFocus()
                playCurrent()
            } else {
                pendingPlay = true
            }
            emit("start")
        }
        updateNotification()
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
            if (!ready) {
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
            try {
                tts?.stop()
            } catch (_: Exception) {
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
        if (pendingPlay && speaking && !paused) {
            pendingPlay = false
            requestAudioFocus()
            playCurrent()
        }
    }

    /** reason: no-engine（没有可用引擎）/ no-voice（有引擎但没有中文语音包） */
    private fun markUnsupported(reason: String) {
        unsupported = true
        ready = false
        speaking = false
        waiting = false
        paused = false
        pendingPlay = false
        pausedByFocus = false
        releasePlayer()
        cancelPendingSynth()
        cleanupTempFiles()
        abandonAudioFocus()
        try {
            tts?.shutdown()
        } catch (_: Exception) {
        }
        tts = null
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        Log.w(TAG, "语音朗读不可用：$reason")
        emit(reason)
    }

    /* ---------------- 合成与播放 ---------------- */

    private fun playCurrent() {
        if (!ready || !speaking || paused) return
        if (cursor >= chunks.size) {
            onDrained()
            return
        }
        val text = chunks.getOrNull(cursor)
        if (text.isNullOrBlank()) {
            onDrained()
            return
        }
        if (directFallback) {
            speakDirect(cursor)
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
        discardPrefetch()
        startSynth(cursor, isPrefetch = false)
    }

    private fun startSynth(index: Int, isPrefetch: Boolean) {
        val engine = tts
        val text = chunks.getOrNull(index)
        if (engine == null || text.isNullOrBlank()) {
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

    private fun prefetchNext() {
        if (directFallback || !ready || paused || !speaking) return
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
        val text = chunks.getOrNull(index)
        if (text.isNullOrBlank()) {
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
