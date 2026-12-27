package com.jt.workbench

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager

/**
 * 音乐播放前台服务：通知栏 / 锁屏 / 耳机控制与后台保活。
 * 音频解码由 WebView HTMLAudio 持有（音频焦点由 WebView 自身处理），服务只负责保活与媒体控件。
 */
class MusicPlaybackService : Service() {
  companion object {
    private const val ACTION_UPDATE = "com.jt.workbench.music.UPDATE"
    private const val ACTION_TOGGLE = "com.jt.workbench.music.TOGGLE"
    private const val ACTION_PREV = "com.jt.workbench.music.PREV"
    private const val ACTION_NEXT = "com.jt.workbench.music.NEXT"
    private const val ACTION_STOP = "com.jt.workbench.music.STOP"
    private const val CHANNEL_ID = "jt_music"
    private const val NOTIFICATION_ID = 4201

    @Volatile
    private var title = ""
    @Volatile
    private var artist = ""
    @Volatile
    private var album = ""
    @Volatile
    private var playing = false
    @Volatile
    private var durationMs = 0L
    @Volatile
    private var positionMs = 0L
    @Volatile
    private var speed = 1f

    @Volatile
    private var instance: MusicPlaybackService? = null
    private val mainHandler = Handler(Looper.getMainLooper())

    fun update(context: Context, args: MusicPlaybackArgs) {
      title = args.title.ifBlank { "未命名音乐" }
      artist = args.artist
      album = args.album
      playing = args.playing
      durationMs = args.durationMs
      positionMs = args.positionMs
      speed = args.speed
      val existing = instance
      if (existing != null && existing.foreground) {
        mainHandler.post { existing.refreshNotification() }
        return
      }
      val intent = Intent(context, MusicPlaybackService::class.java).setAction(ACTION_UPDATE)
      runCatching { context.startForegroundService(intent) }
    }

    fun stop(context: Context) {
      val service = instance
      if (service != null) {
        mainHandler.post { service.shutdown() }
      } else {
        runCatching { context.stopService(Intent(context, MusicPlaybackService::class.java)) }
      }
    }
  }

  private var foreground = false
  private var mediaSession: MediaSession? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var audioManager: AudioManager? = null
  private var audioFocusHeld = false
  private var resumeOnFocusGain = false
  private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { change ->
    when (change) {
      AudioManager.AUDIOFOCUS_LOSS -> {
        resumeOnFocusGain = false
        if (playing) MusicServicePlugin.emitControl("pause")
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
        if (playing) {
          resumeOnFocusGain = true
          MusicServicePlugin.emitControl("pause")
        }
      }
      AudioManager.AUDIOFOCUS_GAIN -> {
        if (resumeOnFocusGain) {
          resumeOnFocusGain = false
          MusicServicePlugin.emitControl("play")
        }
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    instance = this
    audioManager = getSystemService(AudioManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      createChannel()
    }
    setupMediaSession()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_UPDATE -> ensureForeground()
      ACTION_TOGGLE -> MusicServicePlugin.emitControl("toggle")
      ACTION_PREV -> MusicServicePlugin.emitControl("prev")
      ACTION_NEXT -> MusicServicePlugin.emitControl("next")
      ACTION_STOP -> {
        MusicServicePlugin.emitControl("stop")
        shutdown()
      }
      else -> if (!foreground) stopSelf()
    }
    if (foreground && intent?.action !in setOf(ACTION_UPDATE, ACTION_STOP)) refreshNotification()
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    releaseWakeLock()
    releaseAudioFocus()
    mediaSession?.isActive = false
    mediaSession?.release()
    mediaSession = null
    if (instance === this) instance = null
    super.onDestroy()
  }

  private fun ensureForeground() {
    val notification = buildNotification()
    if (!foreground) {
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          startForeground(
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
          )
        } else {
          startForeground(NOTIFICATION_ID, notification)
        }
      } catch (_: Exception) {
        stopSelf()
        return
      }
      foreground = true
    } else {
      getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, notification)
    }
    updateWakeLock()
    updatePlaybackState()
  }

  private fun refreshNotification() {
    if (!foreground) return
    getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, buildNotification())
    updateWakeLock()
    updatePlaybackState()
  }

  private fun shutdown() {
    if (foreground) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      foreground = false
    }
    getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
    releaseWakeLock()
    releaseAudioFocus()
    mediaSession?.isActive = false
    stopSelf()
  }

  private fun createChannel() {
    val manager = getSystemService(NotificationManager::class.java) ?: return
    val channel = NotificationChannel(
      CHANNEL_ID,
      "音乐播放",
      NotificationManager.IMPORTANCE_LOW,
    ).apply {
      description = "音乐播放时的通知栏与锁屏控制"
      setShowBadge(false)
    }
    manager.createNotificationChannel(channel)
  }

  private fun buildNotification(): Notification {
    val subtitle = listOfNotNull(artist, album)
      .filter { it.isNotBlank() }
      .joinToString(" · ")
      .ifBlank { "未知歌手" }
    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    } ?: Intent()
    val open = PendingIntent.getActivity(
      this,
      0,
      launchIntent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val prev = Notification.Action.Builder(
      Icon.createWithResource(this, android.R.drawable.ic_media_previous),
      "上一首",
      serviceIntent(ACTION_PREV),
    ).build()
    val toggle = Notification.Action.Builder(
      Icon.createWithResource(
        this,
        if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
      ),
      if (playing) "暂停" else "播放",
      serviceIntent(ACTION_TOGGLE),
    ).build()
    val next = Notification.Action.Builder(
      Icon.createWithResource(this, android.R.drawable.ic_media_next),
      "下一首",
      serviceIntent(ACTION_NEXT),
    ).build()
    val stop = Notification.Action.Builder(
      Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
      "关闭播放",
      serviceIntent(ACTION_STOP),
    ).build()

    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    builder
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle(title.ifBlank { "音乐" })
      .setContentText(subtitle)
      .setContentIntent(open)
      .setDeleteIntent(serviceIntent(ACTION_STOP))
      .setOngoing(playing)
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

  private fun serviceIntent(action: String): PendingIntent =
    PendingIntent.getService(
      this,
      action.hashCode(),
      Intent(this, MusicPlaybackService::class.java).setAction(action),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

  private fun setupMediaSession() {
    mediaSession = MediaSession(this, "JtWorkbenchMusic").apply {
      setCallback(object : MediaSession.Callback() {
        override fun onPlay() {
          MusicServicePlugin.emitControl("play")
        }

        override fun onPause() {
          MusicServicePlugin.emitControl("pause")
        }

        override fun onSkipToNext() {
          MusicServicePlugin.emitControl("next")
        }

        override fun onSkipToPrevious() {
          MusicServicePlugin.emitControl("prev")
        }

        override fun onStop() {
          MusicServicePlugin.emitControl("stop")
        }

        override fun onSeekTo(pos: Long) {
          positionMs = pos
          // 通过事件让前端跳转（seek 需要毫秒位置）
          MusicServicePlugin.emitControl("seek:${pos}")
        }
      })
    }
  }

  private fun updatePlaybackState() {
    val session = mediaSession ?: return
    session.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
        .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs)
        .build(),
    )
    val state = if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
    if (playing) {
      requestAudioFocus()
    } else if (!resumeOnFocusGain) {
      releaseAudioFocus()
    }
    session.setPlaybackState(
      PlaybackState.Builder()
        .setActions(
          PlaybackState.ACTION_PLAY or
            PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_STOP or
            PlaybackState.ACTION_SKIP_TO_NEXT or
            PlaybackState.ACTION_SKIP_TO_PREVIOUS or
            PlaybackState.ACTION_SEEK_TO,
        )
        .setState(
          state,
          positionMs,
          if (playing) speed else 0f,
        )
        .build(),
    )
    session.isActive = true
  }

  @Suppress("DEPRECATION")
  private fun requestAudioFocus() {
    if (audioFocusHeld) return
    val manager = audioManager ?: return
    val result = runCatching {
      manager.requestAudioFocus(audioFocusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
    }.getOrDefault(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
    audioFocusHeld = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
  }

  @Suppress("DEPRECATION")
  private fun releaseAudioFocus() {
    if (!audioFocusHeld) return
    audioFocusHeld = false
    runCatching { audioManager?.abandonAudioFocus(audioFocusListener) }
  }

  private fun updateWakeLock() {
    if (playing) {
      try {
        if (wakeLock == null) {
          val manager = getSystemService(PowerManager::class.java) ?: return
          wakeLock = manager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "jtworkbench:music",
          ).apply { setReferenceCounted(false) }
        }
        wakeLock?.acquire()
      } catch (_: Exception) {
        // 忽略 WakeLock 失败
      }
    } else {
      releaseWakeLock()
    }
  }

  private fun releaseWakeLock() {
    try {
      if (wakeLock?.isHeld == true) wakeLock?.release()
    } catch (_: Exception) {
      // ignore
    }
  }
}
