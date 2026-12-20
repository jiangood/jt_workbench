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
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper

/**
 * 音乐播放前台服务：通知栏与锁屏/耳机控制，保证切到其他应用或锁屏后继续播放。
 * 实际解码与播放由进程内单例 [MusicPlayback] 持有，服务只负责保活与媒体控件。
 */
class MusicPlaybackService : Service() {

    companion object {
        private const val ACTION_START = "com.jt.workbench.music.START"
        private const val ACTION_TOGGLE = "com.jt.workbench.music.TOGGLE"
        private const val ACTION_PREV = "com.jt.workbench.music.PREV"
        private const val ACTION_NEXT = "com.jt.workbench.music.NEXT"
        private const val CHANNEL_ID = "jt_music"
        private const val NOTIFICATION_ID = 4201

        private var instance: MusicPlaybackService? = null

        fun start(context: Context) {
            val intent = Intent(context, MusicPlaybackService::class.java).setAction(ACTION_START)
            runCatching { context.startForegroundService(intent) }
        }

        fun sync(context: Context) {
            val service = instance
            if (service != null && service.foreground) {
                service.refreshNotification()
            } else if (MusicPlayback.currentTrack != null && MusicPlayback.isPlaying) {
                start(context)
            }
        }

        fun stop(context: Context) {
            val service = instance
            if (service != null) {
                service.shutdown()
            } else {
                runCatching { context.stopService(Intent(context, MusicPlaybackService::class.java)) }
            }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var foreground = false
    private var mediaSession: MediaSession? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        createChannel()
        setupMediaSession()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_TOGGLE -> MusicPlayback.togglePlayPause()
            ACTION_PREV -> MusicPlayback.playSibling(-1)
            ACTION_NEXT -> MusicPlayback.playSibling(1)
            ACTION_START -> ensureForeground()
            else -> if (!foreground) stopSelf()
        }
        if (foreground) refreshNotification()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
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
        updatePlaybackState()
    }

    private fun refreshNotification() {
        if (!foreground) return
        val track = MusicPlayback.currentTrack
        if (track == null) {
            shutdown()
            return
        }
        getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, buildNotification())
        updatePlaybackState()
    }

    private fun shutdown() {
        if (foreground) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foreground = false
        }
        getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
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
        val track = MusicPlayback.currentTrack
        val playing = MusicPlayback.isPlaying
        val title = track?.title?.ifBlank { "无标题音乐" } ?: "音乐"
        val subtitle = listOfNotNull(track?.artist, track?.album)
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

        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(title)
            .setContentText(subtitle)
            .setContentIntent(open)
            .setOngoing(playing)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(prev)
            .addAction(toggle)
            .addAction(next)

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
                    main.post { if (!MusicPlayback.isPlaying) MusicPlayback.togglePlayPause() }
                }

                override fun onPause() {
                    main.post { if (MusicPlayback.isPlaying) MusicPlayback.togglePlayPause() }
                }

                override fun onSkipToNext() {
                    main.post { MusicPlayback.playSibling(1) }
                }

                override fun onSkipToPrevious() {
                    main.post { MusicPlayback.playSibling(-1) }
                }

                override fun onSeekTo(pos: Long) {
                    main.post { MusicPlayback.seekTo(pos) }
                }
            })
        }
    }

    private fun updatePlaybackState() {
        val session = mediaSession ?: return
        val track = MusicPlayback.currentTrack ?: run {
            session.isActive = false
            return
        }
        session.setMetadata(
            MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, track.title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, track.artist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, track.album)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, MusicPlayback.durationMs)
                .build(),
        )
        val state = when {
            MusicPlayback.isPlaying -> PlaybackState.STATE_PLAYING
            MusicPlayback.currentTrack != null -> PlaybackState.STATE_PAUSED
            else -> PlaybackState.STATE_STOPPED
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
                    MusicPlayback.positionMs,
                    if (MusicPlayback.isPlaying) MusicPlayback.playbackSpeed else 0f,
                )
                .build(),
        )
        session.isActive = true
    }
}
