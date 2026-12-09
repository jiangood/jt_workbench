package com.jt.workbench

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android 自动检查更新：查询本站 /admin/public/android/latest，确认后下载并调起系统安装器。
 *
 * <p>APK 由服务端代理 GitHub Release 下载，手机只访问工作台域名；下载完成校验 SHA-256。</p>
 */
class UpdateManager(private val activity: Activity) {

    companion object {
        private const val TAG = "JtUpdate"
        private const val PREFS = "jt_app"
        private const val SUCCESS_KEY = "update:last-success"
        private const val ATTEMPT_KEY = "update:last-attempt"
        private const val CHECK_INTERVAL = 15 * 60 * 1000L
        private const val RETRY_INTERVAL = 5 * 60 * 1000L
    }

    private val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean(false)
    private var firstResume = true

    @Volatile
    private var cancelled = false

    @Volatile
    private var pendingInstall: UpdateInfo? = null

    private data class UpdateInfo(
        val version: String,
        val size: Long,
        val sha256: String,
        val notes: String,
        val downloadUrl: String,
        val releaseUrl: String,
    )

    /** 应用回到前台时调用：冷启动必查；失败 5 分钟后重试；正常 15 分钟最多一次 */
    fun onResume() {
        if (BuildConfig.DEBUG) return
        if (busy.get()) return
        val pending = pendingInstall
        if (pending != null) {
            if (canInstallPackages()) {
                pendingInstall = null
                downloadAndInstall(pending)
            }
            return
        }
        val forced = firstResume
        firstResume = false
        val now = System.currentTimeMillis()
        val lastSuccess = prefs.getLong(SUCCESS_KEY, 0L)
        val lastAttempt = prefs.getLong(ATTEMPT_KEY, 0L)
        if (!forced && now - lastSuccess < CHECK_INTERVAL) return
        if (!forced && now - lastAttempt < RETRY_INTERVAL) return
        if (!busy.compareAndSet(false, true)) return
        executor.execute {
            try {
                check(false)
            } finally {
                busy.set(false)
            }
        }
    }

    /** 手动检查（网页 AndroidApp.checkUpdate 调用） */
    fun checkNow() {
        if (BuildConfig.DEBUG) return
        if (!busy.compareAndSet(false, true)) return
        activity.runOnUiThread {
            if (!activity.isFinishing && !activity.isDestroyed) {
                Toast.makeText(activity, "正在检查更新…", Toast.LENGTH_SHORT).show()
            }
        }
        executor.execute {
            try {
                check(true)
            } finally {
                busy.set(false)
            }
        }
    }

    fun close() {
        executor.shutdownNow()
    }

    private fun check(manual: Boolean = false) {
        prefs.edit().putLong(ATTEMPT_KEY, System.currentTimeMillis()).apply()
        try {
            val connection = (URL(endpoint("/admin/public/android/latest")).openConnection() as HttpURLConnection).apply {
                connectTimeout = 10_000
                readTimeout = 15_000
                setRequestProperty("User-Agent", "JtWorkbenchAndroid/${BuildConfig.VERSION_NAME}")
                setRequestProperty("Accept", "application/json")
            }
            val text = try {
                connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } finally {
                connection.disconnect()
            }
            val root = JSONObject(text)
            val success = root.optBoolean("success") || root.optInt("code", -1) == 200
            if (!success) {
                Log.w(TAG, "检查更新失败：${root.optString("message")}")
                if (manual) toast("检查更新失败：${root.optString("message").ifBlank { "请稍后重试" }}")
                return
            }
            val data = root.optJSONObject("data") ?: return
            val version = data.optString("version").trim()
            if (version.isBlank()) return
            prefs.edit().putLong(SUCCESS_KEY, System.currentTimeMillis()).apply()
            Log.i(TAG, "检查更新：最新=$version 当前=${BuildConfig.VERSION_NAME}")
            if (!isNewer(version, BuildConfig.VERSION_NAME)) {
                if (manual) toast("当前已是最新版本 ${BuildConfig.VERSION_NAME}")
                return
            }
            val info = UpdateInfo(
                version = version,
                size = data.optLong("size", 0L),
                sha256 = data.optString("sha256").trim(),
                notes = data.optString("notes").trim(),
                downloadUrl = absoluteUrl(data.optString("downloadUrl")),
                releaseUrl = data.optString("releaseUrl").trim(),
            )
            activity.runOnUiThread { showUpdateDialog(info) }
        } catch (e: Exception) {
            Log.w(TAG, "检查更新失败", e)
            if (manual) toast("检查更新失败：${e.message ?: "请稍后重试"}")
        }
    }

    private fun toast(message: String) {
        activity.runOnUiThread {
            if (!activity.isFinishing && !activity.isDestroyed) {
                Toast.makeText(activity, message, Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun showUpdateDialog(info: UpdateInfo) {
        if (activity.isFinishing || activity.isDestroyed) return
        val message = buildString {
            append("新版本 ")
            append(info.version)
            if (info.size > 0) {
                append("（")
                append(formatSize(info.size))
                append("）")
            }
            if (info.notes.isNotBlank()) {
                append("\n\n")
                append(info.notes.take(600))
                if (info.notes.length > 600) append("…")
            }
        }
        val builder = AlertDialog.Builder(activity)
            .setTitle("发现新版本")
            .setMessage(message)
            .setPositiveButton("立即更新") { _, _ -> downloadAndInstall(info) }
            .setNegativeButton("稍后", null)
        if (info.releaseUrl.isNotBlank()) {
            builder.setNeutralButton("发布页") { _, _ ->
                try {
                    activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(info.releaseUrl)))
                } catch (_: Exception) {
                }
            }
        }
        builder.show()
    }

    private fun downloadAndInstall(info: UpdateInfo) {
        if (busy.getAndSet(true)) return
        if (!canInstallPackages()) {
            busy.set(false)
            pendingInstall = info
            AlertDialog.Builder(activity)
                .setTitle("需要安装权限")
                .setMessage("请允许本应用安装未知来源应用，返回后会自动继续下载。")
                .setPositiveButton("去设置") { _, _ ->
                    try {
                        activity.startActivity(
                            Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:${activity.packageName}")
                            )
                        )
                    } catch (_: Exception) {
                        Toast.makeText(activity, "无法打开安装权限设置", Toast.LENGTH_SHORT).show()
                    }
                }
                .setNegativeButton("取消") { _, _ -> pendingInstall = null }
                .show()
            return
        }

        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            setPadding(dp(20), 0, dp(20), dp(8))
        }
        val label = TextView(activity).apply {
            text = "正在下载 ${info.version}…"
            textSize = 13f
            gravity = Gravity.CENTER
            setPadding(dp(20), dp(12), dp(20), dp(8))
        }
        val box = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            addView(label)
            addView(
                bar,
                LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
            )
        }
        val dialog = AlertDialog.Builder(activity)
            .setTitle("下载更新")
            .setView(box)
            .setNegativeButton("取消") { _, _ -> cancelled = true }
            .setCancelable(false)
            .create()
        dialog.show()

        cancelled = false
        executor.execute {
            val dir = File(activity.filesDir, "update").apply { mkdirs() }
            val file = File(dir, "jt-workbench-${info.version}.apk")
            var connection: HttpURLConnection? = null
            try {
                connection = (URL(info.downloadUrl).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 15_000
                    readTimeout = 60_000
                    instanceFollowRedirects = true
                    setRequestProperty("User-Agent", "JtWorkbenchAndroid/${BuildConfig.VERSION_NAME}")
                }
                val total = connection.contentLengthLong.takeIf { it > 0 } ?: info.size
                var downloaded = 0L
                connection.inputStream.use { input ->
                    FileOutputStream(file).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            if (cancelled) {
                                file.delete()
                                activity.runOnUiThread {
                                    if (!activity.isFinishing && !activity.isDestroyed) dialog.dismiss()
                                }
                                return@execute
                            }
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            downloaded += read
                            val percent = if (total > 0) ((downloaded * 100) / total).toInt() else 0
                            activity.runOnUiThread {
                                bar.progress = percent
                                label.text = "正在下载 ${info.version}… ${percent}%"
                            }
                        }
                    }
                }
                if (info.sha256.isNotBlank() && !info.sha256.equals(sha256(file), ignoreCase = true)) {
                    file.delete()
                    throw IllegalStateException("更新包校验失败")
                }
                activity.runOnUiThread {
                    if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                    dialog.dismiss()
                    installApk(file)
                }
            } catch (e: Exception) {
                if (cancelled) {
                    file.delete()
                } else {
                    Log.w(TAG, "下载更新失败", e)
                    activity.runOnUiThread {
                        if (!activity.isFinishing && !activity.isDestroyed) dialog.dismiss()
                        Toast.makeText(activity, "下载更新失败：${e.message ?: "请稍后重试"}", Toast.LENGTH_LONG).show()
                    }
                }
            } finally {
                try {
                    connection?.disconnect()
                } catch (_: Exception) {
                }
                busy.set(false)
            }
        }
    }

    private fun installApk(file: File) {
        if (!file.isFile || file.length() <= 0) {
            Toast.makeText(activity, "更新包不存在，请重试", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
        } catch (e: Exception) {
            Log.w(TAG, "调起安装器失败", e)
            Toast.makeText(activity, "无法调起安装器：${e.message ?: "请手动打开下载的 APK"}", Toast.LENGTH_LONG).show()
        }
    }

    private fun canInstallPackages(): Boolean =
        try {
            activity.packageManager.canRequestPackageInstalls()
        } catch (_: Exception) {
            true
        }

    private fun endpoint(path: String): String {
        val base = BuildConfig.APP_URL.trimEnd('/')
        return if (path.startsWith("/")) base + path else "$base/$path"
    }

    private fun absoluteUrl(url: String): String {
        val value = url.trim()
        if (value.startsWith("http://") || value.startsWith("https://")) return value
        return endpoint(value)
    }

    private fun isNewer(remote: String, current: String): Boolean {
        val a = versionParts(remote)
        val b = versionParts(current)
        for (index in 0 until maxOf(a.size, b.size)) {
            val x = a.getOrElse(index) { 0 }
            val y = b.getOrElse(index) { 0 }
            if (x != y) return x > y
        }
        return false
    }

    private fun versionParts(version: String): List<Int> =
        version.trim()
            .removePrefix("v")
            .removePrefix("V")
            .substringBefore('-')
            .split('.')
            .map { it.toIntOrNull() ?: 0 }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun formatSize(bytes: Long): String {
        if (bytes <= 0) return ""
        if (bytes < 1024 * 1024) return "${(bytes + 1023) / 1024} KB"
        return String.format("%.1f MB", bytes / 1024.0 / 1024.0)
    }

    private fun dp(value: Int): Int =
        (value * activity.resources.displayMetrics.density).toInt()
}
