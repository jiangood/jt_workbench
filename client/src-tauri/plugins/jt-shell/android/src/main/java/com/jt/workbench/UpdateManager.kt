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
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android 自动检查更新：直接查询 GitHub Releases，下载 APK 并调起系统安装器。
 *
 * <p>不经过工作台后端；GitHub 接口与下载均使用应用直连，下载完成校验 SHA-256。
 * 下载放在 [UpdateService] 前台服务中执行，应用最小化或 Activity 被回收不会中断；
 * 本类只负责检查、确认弹窗、进度展示与安装。</p>
 */
class UpdateManager(
    private val activity: Activity,
    private val currentVersion: String,
    private val updateRepo: String = "jiangood/jt_workbench",
    private val debuggable: Boolean = false
) {

    companion object {
        private const val TAG = "JtUpdate"
        private const val SUCCESS_KEY = "update:last-success"
        private const val ATTEMPT_KEY = "update:last-attempt"
        private const val CHECK_INTERVAL = 15 * 60 * 1000L
        private const val RETRY_INTERVAL = 5 * 60 * 1000L
        private const val GITHUB_API = "https://api.github.com"
    }

    private val prefs = activity.getSharedPreferences(UPDATE_PREFS, Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean(false)
    private var firstResume = true

    @Volatile
    private var foreground = false

    private var pendingInstall: UpdateInfo? = loadPending()
    private var progressDialog: AlertDialog? = null
    private var progressBar: ProgressBar? = null
    private var progressLabel: TextView? = null
    private var permissionDialog: AlertDialog? = null

    private val serviceListener: (UpdateSnapshot) -> Unit = { snapshot ->
        onServiceSnapshot(snapshot)
    }
    private var listenerRegistered = false

    init {
        UpdateService.addListener(serviceListener)
        listenerRegistered = true
    }

    /** 应用回到前台时调用：恢复进行中的下载提示/待安装更新；冷启动必查，失败 5 分钟后重试，正常 15 分钟最多一次 */
    fun onResume() {
        if (debuggable) return
        foreground = true

        val snapshot = UpdateService.currentSnapshot()
        if (snapshot != null && snapshot.status.isActive) {
            showProgressDialog(snapshot)
            return
        }
        if (snapshot != null && (snapshot.status == UpdateStatus.FAILED || snapshot.status == UpdateStatus.CANCELLED)) {
            UpdateService.dismissNotification(activity)
        }
        if (handleReadyUpdate()) return

        val pending = pendingInstall
        if (pending != null) {
            downloadAndInstall(pending)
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

    fun onPause() {
        foreground = false
    }

    /** 手动检查（网页 AndroidApp.checkUpdate 调用） */
    fun checkNow() {
        if (debuggable) return
        val snapshot = UpdateService.currentSnapshot()
        if (snapshot != null && snapshot.status.isActive) {
            showProgressDialog(snapshot)
            return
        }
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
        foreground = false
        if (listenerRegistered) {
            UpdateService.removeListener(serviceListener)
            listenerRegistered = false
        }
        dismissProgressDialog()
        try {
            permissionDialog?.dismiss()
        } catch (_: Exception) {
        }
        permissionDialog = null
        executor.shutdownNow()
    }

    private fun check(manual: Boolean = false) {
        prefs.edit().putLong(ATTEMPT_KEY, System.currentTimeMillis()).apply()
        try {
            val connection = openUpdateConnection(
                "$GITHUB_API/repos/${updateRepo}/releases?per_page=10",
                "application/vnd.github+json",
                "$UPDATE_USER_AGENT_PREFIX/$currentVersion",
                readTimeout = 15_000
            )
            val code = connection.responseCode
            val text = try {
                if (code != 200) {
                    val message = if (code == 403 || code == 429) {
                        "GitHub 接口访问过于频繁，请稍后再试"
                    } else {
                        "GitHub HTTP $code"
                    }
                    Log.w(TAG, "检查更新失败：$message")
                    if (manual) toast("检查更新失败：$message")
                    return
                }
                connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } finally {
                connection.disconnect()
            }
            val releases = JSONArray(text)
            val latest = latestRelease(releases)
            prefs.edit().putLong(SUCCESS_KEY, System.currentTimeMillis()).apply()
            if (latest == null) {
                if (manual) toast("GitHub 上暂时没有可用的 Android 安装包")
                return
            }
            val version = latest.optString("version")
            Log.i(TAG, "检查更新：最新=$version 当前=$currentVersion")
            if (!isNewer(version, currentVersion)) {
                if (manual) toast("当前已是最新版本 $currentVersion")
                return
            }
            val info = UpdateInfo(
                version = version,
                size = latest.optLong("size", 0L),
                sha256 = latest.optString("sha256").trim(),
                notes = latest.optString("notes").trim(),
                downloadUrl = latest.optString("downloadUrl"),
                releaseUrl = latest.optString("releaseUrl").trim(),
            )
            activity.runOnUiThread { showUpdateDialog(info) }
        } catch (e: Exception) {
            Log.w(TAG, "检查更新失败", e)
            if (manual) toast("检查更新失败：${e.message ?: "请检查网络后重试"}")
        }
    }

    /** 从 GitHub Releases 列表中取最新一个带 APK 附件的正式版本 */
    private fun latestRelease(releases: JSONArray): JSONObject? {
        for (index in 0 until releases.length()) {
            val release = releases.optJSONObject(index) ?: continue
            if (release.optBoolean("draft") || release.optBoolean("prerelease")) continue
            val assets = release.optJSONArray("assets") ?: continue
            var apk: JSONObject? = null
            for (assetIndex in 0 until assets.length()) {
                val asset = assets.optJSONObject(assetIndex) ?: continue
                if (asset.optString("name").endsWith(".apk", ignoreCase = true)) {
                    apk = asset
                    break
                }
            }
            if (apk == null) continue
            val tag = release.optString("tag_name").trim()
            val version = tag.removePrefix("v").removePrefix("V").trim()
            if (version.isBlank()) continue
            val digest = apk.optString("digest").trim()
                .removePrefix("sha256:")
            return JSONObject()
                .put("version", version)
                .put("size", apk.optLong("size", 0L))
                .put("sha256", digest)
                .put("notes", release.optString("body"))
                .put("downloadUrl", apk.optString("browser_download_url"))
                .put("releaseUrl", release.optString("html_url"))
        }
        return null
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
                append(formatUpdateSize(info.size))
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

    private fun showInstallPermissionDialog() {
        if (activity.isFinishing || activity.isDestroyed) return
        if (permissionDialog?.isShowing == true) return
        val dialog = AlertDialog.Builder(activity)
            .setTitle("需要安装权限")
            .setMessage("请允许本应用安装未知来源应用，返回后会自动继续更新。")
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
            .setNegativeButton("取消") { _, _ ->
                pendingInstall = null
                savePending(null)
            }
            .create()
        permissionDialog = dialog
        dialog.show()
    }

    private fun downloadAndInstall(info: UpdateInfo) {
        if (debuggable) return
        val active = UpdateService.currentSnapshot()
        if (active != null && active.status.isActive) {
            showProgressDialog(active)
            return
        }
        if (!canInstallPackages()) {
            pendingInstall = info
            savePending(info)
            showInstallPermissionDialog()
            return
        }
        pendingInstall = null
        savePending(null)
        val existing = existingApk(info)
        if (existing != null) {
            installApk(existing)
            return
        }
        UpdateService.start(activity, info)
        showProgressDialog(
            UpdateSnapshot(
                version = info.version,
                status = UpdateStatus.DOWNLOADING,
                total = info.size,
            )
        )
    }

    private fun showProgressDialog(snapshot: UpdateSnapshot) {
        if (activity.isFinishing || activity.isDestroyed) return
        val existingDialog = progressDialog
        if (existingDialog != null && existingDialog.isShowing) {
            updateProgressDialog(snapshot)
            return
        }
        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = snapshot.percent
            setPadding(dp(20), 0, dp(20), dp(8))
        }
        val label = TextView(activity).apply {
            text = progressText(snapshot)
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
            .setNegativeButton("取消") { _, _ -> UpdateService.cancel(activity) }
            .setCancelable(false)
            .create()
        progressDialog = dialog
        progressBar = bar
        progressLabel = label
        dialog.show()
        updateProgressDialog(snapshot)
    }

    private fun updateProgressDialog(snapshot: UpdateSnapshot) {
        val bar = progressBar ?: return
        val label = progressLabel ?: return
        if (snapshot.status == UpdateStatus.VERIFYING) {
            bar.isIndeterminate = true
            label.text = "正在校验 ${snapshot.version} 更新包…"
        } else {
            bar.isIndeterminate = false
            bar.progress = snapshot.percent
            label.text = progressText(snapshot)
        }
    }

    private fun progressText(snapshot: UpdateSnapshot): String = when {
        snapshot.total > 0L -> "正在下载 ${snapshot.version}… ${snapshot.percent}%（${formatUpdateSize(snapshot.downloaded)} / ${formatUpdateSize(snapshot.total)}）"
        snapshot.downloaded > 0L -> "正在下载 ${snapshot.version}… 已下载 ${formatUpdateSize(snapshot.downloaded)}"
        else -> "正在下载 ${snapshot.version}… 准备中"
    }

    private fun dismissProgressDialog() {
        val dialog = progressDialog
        progressDialog = null
        progressBar = null
        progressLabel = null
        try {
            dialog?.dismiss()
        } catch (_: Exception) {
        }
    }

    private fun onServiceSnapshot(snapshot: UpdateSnapshot) {
        if (activity.isFinishing || activity.isDestroyed) return
        when (snapshot.status) {
            UpdateStatus.DOWNLOADING, UpdateStatus.VERIFYING -> {
                showProgressDialog(snapshot)
            }
            UpdateStatus.DONE -> {
                dismissProgressDialog()
                if (foreground) {
                    handleReadyUpdate()
                }
            }
            UpdateStatus.FAILED -> {
                dismissProgressDialog()
                if (foreground) {
                    val message = snapshot.message.ifBlank { "请稍后重试" }
                    Toast.makeText(activity, "下载更新失败：$message", Toast.LENGTH_LONG).show()
                    UpdateService.dismissNotification(activity)
                }
            }
            UpdateStatus.CANCELLED -> {
                dismissProgressDialog()
                UpdateService.dismissNotification(activity)
                if (foreground) {
                    Toast.makeText(activity, "已取消下载更新", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun handleReadyUpdate(): Boolean {
        val ready = UpdateService.readReady(activity) ?: return false
        val file = updateApkFile(activity, ready.version)
        if (!file.isFile || file.length() <= 0L) {
            UpdateService.clearReady(activity)
            UpdateService.dismissNotification(activity)
            return false
        }
        if (!isNewer(ready.version, currentVersion)) {
            UpdateService.clearReady(activity)
            UpdateService.dismissNotification(activity)
            return false
        }
        UpdateService.clearReady(activity)
        UpdateService.dismissNotification(activity)
        downloadAndInstall(ready)
        return true
    }

    private fun existingApk(info: UpdateInfo): File? {
        val file = updateApkFile(activity, info.version)
        if (!file.isFile || file.length() <= 0L) return null
        if (info.sha256.isNotBlank() && !info.sha256.equals(sha256File(file), ignoreCase = true)) {
            file.delete()
            return null
        }
        return file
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

    private fun loadPending(): UpdateInfo? = try {
        val raw = prefs.getString(UPDATE_PENDING_KEY, null)
        if (raw.isNullOrBlank()) null else updateInfoFromJson(JSONObject(raw))
    } catch (e: Exception) {
        Log.w(TAG, "读取待安装更新失败", e)
        null
    }

    private fun savePending(info: UpdateInfo?) {
        val editor = prefs.edit()
        if (info == null) {
            editor.remove(UPDATE_PENDING_KEY)
        } else {
            editor.putString(UPDATE_PENDING_KEY, info.toJson().toString())
        }
        editor.apply()
    }

    private fun dp(value: Int): Int =
        (value * activity.resources.displayMetrics.density).toInt()
}
