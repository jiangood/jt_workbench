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
import kotlin.math.log10
import kotlin.math.roundToInt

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
 * 原生听书服务。
 *
 * <p>只播放百度网盘预生成的云端朗读音频：播放本机缓存的章节音频文件，
 * 并按 manifest 的句子时间轴回传高亮进度。</p>
 *
 * <p>前台服务 + 常亮锁保证锁屏/切后台后继续播放，通知栏提供暂停/继续/上一句/下一句/停止。</p>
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
        private const val LEGACY_TTS_DIR = "tts"
        private const val MIN_VOLUME = 1.0f
        private const val MAX_VOLUME = 2.0f
        /** 段内多句播放时更新当前句高亮/进度的时间间隔 */
        private const val SENTENCE_TICK_MS = 120L
    }

    interface Listener {
        fun onEvent(event: String, index: Int, text: String)
    }

    inner class LocalBinder : Binder() {
        fun service(): TtsService = this@TtsService
    }

    private data class CloudUnit(
        val file: String,
        val sentences: List<CloudSentenceInput>,
        val chunkBase: Int,
    )

    private val binder = LocalBinder()
    private val main = Handler(Looper.getMainLooper())

    private val cloudUnits = ArrayList<CloudUnit>()
    private var cloudTotalChunks = 0
    private var cloudUnitIndex = -1
    private var activeCloudUnit: CloudUnit? = null
    private var cloudSentenceIndex = -1
    private var cloudTicker: Runnable? = null

    private var speaking = false
    private var waiting = false
    private var paused = false
    private var rate = 1.0f
    private var label = ""
    private var bookTitle = ""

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
    private var player: MediaPlayer? = null
    private var enhancer: LoudnessEnhancer? = null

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
        clearSleepTimer()
        releasePlayer()
        cleanupTempFiles()
        abandonAudioFocus()
        releaseWakeLock()
        mediaSession?.isActive = false
        mediaSession?.release()
        mediaSession = null
        super.onDestroy()
    }

    /** 旧版离线模型目录（MOSS/Kokoro/MeloTTS/Piper）不再使用，清理以释放空间 */
    private fun cleanupLegacyModelDirs() {
        try {
            val root = File(filesDir, LEGACY_TTS_DIR)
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
        cleanupTempFiles()
        pausedByFocus = false
        label = title
        this.bookTitle = bookTitle
        cloudUnits.clear()
        cloudTotalChunks = 0
        cloudUnitIndex = -1
        activeCloudUnit = null
        cloudSentenceIndex = -1
        addCloudUnits(units)
        paused = false
        speaking = true
        waiting = false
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
        val idle = !speaking && !paused
        if (idle) {
            releasePlayer()
            cloudUnits.clear()
            cloudTotalChunks = 0
            cloudUnitIndex = -1
            activeCloudUnit = null
            cloudSentenceIndex = -1
            paused = false
            pausedByFocus = false
            waiting = false
            speaking = true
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
        if (!speaking || paused) return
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
                    mp.seekTo(unit.sentences[startIdx].startMs.coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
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
        if (!speaking) return
        val target = cloudSentenceIndex + delta
        when {
            target in unit.sentences.indices -> {
                try {
                    mp.seekTo(unit.sentences[target].startMs.coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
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
        cloudSkip(-1)
    }

    fun skipNext() {
        cloudSkip(1)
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
    }

    fun stop() {
        val wasActive = speaking || waiting || paused
        clearSleepTimer()
        speaking = false
        waiting = false
        paused = false
        pausedByFocus = false
        label = ""
        bookTitle = ""
        cloudUnits.clear()
        cloudTotalChunks = 0
        cloudUnitIndex = -1
        activeCloudUnit = null
        cloudSentenceIndex = -1
        releasePlayer()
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
        if (!speaking || paused) return
        applyPlaybackSpeed()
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

    private fun onDrained() {
        releasePlayer()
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
        cloudUnits.clear()
        cloudTotalChunks = 0
        cloudUnitIndex = -1
        activeCloudUnit = null
        cloudSentenceIndex = -1
        releasePlayer()
        cleanupTempFiles()
        abandonAudioFocus()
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
        stopCloudTicker()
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
    }

    private fun cleanupTempFiles() {
        try {
            val dir = File(cacheDir, LEGACY_TTS_DIR)
            if (dir.isDirectory) {
                dir.listFiles()?.forEach { file ->
                    try {
                        if (file.exists()) file.delete()
                    } catch (_: Exception) {
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "清理临时语音文件失败", e)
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
            description = "听书播放控制"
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
                releasePlayer()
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
        val unit = activeCloudUnit ?: cloudUnits.getOrNull(cloudUnitIndex)
        val sentence = unit?.sentences?.getOrNull(cloudSentenceIndex.coerceAtLeast(0))
        val text = sentence?.text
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
