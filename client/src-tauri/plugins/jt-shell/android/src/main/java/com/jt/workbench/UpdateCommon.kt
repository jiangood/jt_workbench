package com.jt.workbench

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

internal const val UPDATE_PREFS = "jt_app"
internal const val UPDATE_READY_KEY = "update:ready"
internal const val UPDATE_PENDING_KEY = "update:pending"
internal const val UPDATE_USER_AGENT_PREFIX = "JtWorkbenchAndroid"

data class UpdateInfo(
    val version: String,
    val size: Long,
    val sha256: String,
    val notes: String,
    val downloadUrl: String,
    val releaseUrl: String,
)

enum class UpdateStatus {
    DOWNLOADING,
    VERIFYING,
    DONE,
    FAILED,
    CANCELLED;

    val isActive: Boolean get() = this == DOWNLOADING || this == VERIFYING
}

data class UpdateSnapshot(
    val version: String,
    val status: UpdateStatus,
    val downloaded: Long = 0L,
    val total: Long = 0L,
    val message: String = "",
) {
    val percent: Int
        get() = if (total > 0L) ((downloaded * 100) / total).toInt().coerceIn(0, 100) else 0
}

internal fun sanitizeVersionForFile(version: String): String =
    version.trim().replace(Regex("[^A-Za-z0-9._-]"), "_").trim('.').ifBlank { "update" }

internal fun updateApkFile(context: Context, version: String): File {
    val dir = File(context.filesDir, "update").apply { mkdirs() }
    return File(dir, "jt-workbench-${sanitizeVersionForFile(version)}.apk")
}

/**
 * 打开 URL 并手动跟随重定向；GitHub 下载会跳到 release-assets.githubusercontent.com。
 * 返回的 connection 已完成重定向，调用方负责 disconnect。
 */
internal fun openUpdateConnection(
    url: String,
    accept: String,
    userAgent: String,
    readTimeout: Int = 30_000,
): HttpURLConnection {
    var target = URL(url)
    repeat(6) {
        val connection = target.openConnection() as HttpURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15_000
        connection.readTimeout = readTimeout
        connection.setRequestProperty("User-Agent", userAgent)
        connection.setRequestProperty("Accept", accept)
        val code = connection.responseCode
        if (code in 300..399) {
            val location = connection.getHeaderField("Location")
            connection.disconnect()
            if (location.isNullOrBlank()) throw IOException("重定向缺少 Location")
            target = URL(target, location)
        } else {
            return connection
        }
    }
    throw IOException("重定向次数过多")
}

internal fun sha256File(file: File): String {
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

internal fun formatUpdateSize(bytes: Long): String {
    if (bytes <= 0L) return "0 KB"
    if (bytes < 1024 * 1024) return "${(bytes + 1023) / 1024} KB"
    return String.format("%.1f MB", bytes / 1024.0 / 1024.0)
}

internal fun UpdateInfo.toJson(): JSONObject = JSONObject()
    .put("version", version)
    .put("size", size)
    .put("sha256", sha256)
    .put("notes", notes)
    .put("downloadUrl", downloadUrl)
    .put("releaseUrl", releaseUrl)

internal fun updateInfoFromJson(json: JSONObject): UpdateInfo? {
    val version = json.optString("version").trim()
    if (version.isBlank()) return null
    return UpdateInfo(
        version = version,
        size = json.optLong("size", 0L),
        sha256 = json.optString("sha256").trim(),
        notes = json.optString("notes").trim(),
        downloadUrl = json.optString("downloadUrl").trim(),
        releaseUrl = json.optString("releaseUrl").trim(),
    )
}
