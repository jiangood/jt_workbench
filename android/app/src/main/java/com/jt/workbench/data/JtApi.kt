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
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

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

    fun imageClient(): OkHttpClient = client

    private fun url(path: String, query: Map<String, String?> = emptyMap()): okhttp3.HttpUrl {
        val builder = "$baseUrl/api/${path.trimStart('/')}".toHttpUrl().newBuilder()
        query.forEach { (key, value) -> if (value != null) builder.addQueryParameter(key, value) }
        return builder.build()
    }

    private fun execute(request: Request): JSONObject = runCatching {
        client.newCall(request).execute().use { response ->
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
        return UserInfo(
            id = info.optString("id"),
            name = info.optString("name").ifBlank { info.optString("account") },
            account = info.optString("account"),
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
            .put("title", title.trim().ifBlank { "无标题笔记" })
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
        // OkHttp 的 multipart 头只允许 ASCII 文件名；书籍标题由后端解析 OPF 元数据得到
        val safeName = fileName.map { if (it.code < 128 && it != '"' && it != '\\') it else '_' }
            .joinToString("").let { if (it.endsWith(".epub", ignoreCase = true)) it else "$it.epub" }
        val part = MultipartBody.Part.createFormData(
            "file",
            safeName,
            bytes.toRequestBody("application/epub+zip".toMediaType()),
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
    )

    /** 流式下载音频文件到本地临时文件，播放只允许使用缓存完成的本地文件。 */
    suspend fun downloadMusicToFile(
        musicId: String,
        target: File,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): MusicDownloadResult = withContext(Dispatchers.IO) {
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
}
