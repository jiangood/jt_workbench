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

/** 系统语音引擎返回的可选音色。 */
data class TtsVoiceOption(
    val value: String,
    val label: String,
    val hint: String,
)

/**
 * 原生系统语音朗读（听书）。
 *
 * <p>朗读队列放在原生侧，网页只需在开始/续读下一章时把切好的文本发过来；后台播放时
 * WebView 的 JS 定时器可能被节流，但每句读完由原生直接续读，不依赖网页回调。</p>
 *
 * <p>使用设备自带的 Android TextToSpeech 引擎（跟随系统语音设置与系统音色），
 * 逐句送入系统引擎按顺序播放，不再下载或打包任何离线语音模型。
 * 前台服务 + 常亮锁保证锁屏/切后台后继续朗读，通知栏提供暂停/继续/停止。</p>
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
        private const val TTS_INIT_TIMEOUT_MS = 10_000L
    }

    interface Listener {
        fun onEvent(event: String, index: Int, text: String)
    }

    inner class LocalBinder : Binder() {
        fun service(): TtsService = this@TtsService
    }

    private val binder = LocalBinder()
    private val main = Handler(Looper.getMainLooper())

    /* ---------------- 系统语音引擎 ---------------- */

    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var ttsInitPending = false
    private var ttsInitSeq = 0
    private var ttsInitTimeout: Runnable? = null
    private var ttsInitRetryCount = 0
    private var appliedVoiceKey: String? = null
    private var languageSupported = true

    private val chunks = ArrayList<String>()
    private var cursor = 0
    private var speaking = false
    private var waiting = false
    private var paused = false
    private var voiceId = ""
    private var label = ""
    private var bookTitle = ""
    @Volatile
    private var runId = 0
    private var utteranceSeq = 0
    private var activeUtteranceId = ""

    /* ---------------- 音频焦点 ---------------- */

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

    private var mediaSession: MediaSession? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false
    private var sleepRunnable: Runnable? = null

    var listener: Listener? = null

    private val utteranceListener = object : UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) {
            main.post {
                if (utteranceId == activeUtteranceId && speaking && !paused) {
                    emit("progress")
                }
            }
        }

        override fun onDone(utteranceId: String?) {
            main.post {
                if (utteranceId != activeUtteranceId) return@post
                activeUtteranceId = ""
                if (!speaking || paused) return@post
                cursor += 1
                emit("progress")
                if (cursor < chunks.size) speakCurrent() else onDrained()
            }
        }

        @Deprecated("Deprecated in Java")
        override fun onError(utteranceId: String?) {
            onError(utteranceId, TextToSpeech.ERROR)
        }

        override fun onError(utteranceId: String?, errorCode: Int) {
            main.post {
                if (utteranceId != activeUtteranceId) return@post
                activeUtteranceId = ""
                if (!speaking || paused) return@post
                Log.w(TAG, "系统语音朗读失败 errorCode=$errorCode")
                fail("error")
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        cleanupLegacyModelFiles()
        createChannel()
        setupMediaSession()
        initTts()
    }

    /** 听书已改用系统 TTS，清理旧版本下载的离线语音模型与临时合成文件以释放空间 */
    private fun cleanupLegacyModelFiles() {
        try {
            File(applicationContext.filesDir, "tts").deleteRecursively()
            File(applicationContext.cacheDir, "tts").deleteRecursively()
        } catch (_: Exception) {
        }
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
        invalidateUtterance()
        releaseTts()
        abandonAudioFocus()
        releaseWakeLock()
        mediaSession?.isActive = false
        mediaSession?.release()
        mediaSession = null
        super.onDestroy()
    }

    fun isTtsInitialized(): Boolean = ttsReady || !ttsInitPending

    fun isReady(): Boolean = ttsReady

    fun availableVoices(): List<TtsVoiceOption> {
        if (!ttsReady) return emptyList()
        val engine = tts ?: return emptyList()
        val voices = try {
            engine.voices
        } catch (e: Exception) {
            Log.w(TAG, "读取系统音色列表失败", e)
            null
        } ?: return emptyList()
        return voices
            .filter { it != null }
            .map { voice ->
                val locale = voice.locale
                val label = voice.name?.trim().orEmpty().ifBlank { locale.displayName }
                val hint = buildList {
                    locale.displayName.takeIf { it.isNotBlank() }?.let { add(it) }
                    add(if (voice.isNetworkConnectionRequired) "在线" else "本地")
                }.joinToString(" · ")
                TtsVoiceOption(value = voice.name.orEmpty(), label = label, hint = hint)
            }
            .filter { it.value.isNotBlank() }
            .distinctBy { it.value }
            .sortedWith(
                compareBy<TtsVoiceOption>(
                    { !it.hint.contains("中文") && !it.value.startsWith("zh", true) && !it.value.startsWith("cmn", true) },
                    { it.label.lowercase(Locale.ROOT) },
                )
            )
    }

    private fun initTts() {
        if (ttsInitPending || ttsReady) return
        ttsInitPending = true
        appliedVoiceKey = null
        val seq = ++ttsInitSeq
        scheduleTtsInitTimeout(seq)
        try {
            tts = TextToSpeech(applicationContext) { status ->
                main.post { onTtsInit(seq, status) }
            }
        } catch (e: Exception) {
            Log.e(TAG, "创建系统语音引擎失败", e)
            if (seq == ttsInitSeq) {
                clearTtsInitTimeout()
                ttsInitPending = false
                if (speaking) fail("tts-init-failed")
            }
        }
    }

    private fun scheduleTtsInitTimeout(seq: Int) {
        clearTtsInitTimeout()
        val runnable = Runnable {
            ttsInitTimeout = null
            if (seq != ttsInitSeq || !ttsInitPending) return@Runnable
            Log.w(TAG, "系统语音引擎初始化超时")
            releaseTts()
            if (speaking) {
                ttsInitRetryCount += 1
                if (ttsInitRetryCount <= 1) {
                    initTts()
                    emit("loading")
                } else {
                    ttsInitRetryCount = 0
                    fail("tts-init-failed")
                }
            }
        }
        ttsInitTimeout = runnable
        main.postDelayed(runnable, TTS_INIT_TIMEOUT_MS)
    }

    private fun clearTtsInitTimeout() {
        ttsInitTimeout?.let { main.removeCallbacks(it) }
        ttsInitTimeout = null
    }

    private fun ensureTts() {
        if (ttsReady || ttsInitPending) return
        releaseTts()
        initTts()
    }

    private fun releaseTts() {
        ttsInitSeq += 1
        clearTtsInitTimeout()
        val engine = tts
        tts = null
        ttsReady = false
        ttsInitPending = false
        appliedVoiceKey = null
        if (engine != null) {
            try {
                engine.setOnUtteranceProgressListener(null)
            } catch (_: Exception) {
            }
            try {
                engine.stop()
            } catch (_: Exception) {
            }
            try {
                engine.shutdown()
            } catch (_: Exception) {
            }
        }
    }

    private fun onTtsInit(seq: Int, status: Int) {
        if (seq != ttsInitSeq) return
        clearTtsInitTimeout()
        ttsInitPending = false
        val engine = tts
        if (status != TextToSpeech.SUCCESS || engine == null) {
            Log.w(TAG, "系统语音引擎初始化失败 status=$status")
            releaseTts()
            if (speaking) fail("tts-init-failed")
            return
        }
        ttsReady = true
        ttsInitRetryCount = 0
        appliedVoiceKey = null
        try {
            engine.setAudioAttributes(audioAttributes)
            engine.setOnUtteranceProgressListener(utteranceListener)
        } catch (e: Exception) {
            Log.w(TAG, "配置系统语音引擎失败", e)
        }
        applyVoice(force = true)
        updateNotification()
        if (speaking && !paused) {
            requestAudioFocus()
            speakCurrent()
        }
    }

    private fun applyVoice(force: Boolean = false) {
        val engine = tts ?: return
        if (!ttsReady) return
        val key = voiceId
        if (!force && key == appliedVoiceKey) return
        appliedVoiceKey = key
        val selected = if (key.isNotBlank()) {
            try {
                engine.voices?.firstOrNull { it?.name == key }
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        if (selected != null) {
            val locale = selected.locale
            if (locale != null) {
                try {
                    engine.setLanguage(locale)
                } catch (_: Exception) {
                }
            }
            val result = try {
                engine.setVoice(selected)
            } catch (_: Exception) {
                TextToSpeech.ERROR
            }
            if (result == TextToSpeech.SUCCESS) {
                languageSupported = true
                return
            }
        }
        languageSupported = applyDefaultChineseLanguage(engine)
    }

    private fun applyDefaultChineseLanguage(engine: TextToSpeech): Boolean {
        val locales = listOf(
            Locale.SIMPLIFIED_CHINESE,
            Locale.CHINESE,
            Locale.forLanguageTag("zh-CN"),
            Locale.forLanguageTag("zh-TW"),
        )
        for (locale in locales) {
            val result = try {
                engine.setLanguage(locale)
            } catch (_: Exception) {
                TextToSpeech.LANG_NOT_SUPPORTED
            }
            if (result >= TextToSpeech.LANG_AVAILABLE) return true
        }
        return false
    }

    /* ---------------- 队列控制 ---------------- */

    fun startQueue(
        list: List<String>,
        title: String,
        bookTitle: String = "",
        voice: String = "",
    ) {
        if (list.isEmpty()) return
        voiceId = voice.trim()
        appliedVoiceKey = null
        ttsInitRetryCount = 0
        pausedByFocus = false
        label = title
        this.bookTitle = bookTitle
        chunks.clear()
        chunks.addAll(list)
        cursor = 0
        paused = false
        speaking = true
        waiting = false
        runId += 1
        invalidateUtterance()
        acquireWakeLock()
        ensureForeground()
        emit("start")
        if (ttsReady) {
            applyVoice(force = true)
            requestAudioFocus()
            speakCurrent()
        } else {
            ensureTts()
            emit("loading")
            updateNotification()
        }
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
            invalidateUtterance()
            paused = false
            pausedByFocus = false
            waiting = false
            speaking = true
            ttsInitRetryCount = 0
            runId += 1
            acquireWakeLock()
            ensureForeground()
            emit("start")
            if (ttsReady) {
                applyVoice(force = true)
                requestAudioFocus()
                speakCurrent()
            } else {
                ensureTts()
                emit("loading")
            }
        }
        updateNotification()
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
        invalidateUtterance()
        if (speaking && !paused) {
            if (ttsReady) {
                applyVoice()
                requestAudioFocus()
                speakCurrent()
            } else {
                ensureTts()
                emit("loading")
            }
        }
        updateNotification()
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
        invalidateUtterance()
        releaseWakeLock()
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
        ttsInitRetryCount = 0
        acquireWakeLock()
        emit("resumed")
        if (cursor < chunks.size) {
            speaking = true
            waiting = false
            if (ttsReady) {
                applyVoice()
                requestAudioFocus()
                speakCurrent()
            } else {
                ensureTts()
                emit("loading")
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
        runId += 1
        invalidateUtterance()
        abandonAudioFocus()
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        if (wasActive) emit("stopped")
        stopSelf()
    }

    /** 切换系统音色；切换后从当前句重新朗读 */
    fun setVoice(value: String) {
        val requested = value.trim()
        if (requested == voiceId) return
        voiceId = requested
        appliedVoiceKey = null
        if (!speaking || !ttsReady) {
            if (speaking && !ttsReady) ensureTts()
            return
        }
        invalidateUtterance()
        if (paused) {
            applyVoice()
            updateNotification()
            return
        }
        emit("voice-switching")
        applyVoice()
        speakCurrent()
        updateNotification()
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

    /* ---------------- 朗读 ---------------- */

    private fun invalidateUtterance() {
        activeUtteranceId = ""
        utteranceSeq += 1
        try {
            tts?.stop()
        } catch (_: Exception) {
        }
    }

    private fun speakCurrent() {
        if (!speaking || paused) return
        while (cursor < chunks.size && sanitizeSpeechText(chunks.getOrNull(cursor)).isBlank()) {
            cursor += 1
            emit("progress")
        }
        if (cursor >= chunks.size) {
            onDrained()
            return
        }
        if (!ttsReady) {
            ensureTts()
            emit("loading")
            return
        }
        if (!languageSupported) {
            fail("language-unsupported")
            return
        }
        val engine = tts
        if (engine == null) {
            fail("tts-init-failed")
            return
        }
        val rawText = chunks.getOrNull(cursor).orEmpty()
        val text = sanitizeSpeechText(rawText)
        utteranceSeq += 1
        val utteranceId = "jt-$runId-$utteranceSeq-$cursor"
        activeUtteranceId = utteranceId
        val result = try {
            engine.speak(text, TextToSpeech.QUEUE_FLUSH, Bundle(), utteranceId)
        } catch (e: Exception) {
            Log.w(TAG, "调用系统语音朗读失败", e)
            TextToSpeech.ERROR
        }
        if (result != TextToSpeech.SUCCESS) {
            activeUtteranceId = ""
            fail("error")
            return
        }
        emit("chunk", cursor, rawText)
        updateNotification()
    }

    /**
     * 朗读前的轻量文本清理：去掉零宽字符、脚注编号与 URL（避免把网址逐字符念出来），
     * 保持正文与高亮映射不变，只影响送给系统语音引擎的文本。
     */
    private fun sanitizeSpeechText(text: String?): String {
        if (text.isNullOrBlank()) return ""
        var value = text.replace(Regex("[\\u200B-\\u200F\\uFEFF\\u00AD]"), "")
        value = value.replace(Regex("(?i)https?://\\S+"), "链接")
        value = value.replace(Regex("[\\[［【]\\s*(?:\\d{1,3}|注|图|表|插图|链接)\\s*[\\]］】]"), "")
        value = value.replace(Regex("\\s+"), " ").trim()
        return value.ifBlank { text.trim() }
    }

    private fun onDrained() {
        activeUtteranceId = ""
        speaking = false
        waiting = true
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
        chunks.clear()
        cursor = 0
        label = ""
        bookTitle = ""
        runId += 1
        invalidateUtterance()
        abandonAudioFocus()
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        emit(event)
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
            } catch (e: Exception) {
                Log.w(TAG, "启动听书前台服务失败", e)
                fail("error")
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
            speaking && !ttsReady -> "正在准备系统语音…"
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
            speaking && !ttsReady -> PlaybackState.STATE_BUFFERING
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
