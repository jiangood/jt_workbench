package com.jt.workbench

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

/**
 * 调起 Android 系统安装程序安装应用缓存目录中的更新 APK。
 * 首次安装需要用户授予「安装未知应用」权限，此时打开对应系统设置页并返回 needsPermission。
 */
@TauriPlugin
class UpdateInstallerPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun install(invoke: Invoke) {
    try {
      val rawPath = invoke.getArgs().optString("path", "").trim()
      if (rawPath.isEmpty()) {
        invoke.reject("安装包路径为空")
        return
      }
      val cacheRoot = activity.cacheDir.canonicalFile
      val apk = File(rawPath).canonicalFile
      val prefix = cacheRoot.path + File.separator
      if (!apk.path.startsWith(prefix) || !apk.isFile) {
        invoke.reject("安装包不存在或路径无效")
        return
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
        !activity.packageManager.canRequestPackageInstalls()
      ) {
        val settings = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:${activity.packageName}"),
        )
        settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity.startActivity(settings)
        val result = JSObject()
        result.put("started", false)
        result.put("needsPermission", true)
        invoke.resolve(result)
        return
      }
      val uri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        apk,
      )
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        clipData = ClipData.newRawUri("apk", uri)
      }
      activity.startActivity(intent)
      val result = JSObject()
      result.put("started", true)
      result.put("needsPermission", false)
      invoke.resolve(result)
    } catch (ex: Exception) {
      val message = ex.message ?: "启动系统安装失败"
      Logger.error(message)
      invoke.reject(message)
    }
  }
}
