package com.jt.workbench.data

import android.util.Base64
import com.jt.workbench.BuildConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min

class ApiException(message: String, val code: Int = 500) : Exception(message)
class UnauthorizedException : Exception("登录已过期，请重新登录")

object PasswordCodec {
    /** 与后端 open_admin.core.utils.encode_web_password 保持一致。 */
    fun encode(plain: String, base64: (ByteArray) -> String = { Base64.encodeToString(it, Base64.NO_WRAP) }): String {
        val codePoints = plain.codePoints().toArray()
        val bytes = ByteArray(codePoints.size) { i -> ((codePoints[i] + i + 2) and 0xFF).toByte() }
        return base64(bytes)
    }
}

class JtApi(
    private val tokenStore: TokenStore,
    val baseUrl: String = BuildConfig.API_BASE.trimEnd('/'),
) {
    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private val apiHost = baseUrl.toHttpUrl().host.lowercase()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(120, TimeUnit.SECONDS)
        .addInterceptor { chain ->
            val builder = chain.request().newBuilder()
                .header("User-Agent", "JtWorkbench-Android/${BuildConfig.VERSION_NAME}")
            val token = tokenStore.get()
            if (!token.isNullOrBlank() && chain.request().url.host.equals(apiHost, ignoreCase = true)) {
                builder.header("Cookie", "JSESSIONID=$token")
            }
            chain.proceed(builder.build())
        }
        .build()

    // 大文件分片/代理上传使用更长的超时；拦截器只对 API 主机附带会话 Cookie，S3 预签名地址不会泄露 Cookie。
    private val uploadClient: OkHttpClient = client.newBuilder()
        .readTimeout(30, TimeUnit.MINUTES)
        .writeTimeout(30, TimeUnit.MINUTES)
        .build()

    // 客户端直连百度网盘（上传域名/dlink）使用独立客户端：不带工作台 Cookie 与默认 UA。
    private val baiduClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.MINUTES)
        .writeTimeout(30, TimeUnit.MINUTES)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    fun imageClient(): OkHttpClient = client

    private fun url(path: String, query: Map<String, String?> = emptyMap()): okhttp3.HttpUrl {
        val builder = "$baseUrl/api/${path.trimStart('/')}".toHttpUrl().newBuilder()
        query.forEach { (key, value) -> if (value != null) builder.addQueryParameter(key, value) }
        return builder.build()
    }

    private fun execute(request: Request, httpClient: OkHttpClient = client): JSONObject = runCatching {
        httpClient.newCall(request).execute().use { response ->
            val raw = response.body?.string().orEmpty()
            if (response.code == 401) throw UnauthorizedException()
            val json = runCatching { JSONObject(raw) }.getOrElse {
                throw ApiException("服务器返回异常（HTTP ${response.code}）")
            }
            if (!json.optBoolean("success", false)) {
                val code = json.optInt("code", 500)
                val message = json.optString("message").ifBlank { "请求失败（$code）" }
                if (code == 401 || response.code == 401) throw UnauthorizedException()
                throw ApiException(message, code)
            }
            json
        }
    }.getOrElse { e ->
        when (e) {
            is UnauthorizedException, is ApiException -> throw e
            else -> throw ApiException(e.message ?: "网络请求失败")
        }
    }

    private suspend fun getJson(path: String, query: Map<String, String?> = emptyMap()): JSONObject =
        withContext(Dispatchers.IO) {
            execute(Request.Builder().url(url(path, query)).get().build())
        }

    private suspend fun postJson(path: String, body: Any = JSONObject(), query: Map<String, String?> = emptyMap()): JSONObject =
        withContext(Dispatchers.IO) {
            val payload = when (body) {
                is JSONObject -> body.toString()
                is JSONArray -> body.toString()
                else -> body.toString()
            }
            execute(
                Request.Builder()
                    .url(url(path, query))
                    .post(payload.toRequestBody(jsonType))
                    .build()
            )
        }

    /** 登录并持久化 remember-me 会话令牌（180 天滑动续期）。 */
    suspend fun login(username: String, password: String): UserInfo = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("username", username.trim())
            .put("password", PasswordCodec.encode(password))
            .toString()
        val request = Request.Builder()
            .url(url("auth/login", mapOf("rememberMe" to "true")))
            .post(body.toRequestBody(jsonType))
            .build()
        client.newCall(request).execute().use { response ->
            val raw = response.body?.string().orEmpty()
            val json = runCatching { JSONObject(raw) }.getOrNull()
                ?: throw ApiException("服务器返回异常（HTTP ${response.code}）")
            if (!json.optBoolean("success", false)) {
                throw ApiException(json.optString("message").ifBlank { "登录失败" }, json.optInt("code", 500))
            }
            val cookieHeaders = response.headers("Set-Cookie")
            val token = cookieHeaders.asSequence()
                .mapNotNull { header ->
                    val prefix = "JSESSIONID="
                    val start = header.indexOf(prefix, ignoreCase = true)
                    if (start < 0) null else header.substring(start + prefix.length).substringBefore(';').trim()
                }
                .firstOrNull { it.isNotEmpty() }
                ?: throw ApiException("登录响应缺少会话 Cookie")
            tokenStore.save(token)
        }
        loginInfo()
    }

    suspend fun loginInfo(): UserInfo {
        val data = getJson("public/login-info").optJSONObject("data") ?: throw UnauthorizedException()
        val info = data.optJSONObject("loginInfo") ?: data
        val permissionArray = info.optJSONArray("permissions")
        val permissions = if (permissionArray != null) {
            (0 until permissionArray.length()).mapNotNull { i ->
                permissionArray.optString(i).trim().takeIf { it.isNotEmpty() }
            }
        } else {
            emptyList()
        }
        return UserInfo(
            id = info.optString("id"),
            name = info.optString("name").ifBlank { info.optString("account") },
            account = info.optString("account"),
            permissions = permissions,
        )
    }

    suspend fun logout() {
        runCatching { postJson("auth/logout", JSONObject()) }
        withContext(Dispatchers.IO) { tokenStore.clear() }
    }

    // ---------------- Notes ----------------

    suspend fun noteFolders(): List<NoteFolder> {
        val arr = getJson("note/folders").optJSONArray("data") ?: JSONArray()
        return (0 until arr.length()).map { i ->
            val item = arr.getJSONObject(i)
            NoteFolder(item.optString("id"), item.optString("name").ifBlank { "未命名文件夹" })
        }
    }

    suspend fun notesPage(
        trash: Boolean = false,
        starred: Boolean = false,
        keyword: String? = null,
        folderId: String? = null,
    ): List<NoteItem> {
        val query = mutableMapOf(
            "page" to "1",
            "size" to "100",
            "sort" to "updateTime,desc",
        )
        if (trash) query["trash"] = "true"
        if (starred) query["starred"] = "true"
        if (!folderId.isNullOrBlank()) query["folderId"] = folderId
        val body = JSONObject()
        if (!keyword.isNullOrBlank()) body.put("keyword", keyword.trim())
        val data = postJson("note/page", body, query).optJSONObject("data")
        return parseNotes(data?.optJSONArray("content"))
    }

    private fun parseNotes(arr: JSONArray?): List<NoteItem> {
        if (arr == null) return emptyList()
        return (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            NoteItem(
                id = o.optString("id"),
                title = o.optString("title").ifBlank { "无标题笔记" },
                content = if (o.isNull("content")) null else o.optString("content"),
                folderId = if (o.isNull("folderId")) null else o.optString("folderId"),
                folderName = if (o.isNull("folderName")) null else o.optString("folderName"),
                encrypted = o.optBoolean("encrypted", false),
                starred = o.optBoolean("starred", false),
                deletedAt = if (o.isNull("deletedAt")) null else o.optString("deletedAt"),
                updateTime = if (o.isNull("updateTime")) null else o.optString("updateTime"),
                createTime = if (o.isNull("createTime")) null else o.optString("createTime"),
                attachments = parseAttachments(o.optJSONArray("attachmentFiles")),
            )
        }
    }

    suspend fun createFolder(name: String) {
        postJson("note/folders", JSONObject().put("name", name.trim()))
    }

    suspend fun updateFolder(id: String, name: String) {
        postJson("note/folders/update", JSONObject().put("id", id).put("name", name.trim()))
    }

    suspend fun deleteFolder(id: String) {
        withContext(Dispatchers.IO) {
            execute(Request.Builder().url(url("note/folders/$id")).delete().build())
        }
    }

    private fun parseAttachments(arr: JSONArray?): List<Attachment> {
        if (arr == null) return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val objectName = o.optString("objectName").trim()
            if (objectName.isEmpty()) return@mapNotNull null
            Attachment(
                objectName = objectName,
                name = o.optString("name").ifBlank { objectName.substringAfterLast('/') },
                size = if (o.isNull("size")) null else o.optLong("size"),
            )
        }
    }

    suspend fun noteInfo(id: String): NoteItem? {
        val data = getJson("note/info/$id").optJSONObject("data") ?: return null
        return parseNotes(JSONArray().put(data)).firstOrNull()
    }

    suspend fun saveNote(
        id: String?,
        title: String,
        content: String,
        folderId: String? = null,
        encrypted: Boolean = false,
        password: String? = null,
    ): NoteItem {
        val body = JSONObject()
            .put("title", title.trim())
            .put("content", content)
            .put("folderId", folderId ?: JSONObject.NULL)
            .put("encrypted", encrypted)
        if (!password.isNullOrBlank()) body.put("password", password)
        val path = if (id.isNullOrBlank()) "note/create" else "note/update"
        if (!id.isNullOrBlank()) body.put("id", id)
        val data = postJson(path, body).optJSONObject("data")
            ?: throw ApiException("保存笔记失败")
        return parseNotes(JSONArray().put(data)).first()
    }

    suspend fun unlockNote(id: String, password: String): NoteItem? {
        val body = JSONObject().put("id", id).put("password", password)
        val data = postJson("note/unlock", body).optJSONObject("data") ?: return null
        return parseNotes(JSONArray().put(data)).firstOrNull()
    }

    suspend fun deleteNote(id: String) { postJson("note/delete", JSONObject().put("id", id)) }
    suspend fun restoreNote(id: String) { postJson("note/restore", JSONObject().put("id", id)) }
    suspend fun purgeNote(id: String) { postJson("note/purge", JSONObject().put("id", id)) }
    suspend fun starNote(id: String, starred: Boolean) {
        postJson("note/star", JSONObject().put("id", id).put("starred", starred))
    }

    // ---------------- Reminders ----------------

    suspend fun remindersPage(): List<ReminderItem> {
        val body = JSONObject()
        val data = postJson("reminder/page", body, mapOf("page" to "1", "size" to "200")).optJSONObject("data")
        val arr = data?.optJSONArray("content") ?: return emptyList()
        return (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            ReminderItem(
                id = o.optString("id"),
                title = o.optString("title").ifBlank { "未命名提醒" },
                description = if (o.isNull("description")) null else o.optString("description"),
                type = if (o.isNull("type")) null else o.optString("type"),
                lunar = o.optBoolean("lunar", false),
                lunarMonth = if (o.isNull("lunarMonth")) null else o.optInt("lunarMonth"),
                lunarDay = if (o.isNull("lunarDay")) null else o.optInt("lunarDay"),
                lunarLeap = o.optBoolean("lunarLeap", false),
                eventDate = if (o.isNull("eventDate")) null else o.optString("eventDate"),
                remindOffsets = if (o.isNull("remindOffsets")) null else o.optInt("remindOffsets"),
                remindOffsetsJson = if (o.isNull("remindOffsetsJson")) null else o.optString("remindOffsetsJson"),
                remindAt = if (o.isNull("remindAt")) null else o.optString("remindAt"),
                enabled = o.optBoolean("enabled", true),
                status = if (o.isNull("status")) null else o.optString("status"),
                countdownDays = if (o.isNull("countdownDays")) null else o.optInt("countdownDays"),
                nextOccurrenceDate = if (o.isNull("nextOccurrenceDate")) null else o.optString("nextOccurrenceDate"),
                lastError = if (o.isNull("lastError")) null else o.optString("lastError"),
            )
        }
    }

    suspend fun saveReminder(payload: JSONObject) {
        postJson("reminder/save", payload)
    }

    suspend fun toggleReminder(id: String, enabled: Boolean) {
        postJson("reminder/toggle", JSONObject().put("id", id).put("enabled", enabled))
    }

    suspend fun deleteReminder(id: String) {
        postJson("reminder/delete", JSONObject().put("id", id))
    }

    // ---------------- Books ----------------

    suspend fun booksPage(keyword: String? = null): List<BookItem> {
        val query = mutableMapOf(
            "page" to "1",
            "size" to "100",
            "order" to "recent",
        )
        if (!keyword.isNullOrBlank()) query["keyword"] = keyword.trim()
        val data = postJson("book/page", JSONObject(), query).optJSONObject("data")
        val arr = data?.optJSONArray("content") ?: return emptyList()
        return (0 until arr.length()).map { i -> parseBook(arr.getJSONObject(i)) }
    }

    suspend fun uploadBook(fileName: String, bytes: ByteArray): BookItem = withContext(Dispatchers.IO) {
        // 保留中文文件名（书名取文件名），仅清理引号与换行
        val safeName = fileName.trim().replace("\r", "").replace("\n", "").replace("\"", "_")
            .let {
                if (it.endsWith(".epub", ignoreCase = true) || it.endsWith(".pdf", ignoreCase = true)) it else "$it.epub"
            }
        val mime = if (safeName.endsWith(".pdf", ignoreCase = true)) "application/pdf" else "application/epub+zip"
        val part = MultipartBody.Part.createFormData(
            "file",
            safeName,
            bytes.toRequestBody(mime.toMediaType()),
        )
        val request = Request.Builder()
            .url(url("book/upload"))
            .post(MultipartBody.Builder().setType(MultipartBody.FORM).addPart(part).build())
            .build()
        val data = execute(request).optJSONObject("data") ?: throw ApiException("上传失败")
        val books = parseBook(data)
        books
    }

    private fun parseBook(o: JSONObject): BookItem = BookItem(
        id = o.optString("id"),
        title = o.optString("title").ifBlank { "未命名书籍" },
        author = if (o.isNull("author")) null else o.optString("author"),
        status = if (o.isNull("status")) null else o.optString("status"),
        progress = o.optInt("progress", 0),
        category = if (o.isNull("category")) null else o.optString("category"),
        coverUrl = if (o.isNull("coverUrl")) null else o.optString("coverUrl"),
        format = if (o.isNull("format")) null else o.optString("format").ifBlank { null },
        filename = if (o.isNull("filename")) null else o.optString("filename"),
        size = if (o.isNull("size")) null else o.optLong("size"),
        lastReadAt = if (o.isNull("lastReadAt")) null else o.optLong("lastReadAt"),
        updateTime = if (o.isNull("updateTime")) null else o.optString("updateTime"),
        version = if (o.isNull("version")) null else o.optString("version").ifBlank { null },
    )

    /** 流式下载整本 EPUB 到本地临时文件，返回服务端版本标识用于离线缓存失效判断。 */
    suspend fun downloadBookToFile(
        bookId: String,
        target: File,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): BookDownloadResult = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url("book/file/$bookId")).get().build()
        try {
            client.newCall(request).execute().use { response ->
                if (response.code == 401) throw UnauthorizedException()
                if (!response.isSuccessful) throw ApiException("下载书籍失败（HTTP ${response.code}）")
                val body = response.body ?: throw ApiException("下载书籍失败")
                val total = body.contentLength().takeIf { it > 0 }
                val version = response.header("X-Book-Version")?.trim()?.takeIf { it.isNotEmpty() }
                    ?: response.header("ETag")?.trim('"')?.trim()?.takeIf { it.isNotEmpty() }
                target.parentFile?.mkdirs()
                var received = 0L
                var lastReport = 0L
                fun report(force: Boolean) {
                    val now = System.currentTimeMillis()
                    if (!force && now - lastReport < 100) return
                    lastReport = now
                    onProgress?.invoke(received, total)
                }
                report(true)
                body.byteStream().use { input ->
                    target.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            received += read
                            report(false)
                        }
                    }
                }
                report(true)
                BookDownloadResult(version = version, size = received)
            }
        } catch (e: CancellationException) {
            runCatching { target.delete() }
            throw e
        } catch (e: UnauthorizedException) {
            runCatching { target.delete() }
            throw e
        } catch (e: ApiException) {
            runCatching { target.delete() }
            throw e
        } catch (e: Throwable) {
            runCatching { target.delete() }
            throw ApiException(e.message ?: "下载书籍失败")
        }
    }

    suspend fun saveBookProgress(bookId: String, progress: Int) {
        runCatching { postJson("book/progress/$bookId", JSONObject().put("progress", progress.coerceIn(0, 100))) }
    }

    suspend fun markBookReading(bookId: String) {
        runCatching { postJson("book/reading/$bookId", JSONObject()) }
    }

    // ---------------- Music ----------------

    suspend fun musicPage(keyword: String? = null): List<MusicItem> {
        val query = mutableMapOf(
            "page" to "1",
            "size" to "200",
            "order" to "recent",
        )
        val body = JSONObject()
        if (!keyword.isNullOrBlank()) body.put("keyword", keyword.trim())
        val data = postJson("music/page", body, query).optJSONObject("data")
        val arr = data?.optJSONArray("content") ?: return emptyList()
        return (0 until arr.length()).map { i -> parseMusic(arr.getJSONObject(i)) }
    }

    /** 在线播放流地址（服务端支持 HTTP Range，无需先下载完整音频）。 */
    fun musicStreamUrl(musicId: String): String = url("music/stream/$musicId").toString()

    /** ExoPlayer 请求在线音频流时附带的登录态与请求头（仅用于工作台 API 主机）。 */
    fun musicStreamHeaders(): Map<String, String> {
        val headers = linkedMapOf(
            "User-Agent" to "JtWorkbench-Android/${BuildConfig.VERSION_NAME}",
            "Accept-Encoding" to "identity",
        )
        tokenStore.get()?.takeIf { it.isNotBlank() }?.let { headers["Cookie"] = "JSESSIONID=$it" }
        return headers
    }

    /**
     * 获取音乐数据面所需的百度网盘短期 access_token 与应用目录。
     * 这是音乐功能唯一调用的工作台接口；阻塞调用，请在 IO 线程使用。
     */
    fun baiduMusicTicketSync(force: Boolean = false): BaiduMusicTicket {
        val query = if (force) mapOf("force" to "true") else emptyMap()
        val request = Request.Builder()
            .url(url("music/baidu/token", query))
            .post(JSONObject().toString().toRequestBody(jsonType))
            .build()
        val data = execute(request).optJSONObject("data")
            ?: throw ApiException("获取百度网盘令牌失败")
        if (!data.optBoolean("supported", false)) {
            throw ApiException("当前存储后端不支持百度网盘音乐")
        }
        val accessToken = data.optString("accessToken").trim()
        if (accessToken.isEmpty()) throw ApiException("百度网盘未返回有效令牌")
        val rootPath = data.optString("rootPath").trim().trimEnd('/')
        if (rootPath.isEmpty()) throw ApiException("百度网盘未返回应用目录")
        val expiresAt = if (data.isNull("expiresAt")) {
            null
        } else {
            data.optLong("expiresAt").takeIf { it > 0L }
        }
        val appName = data.optString("appName").trim().takeIf { it.isNotEmpty() }
        return BaiduMusicTicket(
            accessToken = accessToken,
            rootPath = rootPath,
            appName = appName,
            expiresAt = expiresAt,
        )
    }

    private fun parseMusic(o: JSONObject): MusicItem = MusicItem(
        id = o.optString("id"),
        title = o.optString("title").ifBlank { "未命名音乐" },
        artist = if (o.isNull("artist")) null else o.optString("artist").ifBlank { null },
        album = if (o.isNull("album")) null else o.optString("album").ifBlank { null },
        duration = if (o.isNull("duration")) null else o.optInt("duration"),
        format = if (o.isNull("format")) null else o.optString("format").ifBlank { null },
        filename = if (o.isNull("filename")) null else o.optString("filename").ifBlank { null },
        size = if (o.isNull("size")) null else o.optLong("size"),
        updateTime = if (o.isNull("updateTime")) null else o.optString("updateTime"),
        version = if (o.isNull("version")) null else o.optString("version").ifBlank { null },
        hasLrc = o.optBoolean("hasLrc", false),
        lrcFilename = if (o.isNull("lrcFilename")) null else o.optString("lrcFilename").ifBlank { null },
        lrcSize = if (o.isNull("lrcSize")) null else o.optLong("lrcSize"),
        lrcVersion = if (o.isNull("lrcVersion")) null else o.optString("lrcVersion").ifBlank { null },
    )

    suspend fun downloadMusicLrc(musicId: String): String? = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url("music/lrc/$musicId")).get().build()
        try {
            client.newCall(request).execute().use { response ->
                if (response.code == 401) throw UnauthorizedException()
                if (response.code == 404) return@withContext null
                if (!response.isSuccessful) throw ApiException("下载歌词失败（HTTP ${response.code}）")
                val text = response.body?.string().orEmpty()
                text.takeIf { it.isNotBlank() }
            }
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw ApiException("下载歌词失败：${e.message ?: "网络错误"}")
        }
    }

    suspend fun uploadMusicLyricsBatch(files: List<Pair<String, ByteArray>>): LyricUploadResult =
        withContext(Dispatchers.IO) {
            if (files.isEmpty()) return@withContext LyricUploadResult(0, 0, emptyList())
            val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            files.forEach { (name, bytes) ->
                val fileName = name.ifBlank { "lyric.lrc" }
                body.addFormDataPart(
                    "files",
                    fileName,
                    bytes.toRequestBody("text/plain; charset=utf-8".toMediaTypeOrNull()),
                )
            }
            val request = Request.Builder().url(url("music/lrc/batch-upload")).post(body.build()).build()
            val root = execute(request, uploadClient)
            val data = root.optJSONObject("data") ?: throw ApiException("上传歌词失败")
            val failures = mutableListOf<LyricUploadFailure>()
            data.optJSONArray("failed")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    failures.add(LyricUploadFailure(item.optString("filename"), item.optString("message")))
                }
            }
            LyricUploadResult(
                total = data.optInt("total", files.size),
                success = data.optInt("success", 0),
                failures = failures,
            )
        }

    private fun parseMusicAutoResult(root: JSONObject): MusicAutoResult {
        val data = root.optJSONObject("data") ?: throw ApiException("自动处理音乐失败")
        val failures = mutableListOf<MusicAutoFailure>()
        data.optJSONArray("results")?.let { arr ->
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                if (item.optBoolean("ok", false)) continue
                val title = item.optString("title").ifBlank { item.optString("id") }
                val artist = item.optString("artist").trim()
                val message = item.optString("message").ifBlank { "处理失败" }
                failures.add(
                    MusicAutoFailure(
                        id = item.optString("id"),
                        title = if (artist.isNotBlank()) "$artist - $title" else title,
                        message = message,
                    )
                )
            }
        }
        val updated = data.optJSONObject("item")?.let { parseMusic(it) }
        return MusicAutoResult(
            total = data.optInt("total", 0),
            success = data.optInt("success", 0),
            skipped = data.optInt("skipped", 0),
            failed = data.optInt("failed", failures.size),
            failures = failures,
            updatedItem = updated,
        )
    }

    suspend fun autoMusicLyrics(musicId: String? = null, overwrite: Boolean = false): MusicAutoResult {
        val body = JSONObject().put("overwrite", overwrite)
        if (!musicId.isNullOrBlank()) body.put("id", musicId)
        return parseMusicAutoResult(postJson("music/lrc/auto", body))
    }

    suspend fun autoMusicMetadata(musicId: String? = null, overwrite: Boolean = false): MusicAutoResult {
        val body = JSONObject().put("overwrite", overwrite).put("writeLyrics", true)
        if (!musicId.isNullOrBlank()) body.put("id", musicId)
        return parseMusicAutoResult(postJson("music/metadata/auto", body))
    }

    private fun musicTicketHeader(headers: JSONObject?, name: String): String? {
        if (headers == null) return null
        val keys = headers.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (key.equals(name, ignoreCase = true)) {
                val value = headers.optString(key).trim()
                if (value.isNotEmpty()) return value
            }
        }
        return null
    }

    private fun baiduUrl(base: String, params: Map<String, String>): okhttp3.HttpUrl {
        val builder = base.toHttpUrl().newBuilder()
        params.forEach { (key, value) -> builder.addQueryParameter(key, value) }
        return builder.build()
    }

    private fun md5Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("MD5").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun executeBaidu(request: Request): JSONObject {
        try {
            baiduClient.newCall(request).execute().use { response ->
                val raw = response.body?.string().orEmpty()
                val json = runCatching { JSONObject(raw) }.getOrNull()
                if (!response.isSuccessful) {
                    val errno = json?.optInt("errno", 0) ?: 0
                    if (errno == -6 || errno == 110 || errno == 20016 || errno == 20017 || errno == 31045) {
                        throw BaiduAuthException()
                    }
                    val message = json?.optString("errmsg").orEmpty()
                        .ifBlank { json?.optString("error_msg").orEmpty() }
                        .ifBlank { json?.optString("error_description").orEmpty() }
                    throw ApiException(message.ifBlank { "百度网盘请求失败（HTTP ${response.code}）" })
                }
                return json ?: throw ApiException("百度网盘返回异常（HTTP ${response.code}）")
            }
        } catch (e: BaiduAuthException) {
            throw e
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw ApiException("百度网盘网络请求失败：${e.message ?: "网络错误"}")
        }
    }

    private fun ensureBaiduOk(data: JSONObject, what: String, allow: Set<Int> = emptySet()) {
        val errno = when {
            data.has("errno") && !data.isNull("errno") -> data.optInt("errno", 0)
            data.has("error_code") && !data.isNull("error_code") -> data.optInt("error_code", 0)
            else -> 0
        }
        if (errno == 0 || errno in allow) return
        if (errno == -6 || errno == 110 || errno == 20016 || errno == 20017 || errno == 31045) {
            throw BaiduAuthException()
        }
        val message = data.optString("errmsg").ifBlank { data.optString("error_msg") }
        throw ApiException("$what 失败（错误码 $errno）" + if (message.isNotBlank()) "：$message" else "")
    }

    private fun baiduFormPost(url: okhttp3.HttpUrl, fields: Map<String, String>, what: String): JSONObject {
        val form = FormBody.Builder()
        fields.forEach { (key, value) -> form.add(key, value) }
        val request = Request.Builder()
            .url(url)
            .header("User-Agent", "pan.baidu.com")
            .post(form.build())
            .build()
        val json = executeBaidu(request)
        ensureBaiduOk(json, what)
        return json
    }

    private fun baiduGet(url: okhttp3.HttpUrl, what: String): JSONObject {
        val request = Request.Builder()
            .url(url)
            .header("User-Agent", "pan.baidu.com")
            .get()
            .build()
        val json = executeBaidu(request)
        ensureBaiduOk(json, what)
        return json
    }

    private fun uploadToBaiduDirect(
        info: JSONObject,
        file: File,
        size: Long,
        onProgress: ((Long, Long) -> Unit)?,
    ) {
        val remotePath = info.optString("remotePath")
        val token = info.optString("accessToken")
        if (remotePath.isBlank() || token.isBlank()) throw ApiException("直连上传参数不完整")
        val blockSize = info.optLong("chunkSize", 4L * 1024 * 1024).takeIf { it > 0L } ?: (4L * 1024 * 1024)
        val totalChunks = max(1, ((size + blockSize - 1) / blockSize).toInt())
        val md5s = ArrayList<String>(totalChunks)
        for (index in 0 until totalChunks) {
            val start = index * blockSize
            val length = min(blockSize, size - start).toInt()
            md5s.add(md5Hex(readFilePart(file, start, length)))
        }
        val blockListJson = JSONArray(md5s).toString()
        val pre = baiduFormPost(
            baiduUrl("https://pan.baidu.com/rest/2.0/xpan/file", mapOf("method" to "precreate", "access_token" to token)),
            mapOf(
                "path" to remotePath,
                "size" to size.toString(),
                "isdir" to "0",
                "block_list" to blockListJson,
                "autoinit" to "1",
                "rtype" to "3",
            ),
            "预上传",
        )
        val uploadId = pre.optString("uploadid")
        if (uploadId.isBlank()) throw ApiException("百度网盘预上传未返回 uploadid")
        val needed = pre.optJSONArray("block_list")
        val indexes = if (needed == null) {
            (0 until totalChunks).toList()
        } else {
            (0 until needed.length()).map { needed.optInt(it, -1) }.filter { it in 0 until totalChunks }
        }
        if (indexes.isNotEmpty()) {
            val located = baiduGet(
                baiduUrl(
                    "https://d.pcs.baidu.com/rest/2.0/pcs/file",
                    mapOf(
                        "method" to "locateupload",
                        "appid" to "250528",
                        "access_token" to token,
                        "path" to remotePath,
                        "uploadid" to uploadId,
                        "upload_version" to "2.0",
                    ),
                ),
                "获取上传域名",
            )
            val servers = located.optJSONArray("servers")
            var uploadHost = ""
            if (servers != null) {
                for (i in 0 until servers.length()) {
                    val server = servers.optJSONObject(i)?.optString("server").orEmpty().trim().trimEnd('/')
                    if (server.startsWith("https://")) {
                        uploadHost = server
                        break
                    }
                }
            }
            if (uploadHost.isBlank()) {
                val rawHost = located.optString("host").trim().trimEnd('/')
                if (rawHost.isNotBlank()) {
                    uploadHost = if (rawHost.startsWith("https://")) rawHost else "https://$rawHost"
                }
            }
            if (uploadHost.isBlank()) throw ApiException("百度网盘未返回可用的上传域名")
            var uploaded = 0L
            for (index in indexes) {
                val start = index * blockSize
                val length = min(blockSize, size - start).toInt()
                val partBytes = readFilePart(file, start, length)
                val multipart = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("file", "part_$index", partBytes.toRequestBody("application/octet-stream".toMediaType()))
                    .build()
                val request = Request.Builder()
                    .url(
                        baiduUrl(
                            "$uploadHost/rest/2.0/pcs/superfile2",
                            mapOf(
                                "method" to "upload",
                                "type" to "tmpfile",
                                "access_token" to token,
                                "path" to remotePath,
                                "uploadid" to uploadId,
                                "partseq" to index.toString(),
                            ),
                        )
                    )
                    .header("User-Agent", "pan.baidu.com")
                    .post(multipart)
                    .build()
                val partResp = executeBaidu(request)
                ensureBaiduOk(partResp, "上传分片")
                val responseMd5 = partResp.optString("md5")
                if (responseMd5.isNotBlank() && !responseMd5.equals(md5s[index], ignoreCase = true)) {
                    throw ApiException("百度网盘分片校验失败")
                }
                uploaded += length
                onProgress?.invoke(uploaded, size)
            }
        }
        baiduFormPost(
            baiduUrl("https://pan.baidu.com/rest/2.0/xpan/file", mapOf("method" to "create", "access_token" to token)),
            mapOf(
                "path" to remotePath,
                "size" to size.toString(),
                "isdir" to "0",
                "block_list" to blockListJson,
                "uploadid" to uploadId,
                "rtype" to "3",
            ),
            "创建文件",
        )
    }

    private suspend fun uploadByServerSession(
        fileName: String,
        file: File,
        size: Long,
        onProgress: ((Long, Long) -> Unit)?,
    ): MusicItem {
        val prepare = postJson(
            "music/upload/prepare",
            JSONObject().put("filename", fileName).put("size", size),
        )
        val info = prepare.optJSONObject("data")
        if (info?.optBoolean("supported", false) != true) {
            throw ApiException("当前音乐存储不支持大文件上传")
        }
        val uploadId = info.optString("uploadId")
        val chunkSize = info.optLong("chunkSize", 4L * 1024 * 1024).takeIf { it > 0L } ?: (4L * 1024 * 1024)
        val totalChunks = max(1, ((size + chunkSize - 1) / chunkSize).toInt())
        var uploaded = 0L
        for (index in 0 until totalChunks) {
            val start = index * chunkSize
            val length = min(chunkSize, size - start).toInt()
            val bytes = readFilePart(file, start, length)
            val request = Request.Builder()
                .url(url("music/upload/chunk", mapOf("uploadId" to uploadId, "index" to index.toString())))
                .post(bytes.toRequestBody("application/octet-stream".toMediaType()))
                .build()
            execute(request)
            uploaded += length
            onProgress?.invoke(uploaded, size)
        }
        val completed = postJson("music/upload/complete", JSONObject().put("uploadId", uploadId))
        val data = completed.optJSONObject("data") ?: throw ApiException("保存音乐失败")
        return parseMusic(data)
    }

    private suspend fun uploadByDirectBaidu(
        fileName: String,
        file: File,
        size: Long,
        info: JSONObject,
        onProgress: ((Long, Long) -> Unit)?,
    ): MusicItem {
        val uploadId = info.optString("uploadId")
        if (uploadId.isBlank()) throw ApiException("直连上传会话无效")
        try {
            try {
                uploadToBaiduDirect(info, file, size, onProgress)
            } catch (e: BaiduAuthException) {
                val refreshed = postJson("music/baidu/token").optJSONObject("data")
                val newToken = refreshed?.optString("accessToken").orEmpty()
                if (newToken.isBlank()) throw e
                uploadToBaiduDirect(JSONObject(info.toString()).put("accessToken", newToken), file, size, onProgress)
            }
            val completed = postJson("music/upload/direct/complete", JSONObject().put("uploadId", uploadId))
            val data = completed.optJSONObject("data") ?: throw ApiException("保存音乐失败")
            onProgress?.invoke(size, size)
            return parseMusic(data)
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: BaiduAuthException) {
            return uploadByServerSession(fileName, file, size, onProgress)
        } catch (e: ApiException) {
            return uploadByServerSession(fileName, file, size, onProgress)
        } catch (e: IOException) {
            return uploadByServerSession(fileName, file, size, onProgress)
        }
    }

    private suspend fun uploadMusicByDirectClient(
        fileName: String,
        file: File,
        size: Long,
        onProgress: ((Long, Long) -> Unit)?,
    ): MusicItem? {
        val prepare = try {
            postJson(
                "music/upload/direct/prepare",
                JSONObject().put("filename", fileName).put("size", size),
            )
        } catch (e: ApiException) {
            if (e.code == 404 || e.code == 405) return null else throw e
        }
        val info = prepare.optJSONObject("data")
        if (info?.optBoolean("supported", false) != true) return null
        return uploadByDirectBaidu(fileName, file, size, info, onProgress)
    }

    private suspend fun downloadMusicDirectToFile(
        ticket: JSONObject,
        target: File,
        onProgress: ((Long, Long?) -> Unit)?,
    ): MusicDownloadResult {
        val musicUrl = ticket.optString("url")
        if (musicUrl.isBlank()) throw ApiException("下载地址为空")
        val headers = ticket.optJSONObject("headers")
        val expectedTotal = ticket.optLong("size", 0L).takeIf { it > 0L }
        var existing = if (target.isFile) target.length().coerceAtLeast(0L) else 0L
        if (existing > 0L && expectedTotal != null && existing > expectedTotal) {
            target.delete()
            existing = 0L
        }
        if (existing > 0L && expectedTotal != null && existing == expectedTotal) {
            val version = ticket.optString("version").trim().takeIf { it.isNotEmpty() }
            onProgress?.invoke(existing, expectedTotal)
            return MusicDownloadResult(version = version, size = existing)
        }
        val builder = Request.Builder().url(musicUrl).get()
        builder.header("User-Agent", musicTicketHeader(headers, "User-Agent") ?: "pan.baidu.com")
        if (headers != null) {
            val keys = headers.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                if (key.equals("User-Agent", ignoreCase = true) ||
                    key.equals("Host", ignoreCase = true) ||
                    key.equals("Content-Length", ignoreCase = true)
                ) {
                    continue
                }
                val value = headers.optString(key)
                if (value.isNotEmpty()) builder.header(key, value)
            }
        }
        if (existing > 0L) builder.header("Range", "bytes=$existing-")
        return try {
            baiduClient.newCall(builder.build()).execute().use { response ->
                if (response.code == 416 && existing > 0L && expectedTotal != null && existing >= expectedTotal) {
                    onProgress?.invoke(existing, expectedTotal)
                    return@use MusicDownloadResult(
                        version = ticket.optString("version").trim().takeIf { it.isNotEmpty() },
                        size = existing,
                    )
                }
                if (!response.isSuccessful) throw ApiException("下载音乐失败（HTTP ${response.code}）")
                val append = existing > 0L && response.code == 206
                if (!append && response.code != 200) throw ApiException("下载音乐失败（HTTP ${response.code}）")
                val body = response.body ?: throw ApiException("下载音乐失败")
                val remaining = body.contentLength().takeIf { it >= 0L }
                val total: Long? = when {
                    response.code == 206 && remaining != null -> existing + remaining
                    response.code == 206 -> expectedTotal
                    remaining != null && remaining > 0L -> remaining
                    else -> expectedTotal
                }
                target.parentFile?.mkdirs()
                var received = if (append) existing else 0L
                var lastReport = 0L
                fun report(force: Boolean) {
                    val now = System.currentTimeMillis()
                    if (!force && now - lastReport < 100) return
                    lastReport = now
                    onProgress?.invoke(received, total)
                }
                report(true)
                body.byteStream().use { input ->
                    FileOutputStream(target, append).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            received += read
                            report(false)
                        }
                    }
                }
                report(true)
                if (expectedTotal != null && received != expectedTotal) {
                    throw ApiException("下载音乐校验失败：文件大小不一致")
                }
                MusicDownloadResult(
                    version = ticket.optString("version").trim().takeIf { it.isNotEmpty() },
                    size = received,
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw ApiException("下载音乐失败：${e.message ?: "网络错误"}")
        }
    }

    /** 流式下载音频文件到本地临时文件，播放只允许使用缓存完成的本地文件；百度存储优先客户端直连。 */
    suspend fun downloadMusicToFile(
        musicId: String,
        target: File,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): MusicDownloadResult = withContext(Dispatchers.IO) {
        val ticket = try {
            val rs = postJson("music/download/ticket", JSONObject().put("id", musicId))
            val data = rs.optJSONObject("data")
            if (data?.optBoolean("supported", false) == true) data else null
        } catch (e: ApiException) {
            if (e.code == 404 || e.code == 405) null else throw e
        }
        if (ticket != null) {
            return@withContext downloadMusicDirectToFile(ticket, target, onProgress)
        }
        val request = Request.Builder().url(url("music/file/$musicId")).get().build()
        try {
            client.newCall(request).execute().use { response ->
                if (response.code == 401) throw UnauthorizedException()
                if (!response.isSuccessful) throw ApiException("下载音乐失败（HTTP ${response.code}）")
                val body = response.body ?: throw ApiException("下载音乐失败")
                val total = body.contentLength().takeIf { it > 0 }
                val version = response.header("X-Music-Version")?.trim()?.takeIf { it.isNotEmpty() }
                    ?: response.header("ETag")?.trim('"')?.trim()?.takeIf { it.isNotEmpty() }
                target.parentFile?.mkdirs()
                var received = 0L
                var lastReport = 0L
                fun report(force: Boolean) {
                    val now = System.currentTimeMillis()
                    if (!force && now - lastReport < 100) return
                    lastReport = now
                    onProgress?.invoke(received, total)
                }
                report(true)
                body.byteStream().use { input ->
                    target.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            received += read
                            report(false)
                        }
                    }
                }
                report(true)
                MusicDownloadResult(version = version, size = received)
            }
        } catch (e: CancellationException) {
            runCatching { target.delete() }
            throw e
        } catch (e: UnauthorizedException) {
            runCatching { target.delete() }
            throw e
        } catch (e: ApiException) {
            runCatching { target.delete() }
            throw e
        } catch (e: Throwable) {
            runCatching { target.delete() }
            throw ApiException(e.message ?: "下载音乐失败")
        }
    }

    private val audioExtensions = setOf(
        "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "wma", "ape", "aif", "aiff",
    )

    private fun audioExtension(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").trim().lowercase()
        if (ext !in audioExtensions) {
            throw ApiException("仅支持常见音频格式（MP3/FLAC/WAV/M4A/AAC/OGG/OPUS/WMA/APE/AIFF）")
        }
        return ext
    }

    private fun audioContentType(fileName: String): String {
        val ext = audioExtension(fileName)
        return when (ext) {
            "mp3" -> "audio/mpeg"
            "flac" -> "audio/flac"
            "wav" -> "audio/wav"
            "m4a" -> "audio/mp4"
            "aac" -> "audio/aac"
            "ogg", "opus" -> "audio/ogg"
            "wma" -> "audio/x-ms-wma"
            "ape" -> "audio/x-ape"
            "aif", "aiff" -> "audio/aiff"
            else -> "application/octet-stream"
        }
    }

    private fun safeAsciiFileName(fileName: String, fallbackExt: String): String {
        val ext = fileName.substringAfterLast('.', "").trim().lowercase()
            .takeIf { it.matches(Regex("[a-z0-9]{1,8}")) } ?: fallbackExt
        val stem = fileName.substringBeforeLast('.', "music")
            .map { ch -> if (ch.code in 32..126 && ch != '"' && ch != '\\') ch else '_' }
            .joinToString("")
            .take(80)
            .ifBlank { "music" }
        return if (stem.endsWith(".$ext", ignoreCase = true)) stem else "$stem.$ext"
    }

    private fun readFilePart(file: File, offset: Long, length: Int): ByteArray {
        val bytes = ByteArray(length)
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            raf.readFully(bytes)
        }
        return bytes
    }

    private fun applyDirectHeaders(builder: Request.Builder, headers: JSONObject?) {
        if (headers == null) return
        val keys = headers.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val lower = key.lowercase()
            if (lower == "host" || lower == "content-length") continue
            val value = headers.optString(key)
            if (value.isNotEmpty()) builder.header(key, value)
        }
    }

    private fun putDirect(url: String, body: RequestBody, headers: JSONObject?): String? {
        val builder = Request.Builder().url(url).put(body)
        applyDirectHeaders(builder, headers)
        val response = try {
            uploadClient.newCall(builder.build()).execute()
        } catch (e: IOException) {
            throw DirectUploadException("直传失败：网络错误")
        }
        response.use { resp ->
            if (!resp.isSuccessful) throw DirectUploadException("直传失败：HTTP ${resp.code}")
            return resp.header("ETag")?.trim()?.trim('"')?.takeIf { it.isNotEmpty() }
        }
    }

    private suspend fun uploadPutDirect(
        info: JSONObject,
        file: File,
        size: Long,
        contentType: String,
        onProgress: ((Long, Long) -> Unit)?,
    ): String {
        val objectName = info.optString("objectName")
        val uploadUrl = info.optString("uploadUrl")
        if (uploadUrl.isBlank()) throw ApiException("直传地址为空")
        putDirect(
            uploadUrl,
            ProgressFileRequestBody(file, contentType.toMediaTypeOrNull(), 0L, size, onProgress),
            info.optJSONObject("headers"),
        )
        val complete = postJson("sys-file/direct-upload/complete", JSONObject().put("objectName", objectName))
        onProgress?.invoke(size, size)
        return complete.optJSONObject("data")?.optString("objectName")?.ifBlank { objectName } ?: objectName
    }

    private suspend fun uploadMultipartDirect(
        info: JSONObject,
        file: File,
        size: Long,
        onProgress: ((Long, Long) -> Unit)?,
    ): String {
        val objectName = info.optString("objectName")
        val uploadId = info.optString("uploadId")
        val rawPartSize = info.optLong("partSize", 0L)
        val partSize = if (rawPartSize > 0L) rawPartSize else 5L * 1024 * 1024
        val totalParts = max(1, ((size + partSize - 1) / partSize).toInt())
        val parts = JSONArray()
        var uploaded = 0L
        try {
            for (partNumber in 1..totalParts) {
                val start = (partNumber - 1) * partSize
                val length = min(partSize, size - start).toInt()
                val partJson = postJson(
                    "sys-file/direct-upload/multipart/part-url",
                    JSONObject()
                        .put("objectName", objectName)
                        .put("uploadId", uploadId)
                        .put("partNumber", partNumber),
                )
                val pdata = partJson.optJSONObject("data") ?: throw ApiException("获取分片上传地址失败")
                val uploadUrl = pdata.optString("uploadUrl")
                if (uploadUrl.isBlank()) throw ApiException("分片上传地址为空")
                val partBytes = readFilePart(file, start, length)
                val etag = putDirect(
                    uploadUrl,
                    ProgressBytesRequestBody(partBytes, null, uploaded, size, onProgress),
                    pdata.optJSONObject("headers"),
                ) ?: throw ApiException("分片上传未返回 ETag")
                parts.put(JSONObject().put("partNumber", partNumber).put("etag", etag))
                uploaded = min(size, uploaded + length)
                onProgress?.invoke(uploaded, size)
            }
            val complete = postJson(
                "sys-file/direct-upload/multipart/complete",
                JSONObject()
                    .put("objectName", objectName)
                    .put("uploadId", uploadId)
                    .put("parts", parts),
            )
            onProgress?.invoke(size, size)
            return complete.optJSONObject("data")?.optString("objectName")?.ifBlank { objectName } ?: objectName
        } catch (e: Throwable) {
            runCatching {
                postJson(
                    "sys-file/direct-upload/multipart/abort",
                    JSONObject().put("objectName", objectName).put("uploadId", uploadId),
                )
            }
            throw e
        }
    }

    private suspend fun uploadMusicByProxy(
        fileName: String,
        file: File,
        size: Long,
        contentType: String,
        onProgress: ((Long, Long) -> Unit)?,
    ): String {
        val part = MultipartBody.Part.createFormData(
            "file",
            safeAsciiFileName(fileName, audioExtension(fileName)),
            ProgressFileRequestBody(file, contentType.toMediaTypeOrNull(), 0L, size, onProgress),
        )
        val body = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addPart(part)
            .addFormDataPart("isPublic", "false")
            .build()
        val request = Request.Builder().url(url("sys-file/upload")).post(body).build()
        val data = execute(request, uploadClient).optJSONObject("data") ?: throw ApiException("上传失败")
        val objectName = data.optString("objectName")
        if (objectName.isBlank()) throw ApiException("上传失败")
        onProgress?.invoke(size, size)
        return objectName
    }

    /**
     * 上传音频文件到音乐库：优先使用框架 SysFile 直传（S3 大文件自动分片），
     * 本地存储或不支持直传时回退代理上传，再通过 music/import 登记曲目。
     */
    suspend fun uploadMusic(
        fileName: String,
        file: File,
        onProgress: ((Long, Long) -> Unit)? = null,
    ): MusicItem = withContext(Dispatchers.IO) {
        audioExtension(fileName)
        val size = file.length()
        if (size <= 0L) throw ApiException("音频文件为空")
        val byDirect = uploadMusicByDirectClient(fileName, file, size, onProgress)
        if (byDirect != null) return@withContext byDirect
        val contentType = audioContentType(fileName)
        var objectName: String? = null
        val prepare = try {
            postJson(
                "sys-file/direct-upload/prepare",
                JSONObject()
                    .put("originName", fileName)
                    .put("size", size)
                    .put("isPublic", false)
                    .put("contentType", contentType),
            )
        } catch (e: ApiException) {
            if (e.code == 404 || e.code == 405) null else throw e
        }
        val info = prepare?.optJSONObject("data")
        if (prepare != null && info?.optBoolean("supported", false) == true) {
            try {
                objectName = if (info.optString("mode") == "multipart") {
                    uploadMultipartDirect(info, file, size, onProgress)
                } else {
                    uploadPutDirect(info, file, size, contentType, onProgress)
                }
            } catch (e: DirectUploadException) {
                objectName = null
            }
        }
        if (objectName.isNullOrBlank()) {
            objectName = uploadMusicByProxy(fileName, file, size, contentType, onProgress)
        }
        val imported = postJson(
            "music/import",
            JSONObject().put("objectName", objectName).put("filename", fileName),
        )
        val data = imported.optJSONObject("data") ?: throw ApiException("保存音乐失败")
        onProgress?.invoke(size, size)
        parseMusic(data)
    }

    private class DirectUploadException(message: String) : Exception(message)

    private class BaiduAuthException : Exception("百度网盘授权已失效")

    private class ProgressFileRequestBody(
        private val file: File,
        private val mediaType: MediaType?,
        private val startSent: Long,
        private val totalBytes: Long,
        private val onProgress: ((Long, Long) -> Unit)?,
    ) : RequestBody() {
        override fun contentType(): MediaType? = mediaType
        override fun contentLength(): Long = file.length()
        override fun writeTo(sink: BufferedSink) {
            var sent = 0L
            file.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    sink.write(buffer, 0, read)
                    sent += read
                    onProgress?.invoke(min(totalBytes, startSent + sent), totalBytes)
                }
            }
        }
    }

    private class ProgressBytesRequestBody(
        private val bytes: ByteArray,
        private val mediaType: MediaType?,
        private val startSent: Long,
        private val totalBytes: Long,
        private val onProgress: ((Long, Long) -> Unit)?,
    ) : RequestBody() {
        override fun contentType(): MediaType? = mediaType
        override fun contentLength(): Long = bytes.size.toLong()
        override fun writeTo(sink: BufferedSink) {
            var offset = 0
            while (offset < bytes.size) {
                val count = min(64 * 1024, bytes.size - offset)
                sink.write(bytes, offset, count)
                offset += count
                onProgress?.invoke(min(totalBytes, startSent + offset), totalBytes)
            }
        }
    }

    suspend fun fetchImageBytes(coverUrl: String): ByteArray? = withContext(Dispatchers.IO) {
        val trimmed = coverUrl.trim()
        if (trimmed.isEmpty()) return@withContext null
        val resolved = when {
            trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true) -> trimmed
            trimmed.startsWith("/api/") -> baseUrl + trimmed
            trimmed.startsWith("/") -> baseUrl + "/api" + trimmed
            else -> "$baseUrl/api/${trimmed.trimStart('/')}"
        }
        // 豆瓣封面直接走地址需要走服务端代理，避免外链防盗链；后端返回的 coverUrl 通常已是代理地址
        val finalUrl = if (resolved.contains("douban", ignoreCase = true) && !resolved.contains("/book/cover/proxy")) {
            "$baseUrl/api/book/cover/proxy?url=" + java.net.URLEncoder.encode(trimmed, "UTF-8")
        } else resolved
        val request = Request.Builder().url(finalUrl).get().build()
        client.newCall(request).execute().use { response ->
            if (response.code == 401) throw UnauthorizedException()
            if (!response.isSuccessful) return@use null
            response.body?.bytes()
        }
    }

    suspend fun uploadImage(fileName: String, mime: String, bytes: ByteArray): String = withContext(Dispatchers.IO) {
        val part = MultipartBody.Part.createFormData(
            "file",
            fileName,
            bytes.toRequestBody(mime.toMediaType()),
        )
        val form = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addPart(part)
            .addFormDataPart("isPublic", "true")
            .build()
        val request = Request.Builder().url(url("sys-file/upload-image")).post(form).build()
        val data = execute(request).optJSONObject("data") ?: throw ApiException("图片上传失败")
        data.optString("objectName").ifBlank { throw ApiException("图片上传失败") }
    }

    /** 鉴权下载附件/文件对象（objectName 形如 public/img/... 或 note/...）。 */
    suspend fun downloadObject(objectName: String, target: File): File = withContext(Dispatchers.IO) {
        val builder = "$baseUrl/api/sys-file/download/".toHttpUrl().newBuilder()
        objectName.split('/').filter { it.isNotBlank() }.forEach { builder.addPathSegment(it) }
        val request = Request.Builder().url(builder.build()).get().build()
        client.newCall(request).execute().use { response ->
            if (response.code == 401) throw UnauthorizedException()
            if (!response.isSuccessful) throw ApiException("下载附件失败（HTTP ${response.code}）")
            val bytes = response.body?.bytes() ?: throw ApiException("下载附件失败")
            target.parentFile?.mkdirs()
            target.writeBytes(bytes)
            target
        }
    }

    suspend fun downloadToFile(path: String, target: File): ByteArray? = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(if (path.startsWith("http")) path else "$baseUrl$path").get().build()
        client.newCall(request).execute().use { response ->
            if (response.code == 401) throw UnauthorizedException()
            if (!response.isSuccessful) return@use null
            val bytes = response.body?.bytes() ?: return@use null
            target.parentFile?.mkdirs()
            target.writeBytes(bytes)
            bytes
        }
    }
    // ---------------- Netdisk ----------------

    private fun parseNetdiskItem(o: JSONObject): NetdiskItem = NetdiskItem(
        path = o.optString("path"),
        name = o.optString("name"),
        isDir = o.optBoolean("isDir", false),
        size = o.optLong("size", 0L),
        mtime = if (o.isNull("mtime")) null else o.optLong("mtime"),
        updateTime = if (o.isNull("updateTime")) null else o.optString("updateTime"),
    )

    suspend fun netdiskList(dir: String = ""): List<NetdiskItem> {
        val arr = getJson("netdisk/list", mapOf("dir" to dir)).optJSONArray("data") ?: JSONArray()
        return (0 until arr.length()).mapNotNull { index ->
            arr.optJSONObject(index)?.let(::parseNetdiskItem)
        }
    }

    suspend fun netdiskStat(path: String): NetdiskItem? =
        getJson("netdisk/stat", mapOf("path" to path)).optJSONObject("data")?.let(::parseNetdiskItem)

    suspend fun netdiskMkdir(dir: String, name: String): NetdiskItem =
        postJson("netdisk/mkdir", JSONObject().put("dir", dir).put("name", name))
            .optJSONObject("data")?.let(::parseNetdiskItem)
            ?: throw ApiException("创建文件夹失败")

    suspend fun netdiskRename(path: String, name: String): NetdiskItem =
        postJson("netdisk/rename", JSONObject().put("path", path).put("name", name))
            .optJSONObject("data")?.let(::parseNetdiskItem)
            ?: throw ApiException("重命名失败")

    suspend fun netdiskDelete(paths: List<String>) {
        val arr = JSONArray()
        paths.forEach { arr.put(it) }
        postJson("netdisk/delete", JSONObject().put("paths", arr))
    }

    suspend fun uploadNetdiskFile(
        dir: String,
        fileName: String,
        file: File,
        overwrite: Boolean = false,
        onProgress: ((Long, Long) -> Unit)? = null,
    ): NetdiskItem = withContext(Dispatchers.IO) {
        val size = file.length()
        if (size <= 0L) throw ApiException("不能上传空文件")
        val prepared = postJson(
            "netdisk/upload/prepare",
            JSONObject()
                .put("dir", dir)
                .put("filename", fileName)
                .put("size", size)
                .put("overwrite", overwrite),
        ).optJSONObject("data") ?: throw ApiException("创建上传会话失败")
        val uploadId = prepared.optString("uploadId")
        if (uploadId.isBlank()) throw ApiException("上传会话标识为空")
        val chunkSize = prepared.optLong("chunkSize", 4L * 1024 * 1024).takeIf { it > 0L } ?: (4L * 1024 * 1024)
        val totalChunks = ((size + chunkSize - 1) / chunkSize).toInt().coerceAtLeast(1)
        var uploaded = 0L
        try {
            RandomAccessFile(file, "r").use { raf ->
                for (index in 0 until totalChunks) {
                    currentCoroutineContext().ensureActive()
                    val start = index * chunkSize
                    val length = min(chunkSize, size - start).toInt()
                    val bytes = ByteArray(length)
                    raf.seek(start)
                    raf.readFully(bytes)
                    val request = Request.Builder()
                        .url(url("netdisk/upload/chunk", mapOf("uploadId" to uploadId, "index" to index.toString())))
                        .post(bytes.toRequestBody("application/octet-stream".toMediaType()))
                        .build()
                    execute(request, uploadClient)
                    uploaded += length
                    onProgress?.invoke(min(uploaded, size), size)
                }
            }
        } catch (e: Throwable) {
            runCatching { postJson("netdisk/upload/abort", JSONObject().put("uploadId", uploadId)) }
            throw e
        }
        val completed = postJson("netdisk/upload/complete", JSONObject().put("uploadId", uploadId))
            .optJSONObject("data") ?: throw ApiException("上传完成失败")
        onProgress?.invoke(size, size)
        parseNetdiskItem(completed)
    }

    // ---------------- 历史存储迁移（临时客户端直传） ----------------

    private fun parseMigrationTask(o: JSONObject): StorageMigrationTask {
        val sizeValue = if (o.isNull("size")) null else o.optLong("size", 0L).takeIf { it > 0L }
        return StorageMigrationTask(
            kind = o.optString("kind"),
            oldKey = o.optString("oldKey"),
            targetKey = o.optString("targetKey"),
            remotePath = o.optString("remotePath"),
            filename = o.optString("filename").ifBlank { o.optString("targetKey").substringAfterLast('/') },
            size = sizeValue,
            downloadUrl = o.optString("downloadUrl").takeIf { it.isNotBlank() },
            accessToken = o.optString("accessToken"),
            skipUpload = o.optBoolean("skipUpload", false),
            chunkSize = o.optLong("chunkSize", 4L * 1024 * 1024).takeIf { it > 0L } ?: (4L * 1024 * 1024),
        )
    }

    suspend fun migrationNext(
        excludeTargets: List<String> = emptyList(),
        limit: Int = 100,
    ): StorageMigrationBatch = withContext(Dispatchers.IO) {
        val exclude = JSONArray()
        excludeTargets.takeLast(500).forEach { exclude.put(it) }
        val body = JSONObject().put("limit", limit).put("exclude", exclude)
        val data = postJson("storage/migration/next", body).optJSONObject("data")
        val arr = data?.optJSONArray("tasks") ?: JSONArray()
        val tasks = (0 until arr.length()).mapNotNull { index -> arr.optJSONObject(index)?.let(::parseMigrationTask) }
        val totalTasks = data?.optInt("totalTasks", -1)?.takeIf { it >= 0 }
        val totalBytes = data?.optLong("totalBytes", -1L)?.takeIf { it >= 0L }
        StorageMigrationBatch(
            tasks = tasks,
            done = data?.optBoolean("done", tasks.isEmpty()) ?: true,
            totalTasks = totalTasks,
            totalBytes = totalBytes,
        )
    }

    suspend fun migrationToken(): String = withContext(Dispatchers.IO) {
        val data = postJson("storage/migration/token", JSONObject()).optJSONObject("data")
        data?.optString("accessToken").orEmpty().ifBlank { throw ApiException("获取百度网盘令牌失败") }
    }

    suspend fun migrationComplete(task: StorageMigrationTask, uploadedSize: Long? = null): Boolean =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("kind", task.kind)
                .put("oldKey", task.oldKey)
                .put("targetKey", task.targetKey)
            val size = uploadedSize ?: task.size
            if (size != null && size > 0L) body.put("size", size)
            val data = postJson("storage/migration/complete", body).optJSONObject("data")
            data?.optBoolean("completed", false) ?: true
        }

    private fun resolveMigrationDownloadUrl(value: String): String =
        if (value.startsWith("http://") || value.startsWith("https://")) {
            value
        } else {
            "$baseUrl/${value.trimStart('/')}"
        }

    /**
     * 下载旧存储对象到本地临时文件；保留 .part，网络中断后再次调用会带 Range 从断点续传。
     */
    suspend fun downloadMigrationUrl(
        urlText: String,
        target: File,
        expectedSize: Long? = null,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): Long = withContext(Dispatchers.IO) {
        var existing = if (target.isFile) target.length().coerceAtLeast(0L) else 0L
        if (existing > 0L && expectedSize != null && existing > expectedSize) {
            target.delete()
            existing = 0L
        }
        if (existing > 0L && expectedSize != null && existing == expectedSize) {
            onProgress?.invoke(existing, expectedSize)
            return@withContext existing
        }
        val builder = Request.Builder().url(resolveMigrationDownloadUrl(urlText)).get()
        if (existing > 0L) builder.header("Range", "bytes=$existing-")
        try {
            uploadClient.newCall(builder.build()).execute().use { response ->
                if (response.code == 401) throw UnauthorizedException()
                if (response.code == 416 && expectedSize != null && existing >= expectedSize) {
                    onProgress?.invoke(existing, expectedSize)
                    return@use existing
                }
                if (!response.isSuccessful) throw ApiException("下载旧对象失败（HTTP ${response.code}）")
                val append = existing > 0L && response.code == 206
                if (!append && response.code != 200) throw ApiException("下载旧对象失败（HTTP ${response.code}）")
                val body = response.body ?: throw ApiException("下载旧对象失败")
                val remaining = body.contentLength().takeIf { it >= 0L }
                val total: Long? = when {
                    response.code == 206 && remaining != null -> existing + remaining
                    response.code == 206 -> expectedSize
                    remaining != null && remaining > 0L -> remaining
                    else -> expectedSize
                }
                target.parentFile?.mkdirs()
                var received = if (append) existing else 0L
                var lastReport = 0L
                fun report(force: Boolean) {
                    val now = System.currentTimeMillis()
                    if (!force && now - lastReport < 200) return
                    lastReport = now
                    onProgress?.invoke(received, total)
                }
                report(true)
                body.byteStream().use { input ->
                    FileOutputStream(target, append).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            received += read
                            report(false)
                        }
                    }
                }
                report(true)
                if (expectedSize != null && received != expectedSize) {
                    throw ApiException("下载未完成，稍后将从断点继续")
                }
                if (total != null && total > 0L && received != total) {
                    throw ApiException("下载未完成，稍后将从断点继续")
                }
                received
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw ApiException("下载旧对象网络中断，稍后将从断点继续：${e.message ?: "网络错误"}")
        }
    }

    private fun readUploadState(file: File): JSONObject? =
        runCatching { if (file.isFile) JSONObject(file.readText()) else null }.getOrNull()

    private fun writeUploadState(file: File, state: JSONObject) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, "${file.name}.tmp")
        tmp.writeText(state.toString())
        if (!tmp.renameTo(file)) {
            file.writeText(state.toString())
            tmp.delete()
        }
    }

    private fun intList(value: JSONArray?): List<Int> {
        if (value == null) return emptyList()
        return (0 until value.length()).map { value.optInt(it, -1) }.filter { it >= 0 }
    }

    private class MigrationRestartUploadException : Exception("百度网盘上传会话失效，重新开始上传")

    private suspend fun uploadStorageMigrationCore(
        task: StorageMigrationTask,
        file: File,
        stateFile: File,
        token: String,
        blockSize: Long,
        size: Long,
        allowResume: Boolean,
        onProgress: ((Long, Long) -> Unit)?,
    ) {
        val totalChunks = max(1, ((size + blockSize - 1) / blockSize).toInt())
        val loadedState = if (allowResume) {
            readUploadState(stateFile)?.takeIf {
                it.optString("remotePath") == task.remotePath &&
                    it.optLong("size", -1L) == size &&
                    it.optLong("blockSize", -1L) == blockSize &&
                    it.optJSONArray("md5s")?.length() == totalChunks
            }
        } else null
        val resumedSession = loadedState != null && loadedState.optString("uploadId").isNotBlank()
        val state: JSONObject = if (loadedState != null) {
            loadedState
        } else {
            val localMd5s = ArrayList<String>(totalChunks)
            for (index in 0 until totalChunks) {
                val start = index * blockSize
                val length = min(blockSize, size - start).toInt()
                localMd5s.add(md5Hex(readFilePart(file, start, length)))
            }
            JSONObject()
                .put("remotePath", task.remotePath)
                .put("size", size)
                .put("blockSize", blockSize)
                .put("md5s", JSONArray(localMd5s))
                .put("uploadId", "")
                .put("uploadHost", "")
                .put("partsDone", JSONArray())
                .also { writeUploadState(stateFile, it) }
        }
        val md5sArr = state.optJSONArray("md5s") ?: throw ApiException("上传状态损坏")
        val md5s = (0 until totalChunks).map { md5sArr.optString(it) }
        val partsDone = intList(state.optJSONArray("partsDone")).toMutableSet()
        val blockListJson = JSONArray(md5s).toString()
        try {
            var uploadId = state.optString("uploadId")
            var uploadHost = state.optString("uploadHost")
            if (uploadId.isBlank()) {
                val pre = baiduFormPost(
                    baiduUrl("https://pan.baidu.com/rest/2.0/xpan/file", mapOf("method" to "precreate", "access_token" to token)),
                    mapOf(
                        "path" to task.remotePath,
                        "size" to size.toString(),
                        "isdir" to "0",
                        "block_list" to blockListJson,
                        "autoinit" to "1",
                        "rtype" to "3",
                    ),
                    "预上传",
                )
                uploadId = pre.optString("uploadid")
                if (uploadId.isBlank()) throw ApiException("百度网盘预上传未返回 uploadid")
                val neededArr = pre.optJSONArray("block_list")
                val needed = if (neededArr == null) {
                    (0 until totalChunks).toSet()
                } else {
                    (0 until neededArr.length()).map { neededArr.optInt(it, -1) }.filter { it in 0 until totalChunks }.toSet()
                }
                for (index in 0 until totalChunks) {
                    if (index !in needed) partsDone.add(index)
                }
                state.put("uploadId", uploadId)
                state.put("partsDone", JSONArray(partsDone.sorted()))
                writeUploadState(stateFile, state)
            }
            val pendingIndexes = (0 until totalChunks).filter { it !in partsDone }
            var uploaded = partsDone.sumOf { index ->
                min(blockSize, max(0L, size - index * blockSize))
            }
            onProgress?.invoke(uploaded, size)
            if (pendingIndexes.isNotEmpty()) {
                if (uploadHost.isBlank()) {
                    val located = baiduGet(
                        baiduUrl(
                            "https://d.pcs.baidu.com/rest/2.0/pcs/file",
                            mapOf(
                                "method" to "locateupload",
                                "appid" to "250528",
                                "access_token" to token,
                                "path" to task.remotePath,
                                "uploadid" to uploadId,
                                "upload_version" to "2.0",
                            ),
                        ),
                        "获取上传域名",
                    )
                    val servers = located.optJSONArray("servers")
                    if (servers != null) {
                        for (i in 0 until servers.length()) {
                            val server = servers.optJSONObject(i)?.optString("server").orEmpty().trim().trimEnd('/')
                            if (server.startsWith("https://")) {
                                uploadHost = server
                                break
                            }
                        }
                    }
                    if (uploadHost.isBlank()) {
                        val rawHost = located.optString("host").trim().trimEnd('/')
                        if (rawHost.isNotBlank()) {
                            uploadHost = if (rawHost.startsWith("https://")) rawHost else "https://$rawHost"
                        }
                    }
                    if (uploadHost.isBlank()) throw ApiException("百度网盘未返回可用的上传域名")
                    state.put("uploadHost", uploadHost)
                    writeUploadState(stateFile, state)
                }
                for (index in pendingIndexes) {
                    currentCoroutineContext().ensureActive()
                    val start = index * blockSize
                    val length = min(blockSize, size - start).toInt()
                    val partBytes = readFilePart(file, start, length)
                    val multipart = MultipartBody.Builder()
                        .setType(MultipartBody.FORM)
                        .addFormDataPart("file", "part_$index", partBytes.toRequestBody("application/octet-stream".toMediaType()))
                        .build()
                    val request = Request.Builder()
                        .url(
                            baiduUrl(
                                "$uploadHost/rest/2.0/pcs/superfile2",
                                mapOf(
                                    "method" to "upload",
                                    "type" to "tmpfile",
                                    "access_token" to token,
                                    "path" to task.remotePath,
                                    "uploadid" to uploadId,
                                    "partseq" to index.toString(),
                                ),
                            )
                        )
                        .header("User-Agent", "pan.baidu.com")
                        .post(multipart)
                        .build()
                    val partResp = executeBaidu(request)
                    ensureBaiduOk(partResp, "上传分片")
                    val responseMd5 = partResp.optString("md5")
                    if (responseMd5.isNotBlank() && !responseMd5.equals(md5s[index], ignoreCase = true)) {
                        throw ApiException("百度网盘分片校验失败")
                    }
                    partsDone.add(index)
                    uploaded += length
                    state.put("partsDone", JSONArray(partsDone.sorted()))
                    writeUploadState(stateFile, state)
                    onProgress?.invoke(min(uploaded, size), size)
                }
            }
            baiduFormPost(
                baiduUrl("https://pan.baidu.com/rest/2.0/xpan/file", mapOf("method" to "create", "access_token" to token)),
                mapOf(
                    "path" to task.remotePath,
                    "size" to size.toString(),
                    "isdir" to "0",
                    "block_list" to blockListJson,
                    "uploadid" to uploadId,
                    "rtype" to "3",
                ),
                "创建文件",
            )
            onProgress?.invoke(size, size)
            runCatching { stateFile.delete() }
        } catch (e: BaiduAuthException) {
            throw e
        } catch (e: ApiException) {
            val network = e.message?.contains("网络") == true
            if (resumedSession && !network) throw MigrationRestartUploadException()
            throw e
        }
    }

    /**
     * 上传迁移文件到百度网盘；本地保存上传会话与已完成分片，网络中断/进程重启后可续传，
     * 会话失效时自动重新创建会话并从头上传该文件。
     */
    suspend fun uploadStorageMigrationFile(
        task: StorageMigrationTask,
        file: File,
        stateFile: File,
        onProgress: ((Long, Long) -> Unit)? = null,
    ) = withContext(Dispatchers.IO) {
        val size = file.length()
        if (size <= 0L) throw ApiException("待上传文件为空")
        val blockSize = task.chunkSize.takeIf { it > 0L } ?: (4L * 1024 * 1024)
        var token = task.accessToken.ifBlank { migrationToken() }
        var tokenRetried = false
        while (true) {
            try {
                try {
                    uploadStorageMigrationCore(task, file, stateFile, token, blockSize, size, true, onProgress)
                } catch (_: MigrationRestartUploadException) {
                    runCatching { stateFile.delete() }
                    uploadStorageMigrationCore(task, file, stateFile, token, blockSize, size, false, onProgress)
                }
                return@withContext
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                throw e
            } catch (e: BaiduAuthException) {
                if (!tokenRetried) {
                    tokenRetried = true
                    token = migrationToken()
                    continue
                }
                throw ApiException("百度网盘授权已失效")
            } catch (e: ApiException) {
                throw e
            } catch (e: IOException) {
                throw ApiException("上传中断，稍后将继续：${e.message ?: "网络错误"}")
            }
        }
    }

    suspend fun downloadNetdiskToFile(
        path: String,
        target: File,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): Long = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url("netdisk/download", mapOf("path" to path))).get().build()
        try {
            client.newCall(request).execute().use { response ->
                if (response.code == 401) throw UnauthorizedException()
                if (!response.isSuccessful) throw ApiException("下载失败（HTTP ${response.code}）")
                val body = response.body ?: throw ApiException("下载失败")
                val total = body.contentLength().takeIf { it > 0 }
                target.parentFile?.mkdirs()
                var received = 0L
                var lastReport = 0L
                fun report(force: Boolean) {
                    val now = System.currentTimeMillis()
                    if (!force && now - lastReport < 100) return
                    lastReport = now
                    onProgress?.invoke(received, total)
                }
                report(true)
                body.byteStream().use { input ->
                    target.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            output.write(buffer, 0, read)
                            received += read
                            report(false)
                        }
                    }
                }
                report(true)
                received
            }
        } catch (e: CancellationException) {
            runCatching { target.delete() }
            throw e
        } catch (e: UnauthorizedException) {
            runCatching { target.delete() }
            throw e
        } catch (e: ApiException) {
            runCatching { target.delete() }
            throw e
        } catch (e: Throwable) {
            runCatching { target.delete() }
            throw ApiException(e.message ?: "下载失败")
        }
    }
}
