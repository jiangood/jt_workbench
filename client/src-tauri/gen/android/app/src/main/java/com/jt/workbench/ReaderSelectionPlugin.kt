package com.jt.workbench

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class ReaderSelectionArgs {
  var enabled: Boolean = false
}

/**
 * 桥接 Rust 侧阅读页划词状态与 Android 原生选区菜单控制。
 */
@TauriPlugin
class ReaderSelectionPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun setSuppressed(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ReaderSelectionArgs::class.java)
      MainActivity.setReaderSelectionSuppressed(args.enabled)
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject(ex.message ?: "设置系统划词菜单状态失败")
    }
  }
}
