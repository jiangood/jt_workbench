package com.jt.workbench

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class UpdateStartArgs {
  var version: String = ""
}

@InvokeArg
class UpdateProgressArgs {
  var received: Long = 0
  var total: Long = -1
  var percent: Int = -1
}

@InvokeArg
class UpdateFinishArgs {
  var version: String = ""
  var path: String = ""
}

@InvokeArg
class UpdateFailArgs {
  var version: String = ""
  var message: String = ""
}

/**
 * 桥接 Rust 侧更新下载与 Android 前台保活服务 / 通知栏。
 */
@TauriPlugin
class UpdateServicePlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    @Volatile
    private var instance: UpdateServicePlugin? = null

    fun emitCancel() {
      val plugin = instance ?: return
      plugin.trigger("update-cancel", JSObject())
    }
  }

  @Volatile
  private var appForeground = true
  private var notificationPermissionRequested = false

  init {
    instance = this
  }

  override fun onResume(activity: AppCompatActivity) {
    appForeground = true
  }

  override fun onPause(activity: AppCompatActivity) {
    appForeground = false
  }

  override fun onDestroy(activity: AppCompatActivity) {
    appForeground = false
  }

  @Command
  fun start(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(UpdateStartArgs::class.java)
      requestNotificationPermission()
      UpdateDownloadService.start(activity.applicationContext, args.version)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "启动更新下载服务失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun progress(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(UpdateProgressArgs::class.java)
      UpdateDownloadService.updateProgress(
        args.received,
        args.total,
        args.percent.takeIf { it >= 0 },
      )
      val ret = JSObject()
      ret.put("cancelled", UpdateDownloadService.isCancelRequested())
      invoke.resolve(ret)
    } catch (ex: Exception) {
      val message = ex.message ?: "更新下载进度同步失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun finish(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(UpdateFinishArgs::class.java)
      UpdateDownloadService.finish(activity.applicationContext, args.version, args.path, appForeground)
      val ret = JSObject()
      ret.put("foreground", appForeground)
      invoke.resolve(ret)
    } catch (ex: Exception) {
      val message = ex.message ?: "更新下载完成处理失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun fail(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(UpdateFailArgs::class.java)
      UpdateDownloadService.fail(activity.applicationContext, args.version, args.message)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "更新下载失败处理失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun isForeground(invoke: Invoke) {
    val ret = JSObject()
    ret.put("foreground", appForeground)
    invoke.resolve(ret)
  }

  @Command
  fun stop(invoke: Invoke) {
    try {
      UpdateDownloadService.stop(activity.applicationContext)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "停止更新下载服务失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun dismiss(invoke: Invoke) {
    try {
      UpdateDownloadService.dismiss(activity.applicationContext)
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "清理更新安装通知失败"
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
        4103,
      )
    } catch (_: Exception) {
      // 权限申请失败不影响前台服务启动
    }
  }
}
