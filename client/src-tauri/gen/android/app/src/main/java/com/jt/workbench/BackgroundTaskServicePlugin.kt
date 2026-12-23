package com.jt.workbench

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.net.Uri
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
import java.io.File
import java.io.FileInputStream

@InvokeArg
class TaskStartArgs {
  var id: String = ""
  var title: String = ""
  var message: String = ""
  var percent: Int = -1
  var cancellable: Boolean = true
}

@InvokeArg
class TaskUpdateArgs {
  var id: String = ""
  var message: String = ""
  var percent: Int = -1
}

@InvokeArg
class TaskFinishArgs {
  var id: String = ""
  var message: String = ""
  var success: Boolean = true
}

@InvokeArg
class TaskIdArgs {
  var id: String = ""
}

@InvokeArg
class CopyToUriArgs {
  var source: String = ""
  var uri: String = ""
}

/**
 * 桥接 Rust 耗时任务与 Android 通用后台任务前台服务。
 */
@TauriPlugin
class BackgroundTaskServicePlugin(private val activity: Activity) : Plugin(activity) {
  private var notificationPermissionRequested = false

  override fun onResume(activity: AppCompatActivity) {
    BackgroundTaskService.appInForeground = true
  }

  override fun onPause(activity: AppCompatActivity) {
    BackgroundTaskService.appInForeground = false
  }

  override fun onDestroy(activity: AppCompatActivity) {
    BackgroundTaskService.appInForeground = false
  }

  @Command
  fun start(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TaskStartArgs::class.java)
      if (args.id.isBlank()) {
        invoke.reject("后台任务缺少 id")
        return
      }
      requestNotificationPermission()
      BackgroundTaskService.start(
        activity.applicationContext,
        args.id,
        args.title,
        args.message,
        args.percent.takeIf { it >= 0 },
        args.cancellable,
      )
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "启动后台任务服务失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun update(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TaskUpdateArgs::class.java)
      val cancelled = BackgroundTaskService.update(
        activity.applicationContext,
        args.id,
        args.message,
        args.percent.takeIf { it >= 0 },
      )
      val ret = JSObject()
      ret.put("cancelled", cancelled)
      invoke.resolve(ret)
    } catch (ex: Exception) {
      val message = ex.message ?: "更新后台任务进度失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun finish(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TaskFinishArgs::class.java)
      BackgroundTaskService.finish(
        activity.applicationContext,
        args.id,
        args.message,
        args.success,
      )
      invoke.resolve()
    } catch (ex: Exception) {
      val message = ex.message ?: "结束后台任务失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun isCancelled(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TaskIdArgs::class.java)
      val ret = JSObject()
      ret.put("cancelled", BackgroundTaskService.isCancelled(args.id))
      invoke.resolve(ret)
    } catch (ex: Exception) {
      val message = ex.message ?: "读取后台任务取消状态失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }

  @Command
  fun copyToUri(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(CopyToUriArgs::class.java)
      if (args.source.isBlank() || args.uri.isBlank()) {
        invoke.reject("缺少源文件或目标地址")
        return
      }
      val source = File(args.source)
      if (!source.isFile) {
        invoke.reject("源文件不存在")
        return
      }
      val target = Uri.parse(args.uri)
      val output = activity.contentResolver.openOutputStream(target, "wt")
        ?: throw IllegalStateException("无法打开目标文件")
      output.use { out ->
        FileInputStream(source).use { input -> input.copyTo(out) }
        out.flush()
      }
      val ret = JSObject()
      ret.put("size", source.length())
      invoke.resolve(ret)
    } catch (ex: Exception) {
      val message = ex.message ?: "保存文件失败"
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
        4104,
      )
    } catch (_: Exception) {
      // 权限申请失败不影响前台服务启动
    }
  }
}
