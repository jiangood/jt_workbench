package com.jt.workbench

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.util.Locale
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {

    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var progress: ProgressBar
    private lateinit var errorView: LinearLayout
    private lateinit var errorText: TextView

    private val appUri: Uri by lazy { Uri.parse(BuildConfig.APP_URL) }
    private val appOrigin: String by lazy { originOf(appUri) }
    private val appHost: String by lazy { appUri.host?.lowercase(Locale.ROOT).orEmpty() }

    private val prefs by lazy { getSharedPreferences("jt_app", MODE_PRIVATE) }
    private val io = Executors.newSingleThreadExecutor()

    private var userAgent: String = ""
    private var fingerprintValue: String = ""
    private var lastFailedUrl: String? = null
    private var lastBackAt = 0L

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingInjection: String? = null
    private var webViewDestroyed = false

    /** 原生语音合成：WebView 没有 speechSynthesis，朗读走这里 */
    private var tts: TextToSpeech? = null
    @Volatile
    private var ttsReady = false
    private var ttsSeq = 0

    private val blobDownloads = HashMap<String, BlobDownload>()

    private data class BlobDownload(val uri: Uri, val out: OutputStream, val name: String)

    private val fileChooser =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = filePathCallback
            filePathCallback = null
            if (callback == null) {
                return@registerForActivityResult
            }
            if (result.resultCode != Activity.RESULT_OK) {
                callback.onReceiveValue(null)
                return@registerForActivityResult
            }
            val data = result.data
            val uris: Array<Uri>? = when {
                data?.clipData != null -> {
                    val clip = data.clipData!!
                    Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
                }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
            callback.onReceiveValue(uris)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        fingerprintValue = prefs.getString(KEY_FINGERPRINT, "").orEmpty()

        root = FrameLayout(this).apply { setBackgroundColor(Color.WHITE) }
        setupWebView()
        setupProgress()
        setupErrorView()
        root.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        root.addView(progress)
        root.addView(
            errorView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(root)

        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.updatePadding(
                left = bars.left,
                top = bars.top,
                right = bars.right,
                bottom = bars.bottom
            )
            insets
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    val now = System.currentTimeMillis()
                    if (now - lastBackAt < 2000) {
                        finishAfterTransition()
                    } else {
                        lastBackAt = now
                        toast("再按一次返回退出")
                    }
                }
            }
        })

        setupBridge()
        setupTts()

        if (appUri.scheme != "https" || appHost.isBlank()) {
            showError("配置错误", "APP_URL 必须是有效的 https 地址：${BuildConfig.APP_URL}")
        } else {
            webView.loadUrl(BuildConfig.APP_URL)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        webView = WebView(this).apply {
            setBackgroundColor(Color.WHITE)
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER
        }

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.allowFileAccessFromFileURLs = false
        settings.allowUniversalAccessFromFileURLs = false
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.setSupportMultipleWindows(false)
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.loadWithOverviewMode = false
        settings.useWideViewPort = true
        settings.mediaPlaybackRequiresUserGesture = true
        settings.safeBrowsingEnabled = true
        settings.setGeolocationEnabled(false)
        userAgent = settings.userAgentString + " JtWorkbenchAndroid/" + BuildConfig.VERSION_NAME
        settings.userAgentString = userAgent

        // 原生语音合成桥：前端 speech.js 检测到 window.AndroidTTS 后优先使用
        webView.addJavascriptInterface(TtsJsBridge(), "AndroidTTS")

        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(settings, false)
        }

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                if (request == null) return false
                if (!request.isForMainFrame) return false
                return handleUrl(request.url)
            }

            @Suppress("DEPRECATION")
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                if (url.isNullOrBlank()) return false
                return handleUrl(Uri.parse(url))
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                errorView.visibility = View.GONE
                progress.progress = 0
                progress.visibility = View.VISIBLE
                pendingInjection?.let { webView.evaluateJavascript(it, null) }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                progress.visibility = View.GONE
                errorView.visibility = View.GONE
                syncFingerprint()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (request?.isForMainFrame != true) return
                lastFailedUrl = request.url?.toString()
                showError(
                    "页面加载失败",
                    buildString {
                        append(error?.description ?: "网络错误")
                        append("（")
                        append(error?.errorCode ?: -1)
                        append("）")
                        lastFailedUrl?.let {
                            append("\n")
                            append(it)
                        }
                    }
                )
            }

            override fun onReceivedSslError(
                view: WebView?,
                handler: SslErrorHandler?,
                error: SslError?
            ) {
                handler?.cancel()
                showError("安全连接失败", "证书校验未通过：${error?.primaryError ?: "unknown"}")
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?
            ): Boolean {
                try {
                    (view?.parent as? ViewGroup)?.removeView(view)
                    if (!webViewDestroyed) {
                        webViewDestroyed = true
                        view?.destroy()
                    }
                } catch (_: Exception) {
                }
                toast("页面进程异常，正在恢复")
                recreate()
                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onShowFileChooser(
                webView: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
            ): Boolean {
                if (callback == null) return false
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback

                val accepts = params?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
                val mimes = accepts.filter { it.contains("/") }
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = mimes.firstOrNull() ?: "*/*"
                    if (mimes.isNotEmpty()) {
                        putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
                    }
                    putExtra(
                        Intent.EXTRA_ALLOW_MULTIPLE,
                        params?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                    )
                }
                return try {
                    fileChooser.launch(intent)
                    true
                } catch (_: ActivityNotFoundException) {
                    filePathCallback = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                request?.deny()
            }
        }

        webView.setDownloadListener(DownloadListener { url, userAgentValue, contentDisposition, mimeType, _ ->
            if (url.isNullOrBlank() || url.startsWith("blob:")) return@DownloadListener
            DownloadHelper.enqueue(
                context = this,
                url = url,
                contentDisposition = contentDisposition,
                mimeType = mimeType,
                fingerprint = fingerprintValue
            )
        })
    }

    private fun setupProgress() {
        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            visibility = View.GONE
            progressTintList = ColorStateList.valueOf(Color.parseColor("#1677FF"))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(3),
                Gravity.TOP
            )
        }
    }

    private fun setupErrorView() {
        errorText = TextView(this).apply {
            textSize = 14f
            gravity = Gravity.CENTER
            setTextColor(Color.DKGRAY)
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }
        val retry = Button(this).apply {
            text = "重试"
            setOnClickListener {
                errorView.visibility = View.GONE
                val target = lastFailedUrl ?: BuildConfig.APP_URL
                webView.loadUrl(target)
            }
        }
        val exit = Button(this).apply {
            text = "退出"
            setOnClickListener { finishAfterTransition() }
        }
        errorView = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.WHITE)
            visibility = View.GONE
            isClickable = true
            addView(
                errorText,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                )
            )
            addView(
                retry,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = dp(16) }
            )
            addView(
                exit,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { topMargin = dp(8) }
            )
        }
    }

    private fun setupBridge() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            pendingInjection = loadInjectionScript()
            return
        }

        WebViewCompat.addWebMessageListener(
            webView,
            "JTApp",
            setOf(appOrigin)
        ) { _, message, _, isMainFrame, _ ->
            if (isMainFrame) {
                handleBridgeMessage(message.data ?: "")
            }
        }

        val script = loadInjectionScript()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(webView, script, setOf(appOrigin))
        } else {
            pendingInjection = script
        }
    }

    private fun loadInjectionScript(): String =
        assets.open("download_bridge.js").bufferedReader(Charsets.UTF_8).use { it.readText() }

    /* ---------------- 原生语音合成（朗读） ---------------- */

    private fun setupTts() {
        if (tts != null) return
        tts = TextToSpeech(this) { status ->
            val engine = tts
            if (status != TextToSpeech.SUCCESS || engine == null) {
                ttsReady = false
                emitTtsEvent("unsupported")
                return@TextToSpeech
            }
            val language = try {
                engine.setLanguage(Locale.SIMPLIFIED_CHINESE)
            } catch (_: Exception) {
                TextToSpeech.LANG_NOT_SUPPORTED
            }
            // 没有中文语音包时直接交给前端降级（在线合成），避免用英文音色读中文
            if (language == TextToSpeech.LANG_MISSING_DATA || language == TextToSpeech.LANG_NOT_SUPPORTED) {
                ttsReady = false
                emitTtsEvent("unsupported")
                return@TextToSpeech
            }
            engine.setSpeechRate(1.0f)
            engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    emitTtsEvent("start")
                }

                override fun onDone(utteranceId: String?) {
                    emitTtsEvent("done")
                }

                @Deprecated("Deprecated in Java")
                override fun onError(utteranceId: String?) {
                    emitTtsEvent("error")
                }

                override fun onError(utteranceId: String?, errorCode: Int) {
                    emitTtsEvent("error")
                }

                override fun onStop(utteranceId: String?, interrupted: Boolean) {
                    emitTtsEvent("stop")
                }
            })
            ttsReady = true
            emitTtsEvent("ready")
        }
    }

    private fun emitTtsEvent(event: String) {
        webView.post {
            if (webViewDestroyed) return@post
            try {
                webView.evaluateJavascript(
                    "window.__jtTtsEvent&&window.__jtTtsEvent('$event')",
                    null
                )
            } catch (_: Exception) {
            }
        }
    }

    /** 暴露给网页的朗读接口，方法来自 JavaBridge 线程，统一切回主线程执行 */
    inner class TtsJsBridge {
        @JavascriptInterface
        fun isReady(): Boolean = ttsReady

        @JavascriptInterface
        fun speak(text: String) {
            runOnUiThread {
                val engine = tts
                if (!ttsReady || engine == null || text.isBlank()) {
                    emitTtsEvent("error")
                    return@runOnUiThread
                }
                ttsSeq += 1
                val result = engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "jt-$ttsSeq")
                if (result != TextToSpeech.SUCCESS) {
                    emitTtsEvent("error")
                }
            }
        }

        @JavascriptInterface
        fun stop() {
            runOnUiThread {
                try {
                    tts?.stop()
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun setRate(rate: Float) {
            runOnUiThread {
                try {
                    tts?.setSpeechRate(rate.coerceIn(0.5f, 2.0f))
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun handleBridgeMessage(raw: String) {
        val obj = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        }
        when (obj.optString("type")) {
            "fingerprint" -> {
                val value = obj.optString("value")
                if (value.isNotBlank()) {
                    fingerprintValue = value
                    prefs.edit().putString(KEY_FINGERPRINT, value).apply()
                }
            }
            "toast" -> toast(obj.optString("message"))
            "download-start" -> startBlobDownload(obj)
            "download-chunk" -> writeBlobChunk(obj)
            "download-end" -> finishBlobDownload(obj)
        }
    }

    private fun startBlobDownload(obj: JSONObject) {
        val id = obj.optString("id")
        if (id.isBlank()) return
        val name = sanitizeFileName(obj.optString("name", "download.bin"))
        val mime = obj.optString("mime", "application/octet-stream")
            .ifBlank { "application/octet-stream" }
        io.execute {
            try {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime)
                    put(
                        MediaStore.MediaColumns.RELATIVE_PATH,
                        Environment.DIRECTORY_DOWNLOADS
                    )
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    values
                ) ?: error("无法创建下载文件")
                val out = contentResolver.openOutputStream(uri)
                    ?: error("无法写入下载文件")
                blobDownloads[id] = BlobDownload(uri, out, name)
            } catch (e: Exception) {
                toastOnUi("保存失败：${e.message}")
            }
        }
    }

    private fun writeBlobChunk(obj: JSONObject) {
        val id = obj.optString("id")
        val data = obj.optString("data")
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

    private fun finishBlobDownload(obj: JSONObject) {
        val id = obj.optString("id")
        if (id.isBlank()) return
        io.execute {
            val session = blobDownloads.remove(id) ?: return@execute
            try {
                session.out.flush()
                session.out.close()
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                contentResolver.update(session.uri, values, null, null)
                toastOnUi("已保存到下载：${session.name}")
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
                contentResolver.delete(session.uri, null, null)
            } catch (_: Exception) {
            }
        }
        blobDownloads.remove(id)
        toastOnUi("保存失败：${error.message}")
    }

    private fun handleUrl(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return true
        if (scheme == "http" || scheme == "https") {
            if (isAppHost(uri)) {
                if (scheme == "http" && appUri.scheme == "https") {
                    webView.loadUrl(uri.buildUpon().scheme("https").build().toString())
                    return true
                }
                if (uri.path?.startsWith("/file/") == true) {
                    previewFile(uri.toString())
                    return true
                }
                return false
            }
            openExternal(uri)
            return true
        }
        if (scheme == "javascript" || scheme == "about" || scheme == "data" || scheme == "blob") {
            return false
        }
        if (scheme == "file" || scheme == "content") {
            return true
        }
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
            true
        } catch (_: Exception) {
            toast("无法打开链接")
            true
        }
    }

    private fun isAppHost(uri: Uri): Boolean =
        uri.host?.lowercase(Locale.ROOT) == appHost

    private fun openExternal(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            toast("无法打开链接")
        }
    }

    private fun previewFile(url: String) {
        io.execute {
            try {
                val head = openConnection(url, "HEAD")
                val code = head.responseCode
                val mime = head.contentType?.substringBefore(';')?.trim()
                    ?.lowercase(Locale.ROOT)
                val disposition = head.getHeaderField("Content-Disposition")
                head.disconnect()

                if (code !in 200..299) {
                    downloadPreview(url, disposition, mime ?: "application/octet-stream")
                    return@execute
                }
                val actualMime = mime ?: "application/octet-stream"
                if (actualMime.startsWith("image/") || actualMime.startsWith("text/")) {
                    runOnUiThread { webView.loadUrl(url) }
                    return@execute
                }
                downloadPreview(url, disposition, actualMime)
            } catch (e: Exception) {
                toastOnUi("打开附件失败：${e.message}")
            }
        }
    }

    private fun downloadPreview(url: String, disposition: String?, mime: String) {
        try {
            val get = openConnection(url, "GET")
            try {
                if (get.responseCode !in 200..299) {
                    error("HTTP ${get.responseCode}")
                }
                val actualMime = get.contentType?.substringBefore(';')?.trim()
                    ?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() } ?: mime
                val name = resolveFileName(url, disposition, actualMime)
                val dir = File(cacheDir, "preview").apply { mkdirs() }
                val file = File(dir, name)
                get.inputStream.use { input ->
                    FileOutputStream(file).use { output -> input.copyTo(output) }
                }
                runOnUiThread { openLocalFile(file, actualMime) }
            } finally {
                get.disconnect()
            }
        } catch (e: Exception) {
            toastOnUi("下载附件失败：${e.message}")
        }
    }

    private fun openLocalFile(file: File, mime: String) {
        val realMime = if (mime == "application/octet-stream") {
            android.webkit.MimeTypeMap.getSingleton()
                .getMimeTypeFromExtension(file.extension.lowercase(Locale.ROOT))
                ?: mime
        } else {
            mime
        }
        val uri = FileProvider.getUriForFile(
            this,
            "$packageName.fileprovider",
            file
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, realMime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            startActivity(Intent.createChooser(intent, "打开文件"))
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
        if (name.isBlank()) {
            name = Uri.parse(url).lastPathSegment ?: "file"
        }
        name = sanitizeFileName(name)
        if (!name.contains('.')) {
            val extension = android.webkit.MimeTypeMap.getSingleton()
                .getExtensionFromMimeType(mime)
            if (!extension.isNullOrBlank()) {
                name = "$name.$extension"
            }
        }
        return name
    }

    private fun sanitizeFileName(name: String): String {
        val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_")
            .trim()
            .trim('.')
        val limited = if (cleaned.length > 120) cleaned.take(120) else cleaned
        return limited.ifBlank { "download.bin" }
    }

    private fun syncFingerprint() {
        webView.evaluateJavascript(
            "(function(){try{return localStorage.getItem('oa-browser-fingerprint')||''}catch(e){return ''}})()"
        ) { value ->
            val fp = try {
                JSONTokener(value).nextValue() as? String
            } catch (_: Exception) {
                null
            }
            if (!fp.isNullOrBlank()) {
                fingerprintValue = fp
                prefs.edit().putString(KEY_FINGERPRINT, fp).apply()
            }
        }
    }

    private fun showError(title: String, detail: String) {
        runOnUiThread {
            errorText.text = "$title\n$detail"
            errorView.visibility = View.VISIBLE
            progress.visibility = View.GONE
        }
    }

    private fun toast(message: String) {
        if (message.isBlank()) return
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }

    private fun toastOnUi(message: String) {
        runOnUiThread { toast(message) }
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    override fun onPause() {
        if (!webViewDestroyed) {
            webView.onPause()
        }
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (!webViewDestroyed) {
            webView.onResume()
        }
    }

    override fun onDestroy() {
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        ttsReady = false
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Exception) {
        }
        tts = null
        io.shutdownNow()
        if (!webViewDestroyed) {
            webViewDestroyed = true
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.destroy()
        }
        super.onDestroy()
    }

    private fun originOf(uri: Uri): String {
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: "https"
        val host = uri.host?.lowercase(Locale.ROOT) ?: return "https://localhost"
        val port = uri.port
        val defaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
        return if (port == -1 || defaultPort) "$scheme://$host" else "$scheme://$host:$port"
    }

    companion object {
        private const val KEY_FINGERPRINT = "fingerprint"
    }
}
