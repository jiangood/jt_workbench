package com.jt.workbench

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.ActivityCompat
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class MusicPlaybackArgs {
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var playing: Boolean = false
  var durationMs: Long = 0
  var positionMs: Long = 0
  var speed: Float = 1f
}

/**
 * 桥接 Rust 侧命令与 Android 前台播放服务 / 媒体通知。
 * 通知栏或锁屏上的控制操作通过 `music-control` 事件回传给前端播放器。
 */
@TauriPlugin
class MusicServicePlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    @Volatile
    private var instance: MusicServicePlugin? = null

    fun emitControl(action: String) {
      val plugin = instance ?: return
      val payload = JSObject()
      payload.put("action", action)
      plugin.trigger("music-control", payload)
    }
  }

  private var notificationPermissionRequested = false

  init {
    instance = this
    BluetoothAutoPlayMonitor.start(activity.applicationContext)
  }

  @Command
  fun sync(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(MusicPlaybackArgs::class.java)
      requestNotificationPermission()
      MusicPlaybackService.update(activity.applicationContext, args)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "同步音乐播放状态失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun stop(invoke: Invoke) {
    try {
      MusicPlaybackService.stop(activity.applicationContext)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "停止音乐播放服务失败"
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
    try {
      ActivityCompat.requestPermissions(
        activity,
        arrayOf(Manifest.permission.POST_NOTIFICATIONS),
        4102,
      )
    } catch (_: Exception) {
      // 权限申请失败不影响前台服务启动
    }
  }
}
