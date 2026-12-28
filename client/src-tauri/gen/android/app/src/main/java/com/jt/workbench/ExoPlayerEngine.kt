package com.jt.workbench

import android.content.Context
import android.net.Uri
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import app.tauri.plugin.JSObject
import java.io.File

/**
 * Android 原生音乐播放引擎：基于 Media3 ExoPlayer 播放本机缓存的音频文件。
 * 播放队列、歌词、队列切换与界面状态仍由前端/Rust 侧维护，这里只负责单曲播放、
 * 下一首预加载（gapless）、循环、倍速、音量与状态上报。
 */
object ExoPlayerEngine {
  private var player: ExoPlayer? = null
  private var loopFile = false
  private var speed = 1f
  private var volume = 1f
  private var errorMessage: String? = null

  private val listener = object : Player.Listener {
    override fun onPlayerError(error: PlaybackException) {
      errorMessage = error.localizedMessage
        ?: error.message
        ?: "播放失败（错误码 ${error.errorCode}）"
    }

    override fun onPlaybackStateChanged(playbackState: Int) {
      if (playbackState == Player.STATE_READY || playbackState == Player.STATE_BUFFERING) {
        errorMessage = null
      }
    }
  }

  fun ensure(context: Context): ExoPlayer {
    player?.let { return it }
    val p = ExoPlayer.Builder(context.applicationContext).build()
    p.addListener(listener)
    p.setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
        .build(),
      true,
    )
    p.setHandleAudioBecomingNoisy(true)
    p.repeatMode = if (loopFile) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    p.setPlaybackSpeed(speed)
    p.volume = volume
    player = p
    return p
  }

  fun play(
    context: Context,
    path: String,
    nextPath: String,
    speedValue: Double,
    volumeValue: Double,
  ) {
    val target = File(path)
    if (!target.isFile) {
      throw IllegalStateException("本地音乐缓存不存在：${target.name}")
    }
    val p = ensure(context)
    errorMessage = null
    p.stop()
    p.clearMediaItems()
    p.setMediaItem(MediaItem.fromUri(Uri.fromFile(target)))
    if (nextPath.isNotBlank()) {
      val next = File(nextPath)
      if (next.isFile) {
        p.addMediaItem(MediaItem.fromUri(Uri.fromFile(next)))
      }
    }
    speed = speedValue.toFloat().coerceIn(0.25f, 4f)
    volume = (volumeValue / 100.0).toFloat().coerceIn(0f, 1f)
    p.repeatMode = if (loopFile) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
    p.setPlaybackSpeed(speed)
    p.volume = volume
    p.prepare()
    p.playWhenReady = true
  }

  fun setNext(path: String) {
    val p = player ?: return
    val current = p.currentMediaItemIndex
    if (current < 0) return
    val count = p.mediaItemCount
    if (count > current + 1) {
      p.removeMediaItems(current + 1, count)
    }
    if (path.isNotBlank()) {
      val next = File(path)
      if (next.isFile) {
        p.addMediaItem(MediaItem.fromUri(Uri.fromFile(next)))
      }
    }
  }

  fun setLoop(loop: Boolean) {
    loopFile = loop
    player?.repeatMode = if (loop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
  }

  fun pause() {
    player?.pause()
  }

  fun resume() {
    errorMessage = null
    player?.play()
  }

  fun stop() {
    errorMessage = null
    val p = player ?: return
    p.stop()
    p.clearMediaItems()
    p.playWhenReady = false
  }

  fun seek(positionMs: Double) {
    val p = player ?: return
    errorMessage = null
    p.seekTo(positionMs.toLong().coerceAtLeast(0L))
  }

  fun setSpeed(value: Double) {
    speed = value.toFloat().coerceIn(0.25f, 4f)
    player?.setPlaybackSpeed(speed)
  }

  fun setVolume(value: Double) {
    volume = (value / 100.0).toFloat().coerceIn(0f, 1f)
    player?.volume = volume
  }

  fun state(): JSObject {
    val p = player
    val ret = JSObject()
    ret.put("available", true)
    if (p == null) {
      ret.put("positionMs", 0.0)
      ret.put("durationMs", 0.0)
      ret.put("paused", true)
      ret.put("idle", true)
      ret.put("eof", false)
      ret.put("buffering", false)
      ret.put("seeking", false)
      ret.put("path", "")
      ret.put("playlistPos", -1L)
      ret.put("volume", (volume * 100.0))
      ret.put("speed", speed.toDouble())
      ret.put("exclusive", false)
      ret.put("error", "")
      return ret
    }
    val ended = p.playbackState == Player.STATE_ENDED
    val idle = ended || p.mediaItemCount == 0 || p.playbackState == Player.STATE_IDLE
    val path = if (idle) {
      ""
    } else {
      p.currentMediaItem?.localConfiguration?.uri?.path ?: ""
    }
    val duration = p.duration.takeIf { it != C.TIME_UNSET && it > 0L }?.toDouble() ?: 0.0
    val position = if (idle) 0.0 else p.currentPosition.toDouble().coerceAtLeast(0.0)
    val error = errorMessage
    val paused = !p.playWhenReady || p.playbackState == Player.STATE_IDLE || error != null
    ret.put("positionMs", position)
    ret.put("durationMs", duration)
    ret.put("paused", paused)
    ret.put("idle", idle)
    ret.put("eof", ended)
    ret.put("buffering", if (ended || error != null) false else p.playbackState == Player.STATE_BUFFERING)
    ret.put("seeking", false)
    ret.put("path", path)
    ret.put("playlistPos", p.currentMediaItemIndex.toLong())
    ret.put("volume", (p.volume * 100.0))
    ret.put("speed", p.playbackParameters.speed.toDouble())
    ret.put("exclusive", false)
    ret.put("error", error ?: "")
    return ret
  }

  fun shutdown() {
    errorMessage = null
    player?.release()
    player = null
  }
}
