package com.jt.workbench

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.core.content.FileProvider
import java.io.File

/**
 * 更新完成通知的安装入口。
 *
 * <p>点击通知时先取消通知，再校验缓存 APK 的 versionCode 是否仍高于已安装版本，
 * 避免升级完成后再次点击旧通知触发系统「已安装相同版本」提示。</p>
 */
class UpdateInstallActivity : Activity() {
  companion object {
    const val ACTION_INSTALL = "com.jt.workbench.update.INSTALL"
    const val EXTRA_APK_PATH = "apkPath"

    private fun versionCode(packageInfo: PackageInfo): Long =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        packageInfo.longVersionCode
      } else {
        @Suppress("DEPRECATION")
        packageInfo.versionCode.toLong()
      }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    super.setFinishOnTouchOutside(true)
    UpdateDownloadService.cancelNotification(this)
    val apkPath = intent?.getStringExtra(EXTRA_APK_PATH).orEmpty()
    val file = File(apkPath)
    if (apkPath.isBlank() || !file.isFile) {
      toast("更新包已清理，请在应用内重新检查更新")
      finishQuietly()
      return
    }
    val pm = packageManager
    val archivedCode = try {
      pm.getPackageArchiveInfo(file.absolutePath, 0)?.let { versionCode(it) }
    } catch (_: Throwable) {
      null
    }
    val installedCode = try {
      pm.getPackageInfo(packageName, 0)?.let { versionCode(it) }
    } catch (_: Throwable) {
      null
    }
    if (archivedCode == null || installedCode == null || archivedCode <= installedCode) {
      file.delete()
      toast("当前已是最新版本，已清除过期更新包")
      finishQuietly()
      return
    }
    val uri = try {
      FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
    } catch (_: Throwable) {
      toast("更新包无法读取，请在应用内重新检查更新")
      finishQuietly()
      return
    }
    val install = Intent(Intent.ACTION_VIEW)
      .setDataAndType(uri, "application/vnd.android.package-archive")
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    try {
      startActivity(install)
    } catch (_: Throwable) {
      toast("无法启动系统安装程序，请稍后重试")
    }
    finishQuietly()
  }

  private fun toast(message: String) {
    try {
      Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun finishQuietly() {
    finish()
    try {
      @Suppress("DEPRECATION")
      overridePendingTransition(0, 0)
    } catch (_: Throwable) {
      // ignore
    }
  }
}
