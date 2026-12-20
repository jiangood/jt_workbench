package com.jt.workbench

import android.content.Context
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import com.jt.workbench.data.JtApi
import com.jt.workbench.data.LrcLine
import com.jt.workbench.data.LrcParser
import com.jt.workbench.data.MusicCache
import com.jt.workbench.data.MusicItem
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * 全局音乐播放控制：ExoPlayer 与播放状态跟随进程而非单个 Compose 页面，
 * 切换底部 Tab、打开阅读器等页面时播放不中断；前台服务负责通知栏和后台保活。
 */
object MusicPlayback {
    private lateinit var appContext: Context
    private lateinit var api: JtApi
    lateinit var cache: MusicCache
        private set

    private var player: ExoPlayer? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var tickerJob: Job? = null
    private var lyricJob: Job? = null

    var currentTrack by mutableStateOf<MusicItem?>(null)
        private set
    var queue by mutableStateOf<List<MusicItem>>(emptyList())
        private set
    var isPlaying by mutableStateOf(false)
        private set
    var positionMs by mutableStateOf(0L)
        private set
    var durationMs by mutableStateOf(0L)
        private set
    var lyricLines by mutableStateOf<List<LrcLine>>(emptyList())
        private set
    var playerError by mutableStateOf<String?>(null)
        private set
    var notice by mutableStateOf<String?>(null)
        private set

    fun initialize(context: Context, api: JtApi) {
        if (!::appContext.isInitialized) {
            appContext = context.applicationContext
            cache = MusicCache(File(appContext.filesDir, "music"))
        }
        this.api = api
    }

    fun updateQueue(tracks: List<MusicItem>) {
        queue = tracks
    }

    fun clearNotice() {
        notice = null
        playerError = null
    }

    fun play(music: MusicItem, tracks: List<MusicItem>? = null): Boolean {
        if (tracks != null) queue = tracks
        val file = cache.audioFile(music.id)
        if (file == null) {
            notice = "请先同步下载《${music.title}》到本地后再播放"
            return false
        }
        notice = null
        playerError = null
        currentTrack = music
        positionMs = 0L
        durationMs = (music.duration ?: 0).toLong() * 1000L
        loadLyricFor(music)
        val p = ensurePlayer()
        p.setMediaItem(MediaItem.fromUri(Uri.fromFile(file)))
        p.prepare()
        p.playWhenReady = true
        startTicker()
        MusicPlaybackService.start(appContext)
        return true
    }

    fun togglePlayPause() {
        val p = player ?: return
        if (currentTrack == null) return
        if (p.isPlaying) {
            p.pause()
        } else {
            if (p.playbackState == Player.STATE_ENDED) {
                p.seekTo(0L)
                positionMs = 0L
            }
            p.play()
        }
    }

    fun seekTo(ms: Long) {
        val p = player ?: return
        val target = ms.coerceAtLeast(0L)
        p.seekTo(target)
        positionMs = target
    }

    fun playSibling(offset: Int): Boolean {
        val id = currentTrack?.id ?: return false
        val tracks = queue
        val index = tracks.indexOfFirst { it.id == id }
        if (index < 0 || tracks.isEmpty()) return false
        var step = 1
        while (step <= tracks.size) {
            val candidate = tracks[(index + offset * step).mod(tracks.size)]
            step++
            if (cache.audioFile(candidate.id) != null) {
                return play(candidate)
            }
        }
        notice = "没有其他已同步下载的歌曲可播放"
        return false
    }

    fun refreshLyric(music: MusicItem) {
        if (currentTrack?.id != music.id) return
        loadLyricFor(music)
    }

    /** 删除本地缓存时调用：如果正在播放该曲目则停止并清空播放状态。 */
    fun stopIfCurrent(musicId: String) {
        if (currentTrack?.id == musicId) {
            stopAndClear()
        }
    }

    fun stopAndClear() {
        tickerJob?.cancel()
        tickerJob = null
        lyricJob?.cancel()
        lyricJob = null
        player?.let {
            it.stop()
            it.clearMediaItems()
        }
        currentTrack = null
        isPlaying = false
        positionMs = 0L
        durationMs = 0L
        lyricLines = emptyList()
        notice = null
        playerError = null
        if (::appContext.isInitialized) {
            MusicPlaybackService.stop(appContext)
        }
    }

    /** 退出登录时调用：停止播放并释放播放器。 */
    fun release() {
        stopAndClear()
        player?.release()
        player = null
        queue = emptyList()
    }

    fun currentLyricIndex(): Int {
        val lines = lyricLines
        if (lines.isEmpty()) return -1
        return LrcParser.currentIndex(lines, positionMs)
    }

    private fun ensurePlayer(): ExoPlayer {
        player?.let { return it }
        val p = ExoPlayer.Builder(appContext).build()
        p.setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build(),
            true,
        )
        p.setHandleAudioBecomingNoisy(true)
        p.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(playing: Boolean) {
                isPlaying = playing
                MusicPlaybackService.sync(appContext)
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_ENDED) {
                    isPlaying = false
                    positionMs = durationMs
                    MusicPlaybackService.sync(appContext)
                }
            }

            override fun onPlayerError(playbackException: PlaybackException) {
                playerError = playbackException.message ?: "播放失败"
                isPlaying = false
                MusicPlaybackService.sync(appContext)
            }
        })
        player = p
        return p
    }

    private fun startTicker() {
        if (tickerJob?.isActive == true) return
        tickerJob = scope.launch {
            while (isActive && currentTrack != null) {
                val p = player ?: break
                val d = p.duration
                if (d != C.TIME_UNSET && d > 0L) durationMs = d
                positionMs = p.currentPosition.coerceAtLeast(0L)
                delay(500)
            }
        }
    }

    private fun loadLyricFor(music: MusicItem) {
        lyricJob?.cancel()
        lyricLines = emptyList()
        if (!music.hasLrc) return
        lyricJob = scope.launch {
            try {
                val parsed = withContext(Dispatchers.IO) {
                    val version = music.lrcVersion
                    val cachedFile = cache.lyricFile(music.id)
                    val cachedVersion = cache.lyricVersion(music.id)
                    if (cachedFile != null && (version.isNullOrBlank() || cachedVersion == version)) {
                        LrcParser.parse(cachedFile.readText())
                    } else {
                        val text = api.downloadMusicLrc(music.id)
                        if (text != null) {
                            cache.commitLyric(music.id, text, version)
                            LrcParser.parse(text)
                        } else {
                            emptyList()
                        }
                    }
                }
                if (currentTrack?.id == music.id) lyricLines = parsed
            } catch (_: UnauthorizedException) {
                if (currentTrack?.id == music.id) lyricLines = emptyList()
            } catch (_: Throwable) {
                if (currentTrack?.id == music.id) lyricLines = emptyList()
            }
        }
    }
}
