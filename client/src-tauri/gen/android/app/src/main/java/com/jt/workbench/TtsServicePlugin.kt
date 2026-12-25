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
import android.os.StatFs
import androidx.core.app.ActivityCompat
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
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
  var sid: Int = TtsModel.DEFAULT_VOICE_INDEX
}

@InvokeArg
class TtsVoiceArgs {
  var sid: Int = TtsModel.DEFAULT_VOICE_INDEX
}

@InvokeArg
class TtsAppendArgs {
  var chunks: List<String> = emptyList()
  var paragraphEnds: List<Boolean> = emptyList()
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
 * 朗读队列与进度在原生服务侧维护，事件通过 `tts-event` 回传给前端；
 * 离线语音模型的下载状态与进度通过 `tts-model-event` 回传，独立于朗读会话。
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

  /** 每个音色一个模型下载监听器，事件回传时携带对应 sid */
  private val modelListeners = HashMap<Int, DownloadListener>()

  private fun modelListenerFor(index: Int): DownloadListener {
    val sid = TtsModel.normalizeVoice(index)
    return modelListeners.getOrPut(sid) {
      object : DownloadListener {
        override fun onDownloadState(snapshot: DownloadSnapshot) {
          main.post { emitModelState(sid, snapshot) }
        }
      }
    }
  }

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
    main.post { attachModelListenersIfActive() }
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

  private fun emitModelState(sid: Int, snapshot: DownloadSnapshot? = null) {
    val plugin = instance ?: return
    try {
      plugin.trigger("tts-model-event", buildModelPayload(sid, snapshot))
    } catch (_: Exception) {
      // WebView 尚未就绪时忽略事件
    }
  }

  private fun attachModelListener(sid: Int) {
    val index = TtsModel.normalizeVoice(sid)
    val voice = TtsModel.voice(index)
    val snapshot = DownloadService.status(voice.taskId) ?: return
    if (snapshot.status == DownloadStatus.QUEUED || snapshot.status == DownloadStatus.DOWNLOADING) {
      DownloadService.addListener(voice.taskId, modelListenerFor(index))
    }
  }

  /** 进程内已有下载任务时（例如 Activity 重建后）为各音色重新挂上监听 */
  private fun attachModelListenersIfActive() {
    for (index in TtsModel.VOICES.indices) {
      attachModelListener(index)
    }
  }

  private fun buildModelPayload(sid: Int, snapshot: DownloadSnapshot? = null): JSObject {
    val index = TtsModel.normalizeVoice(sid)
    val voice = TtsModel.voice(index)
    val abiSupported = TtsModel.abiSupported()
    val installed = abiSupported && voice.installed(context)
    val current = snapshot ?: DownloadService.status(voice.taskId)
    val diskBytes = voice.diskBytes(context)
    val total = voice.totalSize
    val ret = JSObject()
    ret.put("sid", index)
    ret.put("voiceId", voice.id)
    ret.put("voiceLabel", voice.label)
    ret.put("abiSupported", abiSupported)
    ret.put("sizeLabel", voice.sizeLabel)
    ret.put("total", total)
    ret.put("fileCount", voice.files.size)
    ret.put("fileIndex", -1)
    ret.put("fileName", "")
    ret.put("error", "")

    if (!abiSupported) {
      ret.put("status", "unsupported")
      ret.put("percent", 0)
      ret.put("received", 0L)
      return ret
    }
    if (installed) {
      ret.put("status", "installed")
      ret.put("percent", 100)
      ret.put("received", total)
      return ret
    }

    var status = if (diskBytes > 0L) "partial" else "missing"
    var received = diskBytes
    var percent = if (total > 0L) ((diskBytes * 100L) / total).toInt().coerceIn(0, 100) else 0
    var fileIndex = -1
    var fileName = ""
    var error = ""

    if (current != null) {
      when (current.status) {
        DownloadStatus.QUEUED -> {
          status = "queued"
          received = current.received.coerceAtLeast(0L)
          percent = current.percent.coerceIn(0, 100)
          fileIndex = current.fileIndex
          fileName = voice.files.getOrNull(fileIndex)?.path ?: ""
        }
        DownloadStatus.DOWNLOADING -> {
          status = "downloading"
          received = current.received.coerceAtLeast(0L)
          percent = current.percent.coerceIn(0, 100)
          fileIndex = current.fileIndex
          fileName = voice.files.getOrNull(fileIndex)?.path ?: ""
        }
        DownloadStatus.FAILED -> {
          status = "failed"
          error = current.error.ifBlank { "下载失败，请检查网络后重试" }
        }
        DownloadStatus.CANCELLED -> {
          status = "cancelled"
        }
        DownloadStatus.COMPLETED -> {
          // 标记完成但文件不完整（例如被外部清理）：按失败提示重试
          if (!installed) {
            status = "failed"
            error = "下载文件不完整，请重新下载"
          }
        }
      }
    }

    ret.put("status", status)
    ret.put("percent", percent)
    ret.put("received", received)
    ret.put("fileIndex", fileIndex)
    ret.put("fileName", fileName)
    ret.put("error", error)
    return ret
  }

  private fun parseSid(invoke: Invoke): Int =
    TtsModel.normalizeVoice(invoke.parseArgs(TtsVoiceArgs::class.java).sid)

  @Command
  fun modelStatus(invoke: Invoke) {
    val sid = try {
      parseSid(invoke)
    } catch (ex: Exception) {
      val message = ex.message ?: "读取离线语音模型状态失败"
      Logger.error(message)
      invoke.reject(message)
      return
    }
    main.post {
      try {
        attachModelListener(sid)
        invoke.resolve(buildModelPayload(sid))
      } catch (ex: Exception) {
        val message = ex.message ?: "读取离线语音模型状态失败"
        Logger.error(message)
        invoke.reject(message)
      }
    }
  }

  @Command
  fun downloadModel(invoke: Invoke) {
    try {
      val sid = parseSid(invoke)
      val voice = TtsModel.voice(sid)
      if (!TtsModel.abiSupported()) {
        invoke.reject("当前设备不支持离线语音朗读（需要 arm64 设备）")
        return
      }
      if (voice.installed(context)) {
        invoke.resolve(buildModelPayload(sid))
        return
      }
      val remaining = voice.remainingBytes(context)
      val reserve = 64L * 1024L * 1024L
      val available = runCatching {
        StatFs(context.filesDir.absolutePath).availableBytes
      }.getOrDefault(Long.MAX_VALUE)
      if (available < remaining + reserve) {
        val needMb = ((remaining + reserve) / (1024L * 1024L)).coerceAtLeast(1L)
        invoke.reject("存储空间不足，请至少预留约 ${needMb}MB 可用空间")
        return
      }
      requestNotificationPermission()
      val snapshot = DownloadService.enqueue(context, voice.taskSpec(), modelListenerFor(sid))
      invoke.resolve(buildModelPayload(sid, snapshot))
    } catch (ex: Exception) {
      val message = ex.message ?: "启动离线语音模型下载失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun cancelModelDownload(invoke: Invoke) {
    try {
      val sid = parseSid(invoke)
      DownloadService.cancel(context, TtsModel.voice(sid).taskId)
      invoke.resolve(buildModelPayload(sid))
    } catch (ex: Exception) {
      val message = ex.message ?: "取消离线语音模型下载失败"
      Logger.error(message)
      invoke.reject(message)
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
  fun start(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TtsStartArgs::class.java)
      val ends = args.paragraphEnds
      val pairs = args.chunks.mapIndexedNotNull { index, value ->
        val text = value.trim()
        if (text.isEmpty()) null else text to (ends.getOrNull(index) ?: true)
      }
      if (pairs.isEmpty()) {
        invoke.reject("没有可朗读的内容")
        return
      }
      requestNotificationPermission()
      withService(invoke) { svc ->
        svc.setVoice(args.sid)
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
      val ends = args.paragraphEnds
      val pairs = args.chunks.mapIndexedNotNull { index, value ->
        val text = value.trim()
        if (text.isEmpty()) null else text to (ends.getOrNull(index) ?: true)
      }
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
      withService(invoke) { svc -> svc.setVoice(args.sid) }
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
