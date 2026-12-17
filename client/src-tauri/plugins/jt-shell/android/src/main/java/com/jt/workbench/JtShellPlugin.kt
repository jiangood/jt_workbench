package com.jt.workbench

import android.app.Activity
import android.content.ComponentName
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.IBinder
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.view.Gravity
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.WebView
import android.widget.Toast
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.Executors

@InvokeArg
class TtsStartArgs {
    var chunks: String? = null
    var title: String? = null
}

@InvokeArg
class TtsRateArgs {
    var rate: String? = null
}

@InvokeArg
class TtsVolumeArgs {
    var volume: String? = null
}

@InvokeArg
class UrlArgs {
    var url: String? = null
}

@InvokeArg
class FingerprintArgs {
    var value: String? = null
}

@InvokeArg
class BlobStartArgs {
    var id: String? = null
    var name: String? = null
    var mime: String? = null
    var size: Long? = null
}

@InvokeArg
class BlobChunkArgs {
    var id: String? = null
    var data: String? = null
}

@InvokeArg
class BlobEndArgs {
    var id: String? = null
}

@TauriPlugin
class JtShellPlugin(private val activity: Activity) : Plugin(activity) {

    companion object {
        private const val PREFS = "jt_app"
        private const val KEY_FINGERPRINT = "fingerprint"
        private const val KEY_NOTIFICATION_ASKED = "notification-asked"
        private const val REQUEST_NOTIFICATIONS = 4102
        private const val UPDATE_REPO = "jiangood/jt_workbench"
    }

    private val prefs by lazy { activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE) }
    private val io = Executors.newSingleThreadExecutor()
    private val blobDownloads = HashMap<String, BlobDownload>()
    private var webView: WebView? = null
    private var fingerprintValue: String = ""
    private var userAgent: String = ""
    private var notificationAsked = false
    private var ttsService: TtsService? = null
    private var ttsBound = false
    private var updateManager: UpdateManager? = null

    private val appVersionName: String by lazy {
        try {
            activity.packageManager.getPackageInfo(activity.packageName, 0).versionName ?: "0.0.0"
        } catch (_: Exception) {
            "0.0.0"
        }
    }

    private val debuggable: Boolean by lazy {
        (activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    }

    private data class BlobDownload(val uri: Uri, val out: OutputStream, val name: String)

    private val ttsConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            ttsService = (service as? TtsService.LocalBinder)?.service()
            ttsService?.listener = object : TtsService.Listener {
                override fun onEvent(event: String, index: Int) = emitTtsEvent(event, index)
            }
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            ttsService = null
        }
    }

    override fun load(webView: WebView) {
        this.webView = webView
        this.userAgent = webView.settings.userAgentString + " JtWorkbenchAndroid/" + appVersionName
        webView.settings.userAgentString = userAgent
        fingerprintValue = prefs.getString(KEY_FINGERPRINT, "").orEmpty()
        notificationAsked = prefs.getBoolean(KEY_NOTIFICATION_ASKED, false)

        try {
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)
        } catch (_: Exception) {
        }

        webView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            if (!url.isNullOrBlank() && !url.startsWith("blob:")) {
                DownloadHelper.enqueue(activity, url, contentDisposition, mimeType, fingerprintValue)
            }
        }

        bindTtsService()
        updateManager = UpdateManager(activity, appVersionName, UPDATE_REPO, debuggable)
    }

    override fun onResume(activity: AppCompatActivity) {
        updateManager?.onResume()
    }

    override fun onPause(activity: AppCompatActivity) {
        updateManager?.onPause()
    }

    override fun onDestroy(activity: AppCompatActivity) {
        updateManager?.close()
        updateManager = null
        if (ttsBound) {
            try {
                activity.unbindService(ttsConnection)
            } catch (_: Exception) {
            }
            ttsBound = false
        }
        io.shutdownNow()
        super.onDestroy(activity)
    }

    private fun bindTtsService() {
        if (ttsBound) return
        ttsBound = activity.bindService(
            Intent(activity, TtsService::class.java),
            ttsConnection,
            Context.BIND_AUTO_CREATE
        )
    }

    private fun emitTtsEvent(event: String, index: Int) {
        val script = if (index >= 0) {
            "window.__jtTtsEvent&&window.__jtTtsEvent('$event',$index)"
        } else {
            "window.__jtTtsEvent&&window.__jtTtsEvent('$event')"
        }
        val view = webView ?: return
        view.post {
            try {
                view.evaluateJavascript(script, null)
            } catch (_: Exception) {
            }
        }
    }

    private fun parseChunks(json: String?): List<String> {
        if (json.isNullOrBlank()) return emptyList()
        return try {
            val array = JSONArray(json)
            buildList {
                for (index in 0 until array.length()) {
                    val text = array.optString(index).trim()
                    if (text.isNotEmpty()) add(text)
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(activity, android.Manifest.permission.POST_NOTIFICATIONS)
            == android.content.pm.PackageManager.PERMISSION_GRANTED
        ) return
        if (notificationAsked) return
        notificationAsked = true
        prefs.edit().putBoolean(KEY_NOTIFICATION_ASKED, true).apply()
        try {
            ActivityCompat.requestPermissions(
                activity,
                arrayOf(android.Manifest.permission.POST_NOTIFICATIONS),
                REQUEST_NOTIFICATIONS
            )
        } catch (_: Exception) {
        }
    }

    private fun toast(message: String) {
        activity.runOnUiThread {
            if (!activity.isFinishing) {
                Toast.makeText(activity, message, Toast.LENGTH_SHORT).show()
            }
        }
    }

    /* ---------------- TTS ---------------- */

    @Command
    fun ttsStart(invoke: Invoke) {
        val args = invoke.parseArgs(TtsStartArgs::class.java)
        val chunks = parseChunks(args.chunks)
        if (chunks.isNotEmpty()) {
            requestNotificationPermission()
            ttsService?.startQueue(chunks, args.title ?: "")
        }
        invoke.resolve()
    }

    @Command
    fun ttsAppend(invoke: Invoke) {
        val args = invoke.parseArgs(TtsStartArgs::class.java)
        val chunks = parseChunks(args.chunks)
        if (chunks.isNotEmpty()) {
            ttsService?.appendQueue(chunks, args.title ?: "")
        }
        invoke.resolve()
    }

    @Command
    fun ttsPause(invoke: Invoke) {
        ttsService?.pause()
        invoke.resolve()
    }

    @Command
    fun ttsResume(invoke: Invoke) {
        ttsService?.resume()
        invoke.resolve()
    }

    @Command
    fun ttsStop(invoke: Invoke) {
        ttsService?.stop()
        invoke.resolve()
    }

    @Command
    fun ttsRate(invoke: Invoke) {
        val args = invoke.parseArgs(TtsRateArgs::class.java)
        args.rate?.toFloatOrNull()?.let { ttsService?.setRate(it) }
        invoke.resolve()
    }

    @Command
    fun ttsVolume(invoke: Invoke) {
        val args = invoke.parseArgs(TtsVolumeArgs::class.java)
        args.volume?.toFloatOrNull()?.let { ttsService?.setVolume(it) }
        invoke.resolve()
    }

    @Command
    fun ttsOpenSettings(invoke: Invoke) {
        for (action in listOf(
            "com.android.settings.TTS_SETTINGS",
            "android.settings.TTS_SETTINGS",
            Settings.ACTION_SETTINGS
        )) {
            try {
                activity.startActivity(Intent(action))
                break
            } catch (_: Exception) {
            }
        }
        invoke.resolve()
    }

    @Command
    fun checkUpdate(invoke: Invoke) {
        updateManager?.checkNow()
        invoke.resolve()
    }

    @Command
    fun notifyFingerprint(invoke: Invoke) {
        val args = invoke.parseArgs(FingerprintArgs::class.java)
        val value = args.value.orEmpty()
        if (value.isNotBlank()) {
            fingerprintValue = value
            prefs.edit().putString(KEY_FINGERPRINT, value).apply()
        }
        invoke.resolve()
    }

    /* ---------------- Blob / URL handling ---------------- */

    @Command
    fun openExternal(invoke: Invoke) {
        val args = invoke.parseArgs(UrlArgs::class.java)
        val url = args.url.orEmpty()
        if (url.isNotBlank()) {
            try {
                activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            } catch (_: Exception) {
                toast("无法打开链接")
            }
        }
        invoke.resolve()
    }

    @Command
    fun downloadUrl(invoke: Invoke) {
        val args = invoke.parseArgs(UrlArgs::class.java)
        val url = args.url.orEmpty()
        if (url.isNotBlank()) {
            DownloadHelper.enqueue(activity, url, null, null, fingerprintValue)
        }
        invoke.resolve()
    }

    @Command
    fun previewFile(invoke: Invoke) {
        val args = invoke.parseArgs(UrlArgs::class.java)
        val url = args.url.orEmpty()
        invoke.resolve()
        if (url.isBlank()) return
        io.execute {
            try {
                val head = openConnection(url, "HEAD")
                val code = head.responseCode
                val mime = head.contentType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
                val disposition = head.getHeaderField("Content-Disposition")
                head.disconnect()
                if (code !in 200..299) {
                    downloadPreview(url, disposition, mime ?: "application/octet-stream")
                    return@execute
                }
                val actualMime = mime ?: "application/octet-stream"
                if (actualMime.startsWith("image/") || actualMime.startsWith("text/")) {
                    activity.runOnUiThread { webView?.loadUrl(url) }
                    return@execute
                }
                downloadPreview(url, disposition, actualMime)
            } catch (e: Exception) {
                toast("打开附件失败：${e.message}")
            }
        }
    }

    private fun downloadPreview(url: String, disposition: String?, mime: String) {
        try {
            val get = openConnection(url, "GET")
            try {
                if (get.responseCode !in 200..299) error("HTTP ${get.responseCode}")
                val actualMime = get.contentType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
                    ?.takeIf { it.isNotBlank() } ?: mime
                val name = resolveFileName(url, disposition, actualMime)
                val dir = File(activity.cacheDir, "preview").apply { mkdirs() }
                val file = File(dir, name)
                get.inputStream.use { input ->
                    FileOutputStream(file).use { output -> input.copyTo(output) }
                }
                activity.runOnUiThread { openLocalFile(file, actualMime) }
            } finally {
                get.disconnect()
            }
        } catch (e: Exception) {
            toast("下载附件失败：${e.message}")
        }
    }

    private fun openLocalFile(file: File, mime: String) {
        val realMime = if (mime == "application/octet-stream") {
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase(Locale.ROOT)) ?: mime
        } else mime
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, realMime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            activity.startActivity(Intent.createChooser(intent, "打开文件"))
        } catch (_: ActivityNotFoundException) {
            toast("没有可打开该文件的应用，已保存到缓存")
        }
    }

    private fun openConnection(url: String, method: String): HttpURLConnection {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.connectTimeout = 15000
        connection.readTimeout = 30000
        connection.instanceFollowRedirects = true
        connection.setRequestProperty("User-Agent", userAgent)
        CookieManager.getInstance().getCookie(url)
            ?.takeIf { it.isNotBlank() }
            ?.let { connection.setRequestProperty("Cookie", it) }
        if (fingerprintValue.isNotBlank()) {
            connection.setRequestProperty("X-Browser-Fingerprint", fingerprintValue)
        }
        return connection
    }

    private fun resolveFileName(url: String, disposition: String?, mime: String): String {
        var name = ""
        if (!disposition.isNullOrBlank()) {
            val encoded = Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE)
                .find(disposition)?.groupValues?.getOrNull(1)
            val plain = Regex("filename=\"?([^\";]+)\"?", RegexOption.IGNORE_CASE)
                .find(disposition)?.groupValues?.getOrNull(1)
            name = when {
                encoded != null -> try {
                    URLDecoder.decode(encoded, "UTF-8")
                } catch (_: Exception) {
                    encoded
                }
                plain != null -> plain
                else -> ""
            }
        }
        if (name.isBlank()) name = Uri.parse(url).lastPathSegment ?: "file"
        name = sanitizeFileName(name)
        if (!name.contains('.')) {
            val extension = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
            if (!extension.isNullOrBlank()) name = "$name.$extension"
        }
        return name
    }

    private fun sanitizeFileName(name: String): String {
        val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").trim().trim('.')
        val limited = if (cleaned.length > 120) cleaned.take(120) else cleaned
        return limited.ifBlank { "download.bin" }
    }

    @Command
    fun blobStart(invoke: Invoke) {
        val args = invoke.parseArgs(BlobStartArgs::class.java)
        val id = args.id.orEmpty()
        val name = sanitizeFileName(args.name ?: "download.bin")
        val mime = args.mime?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        invoke.resolve()
        if (id.isBlank()) return
        io.execute {
            try {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = activity.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: error("无法创建下载文件")
                val out = activity.contentResolver.openOutputStream(uri)
                    ?: error("无法写入下载文件")
                blobDownloads[id] = BlobDownload(uri, out, name)
            } catch (e: Exception) {
                toast("保存失败：${e.message}")
            }
        }
    }

    @Command
    fun blobChunk(invoke: Invoke) {
        val args = invoke.parseArgs(BlobChunkArgs::class.java)
        val id = args.id.orEmpty()
        val data = args.data.orEmpty()
        invoke.resolve()
        if (id.isBlank() || data.isBlank()) return
        io.execute {
            val session = blobDownloads[id] ?: return@execute
            try {
                session.out.write(Base64.decode(data, Base64.DEFAULT))
            } catch (e: Exception) {
                abortBlobDownload(id, e)
            }
        }
    }

    @Command
    fun blobEnd(invoke: Invoke) {
        val args = invoke.parseArgs(BlobEndArgs::class.java)
        val id = args.id.orEmpty()
        invoke.resolve()
        if (id.isBlank()) return
        io.execute {
            val session = blobDownloads.remove(id) ?: return@execute
            try {
                session.out.flush()
                session.out.close()
                val values = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
                activity.contentResolver.update(session.uri, values, null, null)
                toast("已保存到下载：${session.name}")
            } catch (e: Exception) {
                abortBlobDownload(id, e, session)
            }
        }
    }

    private fun abortBlobDownload(
        id: String,
        error: Exception,
        session: BlobDownload? = blobDownloads.remove(id)
    ) {
        try {
            session?.out?.close()
        } catch (_: Exception) {
        }
        if (session != null) {
            try {
                activity.contentResolver.delete(session.uri, null, null)
            } catch (_: Exception) {
            }
        }
        blobDownloads.remove(id)
        toast("保存失败：${error.message}")
    }
}
