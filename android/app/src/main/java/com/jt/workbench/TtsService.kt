package com.jt.workbench

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Binder
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import java.util.Locale

/**
 * 原生语音合成（听书）。
 *
 * <p>朗读队列放在原生侧，网页只需在开始/续读下一章时把切好的文本发过来；后台播放时
 * WebView 的 JS 定时器可能被节流，但每句读完由原生直接续读，不依赖网页回调。</p>
 *
 * <p>前台服务 + 常亮锁保证锁屏/切后台后继续朗读，通知栏提供暂停/继续/停止。</p>
 */
class TtsService : Service() {

    companion object {
        const val ACTION_TOGGLE = "com.jt.workbench.tts.TOGGLE"
        const val ACTION_STOP = "com.jt.workbench.tts.STOP"

        private const val CHANNEL_ID = "jt_tts"
        private const val NOTIFICATION_ID = 4101
        private const val TAG = "JtTts"
    }

    interface Listener {
        fun onEvent(event: String, index: Int)
    }

    inner class LocalBinder : Binder() {
        fun service(): TtsService = this@TtsService
    }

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
    private var currentUtterance = ""
    private var runId = 0

    private var mediaSession: MediaSession? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false

    var listener: Listener? = null

    override fun onCreate() {
        super.onCreate()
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
            ACTION_TOGGLE -> main.post { if (paused) resume() else pause() }
            ACTION_STOP -> main.post { stop() }
        }
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        stop()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        runId += 1
        currentUtterance = ""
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

    fun startQueue(list: List<String>, title: String) {
        if (list.isEmpty()) return
        if (unsupported) {
            // 用户可能刚安装了语音引擎：重新扫描一次
            unsupported = false
            triedEngines.clear()
            anyEngine = false
            ready = false
            initEngine(null)
        }
        label = title
        chunks.clear()
        chunks.addAll(list)
        cursor = 0
        paused = false
        speaking = true
        waiting = false
        runId += 1
        currentUtterance = ""
        acquireWakeLock()
        ensureForeground()
        if (!speaking) return
        if (ready) {
            speakCurrent()
        } else {
            pendingPlay = true
        }
        updateNotification()
        emit("start")
    }

    fun appendQueue(list: List<String>, title: String) {
        if (list.isEmpty() || unsupported) return
        if (title.isNotBlank()) label = title
        val idle = !speaking && !paused
        if (cursor >= chunks.size) {
            chunks.clear()
            cursor = 0
        }
        chunks.addAll(list)
        if (idle) {
            paused = false
            waiting = false
            speaking = true
            runId += 1
            currentUtterance = ""
            acquireWakeLock()
            ensureForeground()
            if (!speaking) return
            if (ready) speakCurrent() else pendingPlay = true
            emit("start")
        }
        updateNotification()
    }

    fun pause() {
        if ((!speaking && !waiting) || paused) return
        paused = true
        currentUtterance = ""
        try {
            tts?.stop()
        } catch (_: Exception) {
        }
        updateNotification()
        emit("paused")
    }

    fun resume() {
        if (!paused) return
        paused = false
        if (cursor < chunks.size) {
            speaking = true
            waiting = false
            runId += 1
            currentUtterance = ""
            ensureForeground()
            if (!speaking) return
            if (ready) speakCurrent() else pendingPlay = true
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
        chunks.clear()
        cursor = 0
        currentUtterance = ""
        runId += 1
        try {
            tts?.stop()
        } catch (_: Exception) {
        }
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        if (wasActive) emit("stopped")
    }

    fun setRate(value: Float) {
        rate = value.coerceIn(0.5f, 2.0f)
        try {
            tts?.setSpeechRate(rate)
        } catch (_: Exception) {
        }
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
                main.post { if (utteranceId == currentUtterance) emit("start") }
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
            speakCurrent()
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

    private fun speakCurrent() {
        if (!ready || !speaking || paused) return
        val text = chunks.getOrNull(cursor)
        if (text.isNullOrBlank()) {
            onDrained()
            return
        }
        val engine = tts
        if (engine == null) {
            fail()
            return
        }
        currentUtterance = "jt-$runId-$cursor"
        emit("chunk", cursor)
        val result = try {
            engine.setSpeechRate(rate)
            engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, currentUtterance)
        } catch (_: Exception) {
            TextToSpeech.ERROR
        }
        if (result != TextToSpeech.SUCCESS) fail()
    }

    private fun onUtteranceDone(utteranceId: String?) {
        if (utteranceId == null || utteranceId != currentUtterance) return
        currentUtterance = ""
        if (!speaking || paused) return
        cursor += 1
        emit("progress")
        if (cursor < chunks.size) speakCurrent() else onDrained()
    }

    private fun onUtteranceError(utteranceId: String?) {
        if (utteranceId == null || utteranceId != currentUtterance) return
        currentUtterance = ""
        fail()
    }

    private fun onDrained() {
        speaking = false
        waiting = true
        updateNotification()
        emit("done")
    }

    private fun fail() {
        speaking = false
        waiting = false
        paused = false
        pendingPlay = false
        chunks.clear()
        cursor = 0
        currentUtterance = ""
        runId += 1
        try {
            tts?.stop()
        } catch (_: Exception) {
        }
        releaseWakeLock()
        updatePlaybackState()
        removeForeground()
        emit("error")
    }

    /* ---------------- 前台服务 / 通知 ---------------- */

    private fun createChannel() {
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
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                )
            } catch (_: Exception) {
                speaking = false
                waiting = false
                paused = false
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
    }

    private fun updateNotification() {
        if (!foreground) return
        getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, buildNotification())
        updatePlaybackState()
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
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
        val stop = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
            "停止",
            serviceIntent(ACTION_STOP)
        ).build()

        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(if (paused) "听书已暂停" else "正在听书")
            .setContentText(label.ifBlank { "点击返回阅读" })
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(toggle)
            .addAction(stop)

        val style = Notification.MediaStyle().setShowActionsInCompactView(0, 1)
        mediaSession?.let { style.setMediaSession(it.sessionToken) }
        return builder.setStyle(style).build()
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

                override fun onStop() {
                    main.post { stop() }
                }
            })
        }
    }

    private fun updatePlaybackState() {
        val session = mediaSession ?: return
        val state = when {
            paused -> PlaybackState.STATE_PAUSED
            speaking -> PlaybackState.STATE_PLAYING
            else -> PlaybackState.STATE_STOPPED
        }
        session.setPlaybackState(
            PlaybackState.Builder()
                .setActions(
                    PlaybackState.ACTION_PLAY or
                        PlaybackState.ACTION_PAUSE or
                        PlaybackState.ACTION_PLAY_PAUSE or
                        PlaybackState.ACTION_STOP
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
