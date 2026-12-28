package com.jt.workbench

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class AudioPlayArgs {
  var path: String = ""
  var nextPath: String = ""
  var speed: Double = 1.0
  var volume: Double = 100.0
  var id: String = ""
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var durationMs: Long = 0
}

@InvokeArg
class AudioNextArgs {
  var path: String = ""
  var id: String = ""
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var durationMs: Long = 0
  var autoPlay: Boolean = false
}

@InvokeArg
class AudioLoopArgs {
  var loopFile: Boolean = false
}

@InvokeArg
class AudioSeekArgs {
  var positionMs: Double = 0.0
}

@InvokeArg
class AudioSpeedArgs {
  var speed: Double = 1.0
}

@InvokeArg
class AudioVolumeArgs {
  var volume: Double = 100.0
}

/**
 * 桥接 Rust 侧 `audio_engine_*` 命令与 Android Media3 ExoPlayer 原生播放引擎。
 * 播放状态由前端定时轮询，通知栏/锁屏与后台保活仍由 [MusicPlaybackService] 负责。
 */
@TauriPlugin
class AudioEnginePlugin(private val activity: Activity) : Plugin(activity) {
  private val main = Handler(Looper.getMainLooper())
  private val context: Context get() = activity.applicationContext

  private fun onMain(invoke: Invoke, fallbackError: String, block: () -> Any?) {
    main.post {
      try {
        val result = block()
        if (result is JSObject) invoke.resolve(result) else invoke.resolve()
      } catch (ex: Exception) {
        val message = ex.message ?: fallbackError
        Logger.error(message)
        invoke.reject(message)
      }
    }
  }

  @Command
  fun status(invoke: Invoke) {
    onMain(invoke, "初始化 Android 音频引擎失败") {
      ExoPlayerEngine.ensure(context)
      JSObject().apply { put("available", true) }
    }
  }

  @Command
  fun play(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AudioPlayArgs::class.java)
      onMain(invoke, "启动播放失败") {
        ExoPlayerEngine.play(
          context,
          args.path,
          args.nextPath,
          args.speed,
          args.volume,
          args.id,
          args.title,
          args.artist,
          args.album,
        )
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "解析播放参数失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun setNext(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AudioNextArgs::class.java)
      onMain(invoke, "预加载下一首失败") {
        ExoPlayerEngine.setNext(
          args.path,
          args.id,
          args.title,
          args.artist,
          args.album,
          args.autoPlay,
        )
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "解析下一首参数失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun setLoop(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AudioLoopArgs::class.java)
      onMain(invoke, "设置循环播放失败") {
        ExoPlayerEngine.setLoop(args.loopFile)
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "解析循环参数失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun pause(invoke: Invoke) {
    onMain(invoke, "暂停播放失败") { ExoPlayerEngine.pause() }
  }

  @Command
  fun resume(invoke: Invoke) {
    onMain(invoke, "恢复播放失败") { ExoPlayerEngine.resume() }
  }

  @Command
  fun stop(invoke: Invoke) {
    onMain(invoke, "停止播放失败") { ExoPlayerEngine.stop() }
  }

  @Command
  fun seek(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AudioSeekArgs::class.java)
      onMain(invoke, "跳转播放位置失败") {
        ExoPlayerEngine.seek(args.positionMs)
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "解析跳转参数失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun setSpeed(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AudioSpeedArgs::class.java)
      onMain(invoke, "设置播放速度失败") {
        ExoPlayerEngine.setSpeed(args.speed)
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "解析倍速参数失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun setVolume(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AudioVolumeArgs::class.java)
      onMain(invoke, "设置音量失败") {
        ExoPlayerEngine.setVolume(args.volume)
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "解析音量参数失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun state(invoke: Invoke) {
    onMain(invoke, "读取播放状态失败") { ExoPlayerEngine.state() }
  }

  @Command
  fun shutdown(invoke: Invoke) {
    onMain(invoke, "关闭音频引擎失败") { ExoPlayerEngine.shutdown() }
  }
}
