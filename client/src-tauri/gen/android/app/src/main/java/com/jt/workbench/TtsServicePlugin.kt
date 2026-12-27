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
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray

@InvokeArg
class TtsStartArgs {
  var chunks: List<String> = emptyList()
  var title: String = ""
  var bookTitle: String = ""
  var voice: String = ""
}

@InvokeArg
class TtsVoiceArgs {
  var voice: String = ""
}

@InvokeArg
class TtsAppendArgs {
  var chunks: List<String> = emptyList()
  var title: String = ""
  var bookTitle: String = ""
}

@InvokeArg
class TtsSleepTimerArgs {
  var minutes: Int = 0
}

/**
 * 桥接 Rust 侧命令与 Android 原生系统语音朗读服务。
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

  @Command
  fun listVoices(invoke: Invoke) {
    requestListVoices(invoke)
  }

  private fun requestListVoices(invoke: Invoke, attempt: Int = 0) {
    main.post {
      connectService()
      val svc = service
      if (svc == null) {
        if (attempt < 15) {
          main.postDelayed({ requestListVoices(invoke, attempt + 1) }, 100)
        } else {
          invoke.reject("语音服务尚未就绪，请稍后重试")
        }
        return@post
      }
      if (!svc.isTtsInitialized() && attempt < 20) {
        main.postDelayed({ requestListVoices(invoke, attempt + 1) }, 100)
        return@post
      }
      try {
        val voices = JSONArray()
        for (voice in svc.availableVoices()) {
          val item = JSObject()
          item.put("value", voice.value)
          item.put("label", voice.label)
          item.put("hint", voice.hint)
          voices.put(item)
        }
        val ret = JSObject()
        ret.put("voices", voices)
        invoke.resolve(ret)
      } catch (ex: Exception) {
        val message = ex.message ?: "读取系统音色列表失败"
        Logger.error(message)
        invoke.reject(message)
      }
    }
  }

  @Command
  fun start(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsStartArgs::class.java)
      val chunks = args.chunks.map { it.trim() }.filter { it.isNotEmpty() }
      if (chunks.isEmpty()) {
        invoke.reject("没有可朗读的内容")
        return
      }
      requestNotificationPermission()
      withService(invoke) { svc ->
        svc.startQueue(chunks, args.title, args.bookTitle, args.voice)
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
      val chunks = args.chunks.map { it.trim() }.filter { it.isNotEmpty() }
      if (chunks.isEmpty()) {
        invoke.resolve()
        return
      }
      withService(invoke) { svc -> svc.appendQueue(chunks, args.title, args.bookTitle) }
    } catch (ex: Exception) {
      val message = ex.message ?: "追加语音朗读内容失败"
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
