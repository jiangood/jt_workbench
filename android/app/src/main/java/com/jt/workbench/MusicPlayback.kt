package com.jt.workbench

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import com.jt.workbench.data.BaiduMusicRepository
import com.jt.workbench.data.LrcLine
import com.jt.workbench.data.LrcParser
import com.jt.workbench.data.MusicCache
import com.jt.workbench.data.MusicItem
import com.jt.workbench.data.MusicPlaybackRules
import com.jt.workbench.data.RepeatMode
import com.jt.workbench.data.UnauthorizedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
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
    private const val PREFS_NAME = "music_player_prefs"
    private const val KEY_REPEAT = "repeat_mode"
    private const val KEY_SHUFFLE = "shuffle"
    private const val KEY_SPEED = "playback_speed"

    private lateinit var appContext: Context
    private lateinit var repository: BaiduMusicRepository
    private var prefs: SharedPreferences? = null
    lateinit var cache: MusicCache
        private set

    private var player: ExoPlayer? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var tickerJob: Job? = null
    private var lyricJob: Job? = null
    private var sleepJob: Job? = null
    private var cacheWorkerJob: Job? = null
    private val cachePending = LinkedHashMap<String, MusicItem>()
    private var shuffleIds: List<String> = emptyList()
    private var sleepAfterCurrent = false

    var currentTrack by mutableStateOf<MusicItem?>(null)
        private set
    var queue by mutableStateOf<List<MusicItem>>(emptyList())
        private set
    var isPlaying by mutableStateOf(false)
        private set
    var isBuffering by mutableStateOf(false)
        private set
    var isStreaming by mutableStateOf(false)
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

    var repeatMode by mutableStateOf(RepeatMode.OFF)
        private set
    var shuffleEnabled by mutableStateOf(false)
        private set
    var playbackSpeed by mutableStateOf(1f)
        private set
    var sleepTimerRemainingMs by mutableStateOf<Long?>(null)
        private set
    var sleepTimerAfterCurrent by mutableStateOf(false)
        private set
    var cacheRevision by mutableStateOf(0)
        private set

    val sleepTimerActive: Boolean
        get() = sleepTimerRemainingMs != null || sleepTimerAfterCurrent

    fun initialize(context: Context, repository: BaiduMusicRepository) {
        if (!::appContext.isInitialized) {
            appContext = context.applicationContext
            cache = MusicCache(File(appContext.filesDir, "music"))
            loadPreferences()
        }
        this.repository = repository
    }

    private fun loadPreferences() {
        val store = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs = store
        repeatMode = runCatching {
            RepeatMode.valueOf(store.getString(KEY_REPEAT, RepeatMode.OFF.name).orEmpty())
        }.getOrDefault(RepeatMode.OFF)
        shuffleEnabled = store.getBoolean(KEY_SHUFFLE, false)
        playbackSpeed = store.getFloat(KEY_SPEED, 1f).coerceIn(0.5f, 2.5f)
    }

    private fun persist(block: SharedPreferences.Editor.() -> Unit) {
        val editor = prefs?.edit() ?: return
        editor.block()
        editor.apply()
    }

    fun updateQueue(tracks: List<MusicItem>) {
        queue = tracks
        if (shuffleEnabled) syncShuffleOrder()
    }

    fun clearNotice() {
        notice = null
        playerError = null
    }

    /** 本地已下载优先离线播放，未下载的歌曲可直接在线流媒体播放。 */
    private fun isPlayable(music: MusicItem): Boolean = music.id.isNotBlank()

    private fun resetShuffleOrder(currentId: String) {
        val playableIds = queue.filter(::isPlayable).map { it.id }
        if (currentId !in playableIds) {
            shuffleIds = playableIds.shuffled()
            return
        }
        shuffleIds = listOf(currentId) + playableIds.filter { it != currentId }.shuffled()
    }

    /** 曲库或下载状态变化时同步随机序列：保留当前顺序，并把新可播放曲目追加到随机末尾。 */
    private fun syncShuffleOrder() {
        val playableIds = queue.filter(::isPlayable).map { it.id }
        if (playableIds.isEmpty()) {
            shuffleIds = emptyList()
            return
        }
        val existing = shuffleIds.filter { it in playableIds }.distinct()
        val missing = playableIds.filter { it !in existing }.shuffled()
        val currentId = currentTrack?.id
        shuffleIds = when {
            currentId == null || currentId !in playableIds -> existing + missing
            currentId in existing -> existing + missing
            else -> listOf(currentId) + existing + missing
        }
    }

    fun play(music: MusicItem, tracks: List<MusicItem>? = null): Boolean {
        return playInternal(music, tracks, restartShuffle = true)
    }

    private fun playInternal(
        music: MusicItem,
        tracks: List<MusicItem>? = null,
        restartShuffle: Boolean = false,
    ): Boolean {
        if (tracks != null) queue = tracks
        if (!isPlayable(music)) {
            notice = "歌曲信息不完整，无法播放"
            return false
        }
        notice = null
        playerError = null
        val file = cache.audioFile(music.id)
        currentTrack = music
        isStreaming = file == null
        isBuffering = true
        positionMs = 0L
        durationMs = (music.duration ?: 0).toLong() * 1000L
        loadLyricFor(music)
        if (shuffleEnabled) {
            if (restartShuffle) resetShuffleOrder(music.id) else syncShuffleOrder()
        }
        val p = ensurePlayer()
        if (file != null) {
            p.setMediaItem(MediaItem.fromUri(Uri.fromFile(file)))
        } else {
            val streamUri = Uri.Builder()
                .scheme("https")
                .authority("pan.baidu.com")
                .appendPath("music")
                .appendPath(music.filename ?: music.id)
                .build()
            val source = ProgressiveMediaSource.Factory(repository.streamDataSourceFactory(music))
                .createMediaSource(MediaItem.fromUri(streamUri))
            p.setMediaSource(source)
        }
        p.prepare()
        p.playWhenReady = true
        startTicker()
        MusicPlaybackService.start(appContext)
        autoCacheLibrary(listOf(music), priority = music)
        return true
    }

    /** 自动缓存曲库：当前播放曲目优先，其余曲目在后台按队列顺序下载，失败保留断点文件稍后续传。 */
    fun autoCacheLibrary(tracks: List<MusicItem>, priority: MusicItem? = null) {
        if (priority != null && priority.id.isNotBlank()) {
            val reordered = LinkedHashMap<String, MusicItem>()
            reordered[priority.id] = priority
            cachePending.forEach { (id, item) -> if (id != priority.id) reordered[id] = item }
            cachePending.clear()
            cachePending.putAll(reordered)
        }
        tracks.forEach { track ->
            if (track.id.isNotBlank() && track.id !in cachePending) cachePending[track.id] = track
        }
        if (cachePending.isEmpty()) return
        if (cacheWorkerJob?.isActive == true) return
        cacheWorkerJob = scope.launch { runAutoCache() }
    }

    fun cancelPendingCache(musicId: String) {
        cachePending.remove(musicId)
    }

    private suspend fun runAutoCache() {
        while (currentCoroutineContext().isActive) {
            val entry = cachePending.entries.firstOrNull() ?: break
            cachePending.remove(entry.key)
            cacheTrackForOffline(entry.value)
        }
    }

    private suspend fun cacheTrackForOffline(music: MusicItem) {
        if (!::repository.isInitialized) return
        val existing = withContext(Dispatchers.IO) { cache.info(music.id) }
        if (existing != null && !MusicCache.isStale(existing.version, music.version)) return
        val temp = withContext(Dispatchers.IO) { cache.partialFile(music.id, music.version) }
        try {
            val result = repository.downloadToFile(music, temp)
            val ext = MusicCache.extensionOf(music.format, music.filename) ?: "audio"
            withContext(Dispatchers.IO) { cache.commit(music.id, temp, result.version, ext) }
            if (music.hasLrc) {
                try {
                    val text = repository.downloadLyrics(music)
                    if (text != null) {
                        withContext(Dispatchers.IO) { cache.commitLyric(music.id, text, music.lrcVersion) }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Throwable) {
                    // 歌词缓存失败不影响音频缓存
                }
            }
            cacheRevision++
        } catch (e: CancellationException) {
            throw e
        } catch (e: UnauthorizedException) {
            cachePending.clear()
        } catch (_: Throwable) {
            // 保留 .part 断点文件，下次自动缓存继续续传
        }
    }

    fun togglePlayPause() {
        val p = player ?: return
        if (currentTrack == null) return
        clearNotice()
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
        val upper = if (durationMs > 0L) durationMs else Long.MAX_VALUE
        val target = ms.coerceIn(0L, upper)
        p.seekTo(target)
        positionMs = target
    }

    /** 手动切歌（上一首/下一首），到列表边界时循环。 */
    fun playSibling(offset: Int): Boolean {
        if (offset == 0) return false
        val direction = if (offset > 0) 1 else -1
        val played = navigate(direction, auto = false)
        if (!played) notice = "没有其他可播放的歌曲"
        return played
    }

    private fun navigate(direction: Int, auto: Boolean): Boolean {
        val current = currentTrack ?: return false
        if (direction > 0 && auto && repeatMode == RepeatMode.ONE) {
            seekTo(0L)
            player?.play()
            return true
        }
        val candidate = if (shuffleEnabled) {
            navigateShuffle(current.id, direction, auto)
        } else {
            navigateSequential(current.id, direction, auto)
        } ?: return false
        return playInternal(candidate)
    }

    private fun navigateSequential(currentId: String, direction: Int, auto: Boolean): MusicItem? {
        val tracks = queue
        if (tracks.isEmpty()) return null
        val index = tracks.indexOfFirst { it.id == currentId }
        if (index < 0) return null
        val n = tracks.size
        var cursor = index
        repeat(n) {
            cursor = if (direction > 0) {
                val next = MusicPlaybackRules.nextIndex(cursor, n, repeatMode, auto) ?: return null
                next
            } else {
                MusicPlaybackRules.previousIndex(cursor, n) ?: return null
            }
            val candidate = tracks[cursor]
            if (isPlayable(candidate)) return candidate
        }
        return null
    }

    private fun navigateShuffle(currentId: String, direction: Int, auto: Boolean): MusicItem? {
        syncShuffleOrder()
        val ids = shuffleIds
        if (ids.isEmpty()) return null
        val index = ids.indexOf(currentId)
        if (index < 0) {
            val first = queue.firstOrNull { it.id == ids.first() && isPlayable(it) }
            return first
        }
        val n = ids.size
        var cursor = index
        repeat(n) {
            cursor = if (direction > 0) {
                val next = cursor + 1
                if (next >= n) {
                    if (auto && repeatMode != RepeatMode.ALL) return null
                    0
                } else {
                    next
                }
            } else {
                (cursor - 1 + n) % n
            }
            val candidate = queue.firstOrNull { it.id == ids[cursor] }
            if (candidate != null && isPlayable(candidate)) return candidate
        }
        return null
    }

    fun toggleShuffle() {
        shuffleEnabled = !shuffleEnabled
        if (shuffleEnabled) {
            currentTrack?.id?.let(::resetShuffleOrder)
        } else {
            shuffleIds = emptyList()
        }
        persist { putBoolean(KEY_SHUFFLE, shuffleEnabled) }
    }

    fun cycleRepeatMode() {
        repeatMode = repeatMode.next()
        persist { putString(KEY_REPEAT, repeatMode.name) }
    }

    fun updatePlaybackSpeed(speed: Float) {
        val next = speed.coerceIn(0.5f, 2.5f)
        playbackSpeed = next
        player?.setPlaybackSpeed(next)
        persist { putFloat(KEY_SPEED, next) }
        if (::appContext.isInitialized) MusicPlaybackService.sync(appContext)
    }

    fun setSleepTimer(minutes: Int) {
        clearSleepTimer()
        if (minutes <= 0) return
        val totalMs = minutes * 60_000L
        val deadline = SystemClock.elapsedRealtime() + totalMs
        sleepTimerRemainingMs = totalMs
        sleepJob = scope.launch {
            while (isActive) {
                val left = deadline - SystemClock.elapsedRealtime()
                if (left <= 0L) {
                    sleepTimerRemainingMs = null
                    pauseBySleepTimer()
                    break
                }
                sleepTimerRemainingMs = left
                delay(1000L)
            }
        }
    }

    fun stopAfterCurrentTrack() {
        clearSleepTimer()
        sleepTimerAfterCurrent = true
    }

    fun clearSleepTimer() {
        sleepJob?.cancel()
        sleepJob = null
        sleepTimerRemainingMs = null
        sleepTimerAfterCurrent = false
    }

    private fun pauseBySleepTimer() {
        player?.pause()
        isPlaying = false
        notice = "睡眠定时结束，已暂停播放"
        if (::appContext.isInitialized) MusicPlaybackService.sync(appContext)
    }

    fun refreshLyric(music: MusicItem) {
        if (currentTrack?.id != music.id) return
        loadLyricFor(music)
    }

    /** 刷新曲库后同步当前播放曲目信息（标题/歌手/歌词版本变化时重新加载歌词）。 */
    fun refreshTrack(music: MusicItem) {
        queue = queue.map { if (it.id == music.id) music else it }
        val current = currentTrack
        if (current?.id == music.id) {
            currentTrack = music
            if (current.hasLrc != music.hasLrc || current.lrcVersion != music.lrcVersion) {
                loadLyricFor(music)
            }
            if (::appContext.isInitialized) MusicPlaybackService.sync(appContext)
        }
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
        clearSleepTimer()
        player?.let {
            it.stop()
            it.clearMediaItems()
        }
        currentTrack = null
        isPlaying = false
        isBuffering = false
        isStreaming = false
        positionMs = 0L
        durationMs = 0L
        lyricLines = emptyList()
        notice = null
        playerError = null
        shuffleIds = emptyList()
        if (::appContext.isInitialized) {
            MusicPlaybackService.stop(appContext)
        }
    }

    /** 退出登录时调用：停止播放并释放播放器。 */
    fun release() {
        cacheWorkerJob?.cancel()
        cacheWorkerJob = null
        cachePending.clear()
        stopAndClear()
        player?.release()
        player = null
        queue = emptyList()
        if (::repository.isInitialized) repository.clearTicket()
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
        p.setPlaybackSpeed(playbackSpeed)
        p.addListener(object : Player.Listener {
            override fun onIsPlayingChanged(playing: Boolean) {
                isPlaying = playing
                MusicPlaybackService.sync(appContext)
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                isBuffering = playbackState == Player.STATE_BUFFERING
                if (playbackState != Player.STATE_ENDED) return
                if (sleepTimerAfterCurrent) {
                    sleepTimerAfterCurrent = false
                    isPlaying = false
                    positionMs = durationMs
                    notice = "本曲播放结束，睡眠定时已停止"
                    MusicPlaybackService.sync(appContext)
                    return
                }
                if (currentTrack == null) return
                val advanced = if (repeatMode == RepeatMode.ONE) {
                    seekTo(0L)
                    player?.play()
                    true
                } else {
                    navigate(direction = 1, auto = true)
                }
                if (!advanced) {
                    isPlaying = false
                    positionMs = durationMs
                    MusicPlaybackService.sync(appContext)
                }
            }

            override fun onPlayerError(playbackException: PlaybackException) {
                playerError = playbackException.message ?: "播放失败"
                isPlaying = false
                isBuffering = false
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
                        val text = repository.downloadLyrics(music)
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
