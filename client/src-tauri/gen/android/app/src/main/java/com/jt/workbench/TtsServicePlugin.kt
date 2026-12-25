package com.jt.workbench

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.ActivityCompat
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class TtsStartArgs {
  var chunks: List<String> = emptyList()
  var paragraphEnds: List<Boolean> = emptyList()
  var title: String = ""
  var bookTitle: String = ""
  var rate: Float = 1f
  var volume: Float = 1f
  var voice: String = ""
}

@InvokeArg
class TtsVoiceArgs {
  var voice: String = ""
}

@InvokeArg
class TtsAppendArgs {
  var chunks: List<String> = emptyList()
  var paragraphEnds: List<Boolean> = emptyList()
  var title: String = ""
  var bookTitle: String = ""
}

@InvokeArg
class TtsCloudSentenceArgs {
  var text: String = ""
  var startMs: Long = 0
  var endMs: Long = 0
}

@InvokeArg
class TtsCloudUnitArgs {
  var file: String = ""
  var sentences: List<TtsCloudSentenceArgs> = emptyList()
}

@InvokeArg
class TtsCloudStartArgs {
  var units: List<TtsCloudUnitArgs> = emptyList()
  var title: String = ""
  var bookTitle: String = ""
  var rate: Float = 1f
  var volume: Float = 1f
}

@InvokeArg
class TtsCloudAppendArgs {
  var units: List<TtsCloudUnitArgs> = emptyList()
  var title: String = ""
  var bookTitle: String = ""
}

@InvokeArg
class TtsRateArgs {
  var rate: Float = 1f
}

@InvokeArg
class TtsVolumeArgs {
  var volume: Float = 1f
}

@InvokeArg
class TtsSleepTimerArgs {
  var minutes: Int = 0
}

/**
 * 桥接 Rust 侧命令与 Android 原生听书（TTS）服务。
 * 朗读队列与进度在原生服务侧维护，事件通过 `tts-event` 回传给前端。
 */
@TauriPlugin
class TtsServicePlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    @Volatile
    private var instance: TtsServicePlugin? = null
  }

  private val main = Handler(Looper.getMainLooper())
  private val context: Context get() = activity.applicationContext

  @Volatile
  private var service: TtsService? = null
  private var bound = false
  private var notificationPermissionRequested = false

  private val connection = object : ServiceConnection {
    override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
      val svc = (binder as? TtsService.LocalBinder)?.service() ?: return
      service = svc
      svc.listener = object : TtsService.Listener {
        override fun onEvent(event: String, index: Int, text: String) {
          emitEvent(event, index, text)
        }
      }
    }

    override fun onServiceDisconnected(name: ComponentName?) {
      service?.listener = null
      service = null
      bound = false
    }
  }

  init {
    instance = this
    connectService()
  }

  private fun connectService() {
    if (bound) return
    val intent = Intent(context, TtsService::class.java)
    bound = runCatching {
      context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
    }.getOrDefault(false)
  }

  private fun emitEvent(event: String, index: Int, text: String = "") {
    val plugin = instance ?: return
    val payload = JSObject()
    payload.put("event", event)
    payload.put("index", index)
    if (text.isNotEmpty()) payload.put("text", text)
    try {
      plugin.trigger("tts-event", payload)
    } catch (_: Exception) {
      // WebView 尚未就绪时忽略事件
    }
  }

  private fun withService(invoke: Invoke, attempt: Int = 0, action: (TtsService) -> Unit) {
    main.post {
      connectService()
      val svc = service
      if (svc == null) {
        if (attempt < 15) {
          main.postDelayed({ withService(invoke, attempt + 1, action) }, 100)
        } else {
          invoke.reject("语音服务尚未就绪，请稍后重试")
        }
        return@post
      }
      try {
        action(svc)
        invoke.resolve()
      } catch (ex: Exception) {
        val message = ex.message ?: "语音朗读操作失败"
        Logger.error(message)
        invoke.reject(message)
      }
    }
  }

  /** 查询系统 TTS 引擎与中文语音（离线优先） */
  @Command
  fun listVoices(invoke: Invoke) {
    main.post {
      try {
        SystemTtsEngine.queryVoices(context) { engineAvailable, voices, message ->
          val array = JSArray()
          for (voice in voices) {
            val item = JSObject()
            item.put("id", voice.id)
            item.put("label", voice.label)
            item.put("hint", voice.hint)
            item.put("lang", voice.lang)
            item.put("local", voice.local)
            array.put(item)
          }
          val ret = JSObject()
          ret.put("engineAvailable", engineAvailable)
          ret.put("voices", array)
          ret.put("hasChinese", voices.isNotEmpty())
          ret.put("hasOfflineChinese", voices.any { it.local })
          ret.put("message", message)
          invoke.resolve(ret)
        }
      } catch (ex: Exception) {
        val message = ex.message ?: "读取系统语音列表失败"
        Logger.error(message)
        invoke.reject(message)
      }
    }
  }

  private fun parseChunks(chunks: List<String>, ends: List<Boolean>): List<Pair<String, Boolean>> =
    chunks.mapIndexedNotNull { index, value ->
      val text = value.trim()
      if (text.isEmpty()) null else text to (ends.getOrNull(index) ?: true)
    }

  @Command
  fun start(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsStartArgs::class.java)
      val pairs = parseChunks(args.chunks, args.paragraphEnds)
      if (pairs.isEmpty()) {
        invoke.reject("没有可朗读的内容")
        return
      }
      requestNotificationPermission()
      withService(invoke) { svc ->
        svc.setVoice(args.voice)
        svc.setRate(args.rate)
        svc.setVolume(args.volume)
        svc.startQueue(pairs.map { it.first }, args.title, args.bookTitle, pairs.map { it.second })
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "启动语音朗读失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun append(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsAppendArgs::class.java)
      val pairs = parseChunks(args.chunks, args.paragraphEnds)
      if (pairs.isEmpty()) {
        invoke.resolve()
        return
      }
      withService(invoke) { svc ->
        svc.appendQueue(pairs.map { it.first }, args.title, args.bookTitle, pairs.map { it.second })
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "追加语音朗读内容失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  private fun toCloudUnits(units: List<TtsCloudUnitArgs>): List<CloudUnitInput> =
    units.map { unit ->
      CloudUnitInput(
        file = unit.file,
        sentences = unit.sentences.map { sentence ->
          CloudSentenceInput(
            text = sentence.text,
            startMs = sentence.startMs.coerceAtLeast(0),
            endMs = sentence.endMs.coerceAtLeast(sentence.startMs.coerceAtLeast(0)),
          )
        },
      )
    }

  @Command
  fun startCloud(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsCloudStartArgs::class.java)
      val units = toCloudUnits(args.units)
      if (units.isEmpty()) {
        invoke.reject("没有可播放的云端朗读音频")
        return
      }
      requestNotificationPermission()
      withService(invoke) { svc ->
        svc.setVolume(args.volume)
        svc.setRate(args.rate)
        svc.startCloudQueue(units, args.title, args.bookTitle)
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "启动云端朗读失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun appendCloud(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsCloudAppendArgs::class.java)
      val units = toCloudUnits(args.units)
      if (units.isEmpty()) {
        invoke.resolve()
        return
      }
      withService(invoke) { svc ->
        svc.appendCloudQueue(units, args.title, args.bookTitle)
      }
    } catch (ex: Exception) {
      val message = ex.message ?: "追加云端朗读内容失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun pause(invoke: Invoke) {
    withService(invoke) { svc -> svc.pause() }
  }

  @Command
  fun resume(invoke: Invoke) {
    withService(invoke) { svc -> svc.resume() }
  }

  @Command
  fun stop(invoke: Invoke) {
    withService(invoke) { svc -> svc.stop() }
  }

  @Command
  fun prev(invoke: Invoke) {
    withService(invoke) { svc -> svc.skipPrevious() }
  }

  @Command
  fun next(invoke: Invoke) {
    withService(invoke) { svc -> svc.skipNext() }
  }

  @Command
  fun setRate(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsRateArgs::class.java)
      withService(invoke) { svc -> svc.setRate(args.rate) }
    } catch (ex: Exception) {
      val message = ex.message ?: "设置语速失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun setVolume(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsVolumeArgs::class.java)
      withService(invoke) { svc -> svc.setVolume(args.volume) }
    } catch (ex: Exception) {
      val message = ex.message ?: "设置音量失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun setVoice(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsVoiceArgs::class.java)
      withService(invoke) { svc -> svc.setVoice(args.voice) }
    } catch (ex: Exception) {
      val message = ex.message ?: "设置听书音色失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun setSleepTimer(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsSleepTimerArgs::class.java)
      val seconds = args.minutes.coerceIn(0, 720) * 60
      withService(invoke) { svc -> svc.setSleepTimer(seconds) }
    } catch (ex: Exception) {
      val message = ex.message ?: "设置定时关闭失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  private fun requestNotificationPermission() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (notificationPermissionRequested) return
    if (ActivityCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS)
      == PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    notificationPermissionRequested = true
    main.post {
      try {
        ActivityCompat.requestPermissions(
          activity,
          arrayOf(Manifest.permission.POST_NOTIFICATIONS),
          4104,
        )
      } catch (_: Exception) {
        // 权限申请失败不影响前台服务启动
      }
    }
  }
}
