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
    private val noteStore: NoteLocalStore? = null,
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

    /** 下载百度票据指向的 dlink 原始字节（不带工作台 Cookie）。 */
    private suspend fun downloadTicketBytes(ticket: JSONObject): ByteArray? {
        val downloadUrl = ticket.optString("url").trim()
        if (downloadUrl.isEmpty()) return null
        val headers = ticket.optJSONObject("headers")
        val builder = Request.Builder().url(downloadUrl).get()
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
        return try {
            baiduClient.newCall(builder.build()).execute().use { response ->
                if (!response.isSuccessful) null else response.body?.bytes()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
    }

    private suspend fun fetchNetdiskIndex(): JSONObject? {
        val ticket = fetchBaiduDownloadTicket(
            JSONObject().put("area", "netdisk").put("path", "笔记/.jt/index.json"),
        ) ?: return null
        val bytes = downloadTicketBytes(ticket) ?: return null
        return runCatching { JSONObject(String(bytes, Charsets.UTF_8)) }.getOrNull()
    }

    /** 解析单个网盘 Markdown：首行 base64 JSON 元数据 + 正文；外层 v1 密文无法本地解密时返回 null。 */
    private suspend fun fetchNetdiskNoteContent(fileKey: String): Pair<JSONObject?, String?>? {
        val ticket = fetchBaiduDownloadTicket(
            JSONObject().put("area", "netdisk").put("key", fileKey),
        ) ?: return null
        val bytes = downloadTicketBytes(ticket) ?: return null
        val text = String(bytes, Charsets.UTF_8)
        if (text.startsWith("v1:")) return null
        val lineEnd = text.indexOf('\n')
        val firstLine = if (lineEnd >= 0) text.substring(0, lineEnd) else text
        val content = if (lineEnd >= 0) text.substring(lineEnd + 1) else ""
        val prefix = "<!-- jt-note-meta: "
        val suffix = " -->"
        val meta = if (firstLine.startsWith(prefix) && firstLine.endsWith(suffix)) {
            runCatching {
                val encoded = firstLine.substring(prefix.length, firstLine.length - suffix.length)
                val decoded = android.util.Base64.decode(encoded, android.util.Base64.DEFAULT)
                JSONObject(String(decoded, Charsets.UTF_8))
            }.getOrNull()
        } else {
            null
        }
        return Pair(meta, content)
    }

    private fun noteAttachmentsFromNames(value: String?): List<Attachment> {
        if (value.isNullOrBlank()) return emptyList()
        return value.split(",").mapNotNull { raw ->
            val objectName = raw.trim()
            if (objectName.isEmpty()) null else Attachment(
                objectName = objectName,
                name = objectName.substringAfterLast('/'),
                size = null,
            )
        }
    }

    /**
     * 从百度网盘「笔记/.jt/index.json + *.md」同步到本地 SQLite 缓存。
     * 索引未变化时直接复用；任何网络失败返回 false 由调用方回退后端 API 或本地缓存。
     */
    private suspend fun syncNotesFromNetdisk(): Boolean {
        val store = noteStore ?: return false
        val index = fetchNetdiskIndex() ?: return false
        val updatedAt = if (index.isNull("updatedAt")) null else index.optString("updatedAt")
        if (updatedAt != null && store.indexUpdatedAt() == updatedAt && store.hasSnapshot()) return true

        val folders = mutableListOf<NoteFolder>()
        val folderNames = mutableMapOf<String, String>()
        index.optJSONArray("folders")?.let { arr ->
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id").trim()
                if (id.isEmpty()) continue
                val name = o.optString("name").ifBlank { "未命名文件夹" }
                folders.add(NoteFolder(id, name))
                folderNames[id] = name
            }
        }
        val notesObj = index.optJSONObject("notes") ?: JSONObject()
        val notes = mutableListOf<NoteItem>()
        val keys = notesObj.keys()
        while (keys.hasNext()) {
            val keyId = keys.next()
            val meta = notesObj.optJSONObject(keyId) ?: continue
            val noteId = meta.optString("id").ifBlank { keyId }
            val fileKey = meta.optString("file").trim()
            val encryptedData = if (meta.isNull("encryptedData")) null else meta.optString("encryptedData")
            var encrypted = meta.optBoolean("encrypted", false) || !encryptedData.isNullOrBlank()
            val updateTime = if (meta.isNull("updateTime")) null else meta.optString("updateTime")
            var content: String? = null
            if (fileKey.isNotEmpty() && !encrypted) {
                val existing = store.note(noteId)
                if (existing != null && existing.updateTime == updateTime && existing.content != null) {
                    content = existing.content
                } else {
                    val parsed = fetchNetdiskNoteContent(fileKey) ?: return false
                    val fileMeta = parsed.first
                    content = parsed.second
                    if (fileMeta == null && content == null) encrypted = true
                }
            }
            val folderId = if (meta.isNull("folderId")) null else meta.optString("folderId").takeIf { it.isNotBlank() }
            notes.add(
                NoteItem(
                    id = noteId,
                    title = meta.optString("title").ifBlank { "无标题笔记" },
                    content = content,
                    folderId = folderId,
                    folderName = folderId?.let { folderNames[it] },
                    encrypted = encrypted,
                    starred = meta.optBoolean("starred", false),
                    deletedAt = if (meta.isNull("deletedAt")) null else meta.optString("deletedAt"),
                    updateTime = updateTime,
                    createTime = if (meta.isNull("createTime")) null else meta.optString("createTime"),
                    attachments = noteAttachmentsFromNames(if (meta.isNull("attachments")) null else meta.optString("attachments")),
                )
            )
        }
        store.replaceSnapshot(folders, notes, updatedAt)
        return true
    }

    suspend fun noteFolders(): List<NoteFolder> {
        if (syncNotesFromNetdisk()) return noteStore?.folders() ?: emptyList()
        return try {
            val arr = getJson("note/folders").optJSONArray("data") ?: JSONArray()
            (0 until arr.length()).map { i ->
                val item = arr.getJSONObject(i)
                NoteFolder(item.optString("id"), item.optString("name").ifBlank { "未命名文件夹" })
            }.also { noteStore?.replaceFolders(it) }
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val cached = noteStore?.folders()
            if (!cached.isNullOrEmpty() || noteStore?.hasSnapshot() == true) cached ?: emptyList() else throw e
        }
    }

    suspend fun notesPage(
        trash: Boolean = false,
        starred: Boolean = false,
        keyword: String? = null,
        folderId: String? = null,
    ): List<NoteItem> {
        if (syncNotesFromNetdisk()) {
            return noteStore?.queryNotes(trash, starred, keyword, folderId) ?: emptyList()
        }
        return try {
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
            parseNotes(data?.optJSONArray("content"))
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val store = noteStore
            val cached = store?.queryNotes(trash, starred, keyword, folderId)
            if (store != null && cached != null && (cached.isNotEmpty() || store.hasSnapshot())) cached else throw e
        }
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

    private fun nextNoteTime(): String = java.time.LocalDateTime.now().withNano(0).toString()

    private fun newNoteId(): String = java.util.UUID.randomUUID().toString().replace("-", "")

    private fun safeNoteFileName(title: String): String {
        val cleaned = title.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().trim('.')
        return cleaned.ifBlank { "无标题" }.take(80)
    }

    private fun buildNoteMarkdown(meta: JSONObject, content: String): ByteArray {
        val encoded = android.util.Base64.encodeToString(
            meta.toString().toByteArray(Charsets.UTF_8),
            android.util.Base64.NO_WRAP,
        )
        return "<!-- jt-note-meta: $encoded -->\n$content".toByteArray(Charsets.UTF_8)
    }

    private suspend fun uploadNetdiskBytes(
        dir: String,
        fileName: String,
        bytes: ByteArray,
        overwrite: Boolean = true,
    ): Boolean {
        val info = prepareGenericBaiduUpload(
            JSONObject()
                .put("area", "netdisk")
                .put("dir", dir)
                .put("filename", fileName)
                .put("size", bytes.size.toLong())
                .put("overwrite", overwrite),
        ) ?: return false
        val tmp = File.createTempFile("jt-note-up-", ".tmp")
        return try {
            tmp.writeBytes(bytes)
            uploadViaGenericBaiduDirect(
                info, tmp, bytes.size.toLong(), "storage/baidu/upload/complete", null,
            )
            true
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            false
        } finally {
            runCatching { tmp.delete() }
        }
    }

    private suspend fun uploadNetdiskIndex(index: JSONObject): Boolean {
        index.put("updatedAt", System.currentTimeMillis())
        val ok = uploadNetdiskBytes(
            "笔记/.jt",
            "index.json",
            index.toString().toByteArray(Charsets.UTF_8),
            overwrite = true,
        )
        if (ok) noteStore?.setIndexUpdatedAt(index.opt("updatedAt")?.toString())
        return ok
    }

    private suspend fun trySaveNoteDirect(
        id: String?,
        title: String,
        content: String,
        folderId: String?,
    ): NoteItem? {
        val index = fetchNetdiskIndex() ?: return null
        val notes = index.optJSONObject("notes") ?: JSONObject().also { index.put("notes", it) }
        val noteId = id ?: newNoteId()
        val existingMeta = if (id != null) notes.optJSONObject(noteId) ?: return null else null
        val meta = if (existingMeta != null) JSONObject(existingMeta.toString()) else JSONObject()
        val now = nextNoteTime()
        val displayTitle = title.trim().ifBlank { "无标题笔记" }
        val oldFile = if (existingMeta != null) existingMeta.optString("file").trim() else ""
        val fileKey = if (oldFile.isNotEmpty()) oldFile else {
            "baidu:笔记/${safeNoteFileName(displayTitle)}-${noteId.take(8)}.md"
        }
        val folderName = folderId?.let { fid -> noteStore?.folders()?.firstOrNull { it.id == fid }?.name }
        meta.put("id", noteId)
        meta.put("title", displayTitle)
        meta.put("folderId", folderId ?: JSONObject.NULL)
        if (!meta.has("attachments") || meta.isNull("attachments")) meta.put("attachments", JSONObject.NULL)
        if (!meta.has("readState") || meta.isNull("readState")) meta.put("readState", 0)
        meta.put("encrypted", false)
        meta.put("encryptedData", JSONObject.NULL)
        if (!meta.has("starred") || meta.isNull("starred")) meta.put("starred", false)
        if (!meta.has("deletedAt") || meta.isNull("deletedAt")) meta.put("deletedAt", JSONObject.NULL)
        if (!meta.has("createTime") || meta.isNull("createTime")) meta.put("createTime", now)
        meta.put("updateTime", now)
        meta.put("file", fileKey)
        notes.put(noteId, meta)

        val rel = fileKey.removePrefix("baidu:")
        val fileDir = rel.substringBeforeLast("/", "")
        val fileName = rel.substringAfterLast("/")
        if (!uploadNetdiskBytes(fileDir, fileName, buildNoteMarkdown(meta, content), overwrite = true)) return null
        if (!uploadNetdiskIndex(index)) return null
        val item = NoteItem(
            id = noteId,
            title = displayTitle,
            content = content,
            folderId = folderId,
            folderName = folderName,
            encrypted = false,
            starred = meta.optBoolean("starred", false),
            deletedAt = if (meta.isNull("deletedAt")) null else meta.optString("deletedAt"),
            updateTime = now,
            createTime = meta.optString("createTime"),
            attachments = noteStore?.note(noteId)?.attachments ?: emptyList(),
        )
        noteStore?.upsertNote(item)
        return item
    }

    private suspend fun tryMutateIndex(noteId: String, mutate: (JSONObject, JSONObject) -> Unit): Boolean {
        val index = fetchNetdiskIndex() ?: return false
        val notes = index.optJSONObject("notes") ?: return false
        val meta = notes.optJSONObject(noteId) ?: return false
        mutate(index, meta)
        notes.put(noteId, meta)
        return uploadNetdiskIndex(index)
    }

    suspend fun createFolder(name: String) {
        val direct = runCatching {
            val index = fetchNetdiskIndex()
            if (index != null) {
                val folders = index.optJSONArray("folders") ?: JSONArray().also { index.put("folders", it) }
                val id = newNoteId()
                val displayName = name.trim().ifBlank { "未命名文件夹" }
                folders.put(
                    JSONObject().put("id", id).put("name", displayName)
                        .put("parentId", JSONObject.NULL).put("seq", JSONObject.NULL),
                )
                if (uploadNetdiskIndex(index)) {
                    val list = noteStore?.folders()?.toMutableList() ?: mutableListOf()
                    list.add(NoteFolder(id, displayName))
                    noteStore?.replaceFolders(list)
                    return@runCatching true
                }
            }
            false
        }.getOrElse { if (it is UnauthorizedException || it is CancellationException) throw it else false }
        if (direct) return
        val created = postJson("note/folders", JSONObject().put("name", name.trim()))
        val data = created.optJSONObject("data")
        val folders = noteStore?.folders()?.toMutableList()
        if (folders != null && data != null) {
            folders.add(NoteFolder(data.optString("id"), data.optString("name").ifBlank { "未命名文件夹" }))
            noteStore.replaceFolders(folders)
        }
    }

    suspend fun updateFolder(id: String, name: String) {
        val displayName = name.trim().ifBlank { "未命名文件夹" }
        val direct = runCatching {
            val index = fetchNetdiskIndex()
            val folders = index?.optJSONArray("folders")
            if (index != null && folders != null) {
                var found = false
                for (i in 0 until folders.length()) {
                    val o = folders.optJSONObject(i) ?: continue
                    if (o.optString("id") == id) {
                        o.put("name", displayName)
                        found = true
                        break
                    }
                }
                if (found && uploadNetdiskIndex(index)) {
                    val list = noteStore?.folders()?.map {
                        if (it.id == id) NoteFolder(it.id, displayName) else it
                    }
                    if (list != null) noteStore.replaceFolders(list)
                    return@runCatching true
                }
            }
            false
        }.getOrElse { if (it is UnauthorizedException || it is CancellationException) throw it else false }
        if (direct) return
        postJson("note/folders/update", JSONObject().put("id", id).put("name", name.trim()))
        val folders = noteStore?.folders()?.map {
            if (it.id == id) NoteFolder(it.id, displayName) else it
        }
        if (folders != null) noteStore.replaceFolders(folders)
    }

    suspend fun deleteFolder(id: String) {
        val direct = runCatching {
            val index = fetchNetdiskIndex()
            val folders = index?.optJSONArray("folders")
            if (index != null && folders != null) {
                val kept = JSONArray()
                for (i in 0 until folders.length()) {
                    val o = folders.optJSONObject(i) ?: continue
                    if (o.optString("id") == id) continue
                    if (o.optString("parentId") == id) o.put("parentId", JSONObject.NULL)
                    kept.put(o)
                }
                index.put("folders", kept)
                val notes = index.optJSONObject("notes")
                if (notes != null) {
                    val keys = notes.keys()
                    while (keys.hasNext()) {
                        val meta = notes.optJSONObject(keys.next()) ?: continue
                        if (!meta.isNull("folderId") && meta.optString("folderId") == id) {
                            meta.put("folderId", JSONObject.NULL)
                        }
                    }
                }
                if (uploadNetdiskIndex(index)) {
                    noteStore?.deleteFolder(id)
                    return@runCatching true
                }
            }
            false
        }.getOrElse { if (it is UnauthorizedException || it is CancellationException) throw it else false }
        if (direct) return
        withContext(Dispatchers.IO) {
            execute(Request.Builder().url(url("note/folders/$id")).delete().build())
        }
        noteStore?.deleteFolder(id)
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
        noteStore?.note(id)?.let { cached ->
            if (cached.content != null || cached.encrypted) return cached
        }
        if (syncNotesFromNetdisk()) {
            noteStore?.note(id)?.let { return it }
        }
        return try {
            val data = getJson("note/info/$id").optJSONObject("data") ?: return null
            parseNotes(JSONArray().put(data)).firstOrNull()?.also { noteStore?.upsertNote(it) }
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val cached = noteStore?.note(id)
            if (cached != null) cached else throw e
        }
    }

    suspend fun saveNote(
        id: String?,
        title: String,
        content: String,
        folderId: String? = null,
        encrypted: Boolean = false,
        password: String? = null,
    ): NoteItem {
        if (!encrypted && password.isNullOrBlank()) {
            val direct = runCatching { trySaveNoteDirect(id, title, content, folderId) }
                .getOrElse {
                    if (it is UnauthorizedException || it is CancellationException) throw it
                    null
                }
            if (direct != null) return direct
        }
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
        return parseNotes(JSONArray().put(data)).first().also { noteStore?.upsertNote(it) }
    }

    suspend fun unlockNote(id: String, password: String): NoteItem? {
        val body = JSONObject().put("id", id).put("password", password)
        val data = postJson("note/unlock", body).optJSONObject("data") ?: return null
        return parseNotes(JSONArray().put(data)).firstOrNull()
    }

    suspend fun deleteNote(id: String) {
        val direct = runCatching {
            val now = nextNoteTime()
            if (tryMutateIndex(id) { _, meta -> meta.put("deletedAt", now); meta.put("updateTime", now) }) {
                noteStore?.markDeleted(id, now)
                true
            } else false
        }.getOrElse { if (it is UnauthorizedException || it is CancellationException) throw it else false }
        if (!direct) {
            postJson("note/delete", JSONObject().put("id", id))
            noteStore?.markDeleted(id, java.time.Instant.now().toString())
        }
    }

    suspend fun restoreNote(id: String) {
        val direct = runCatching {
            val now = nextNoteTime()
            tryMutateIndex(id) { _, meta ->
                meta.put("deletedAt", JSONObject.NULL)
                meta.put("updateTime", now)
            }.also { if (it) noteStore?.restore(id) }
        }.getOrElse { if (it is UnauthorizedException || it is CancellationException) throw it else false }
        if (!direct) {
            postJson("note/restore", JSONObject().put("id", id))
            noteStore?.restore(id)
        }
    }

    suspend fun purgeNote(id: String) {
        val direct = runCatching {
            val index = fetchNetdiskIndex() ?: return@runCatching false
            val notes = index.optJSONObject("notes") ?: return@runCatching false
            if (!notes.has(id)) return@runCatching false
            notes.remove(id)
            if (uploadNetdiskIndex(index)) {
                noteStore?.purge(id)
                true
            } else false
        }.getOrElse { if (it is UnauthorizedException || it is CancellationException) throw it else false }
        if (!direct) {
            postJson("note/purge", JSONObject().put("id", id))
            noteStore?.purge(id)
        }
    }

    suspend fun starNote(id: String, starred: Boolean) {
        val direct = runCatching {
            tryMutateIndex(id) { _, meta ->
                meta.put("starred", starred)
                meta.put("updateTime", nextNoteTime())
            }.also { if (it) noteStore?.setStarred(id, starred) }
        }.getOrElse { if (it is UnauthorizedException || it is CancellationException) throw it else false }
        if (!direct) {
            postJson("note/star", JSONObject().put("id", id).put("starred", starred))
            noteStore?.setStarred(id, starred)
        }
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
        if (bytes.isNotEmpty()) {
            val directInfo = prepareGenericBaiduUpload(
                JSONObject().put("area", "book").put("filename", safeName).put("size", bytes.size.toLong()),
            )
            if (directInfo != null) {
                var tempFile: File? = null
                try {
                    tempFile = File.createTempFile("jt-book-", ".upload")
                    tempFile.writeBytes(bytes)
                    val data = uploadViaGenericBaiduDirect(
                        directInfo, tempFile, bytes.size.toLong(), "storage/baidu/upload/complete", null,
                    )
                    val item = data.optJSONObject("item")
                    if (item != null) return@withContext parseBook(item)
                } catch (e: UnauthorizedException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (e: BaiduAuthException) {
                    // 回退后端 multipart 上传
                } catch (e: ApiException) {
                    // 回退后端 multipart 上传
                } catch (e: IOException) {
                    // 回退后端 multipart 上传
                } finally {
                    tempFile?.let { runCatching { it.delete() } }
                }
            }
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
        status = if (o.isNull("status")) null else o.optString("status"),
        progress = o.optInt("progress", 0),
        format = if (o.isNull("format")) null else o.optString("format").ifBlank { null },
        filename = if (o.isNull("filename")) null else o.optString("filename"),
        size = if (o.isNull("size")) null else o.optLong("size"),
        lastReadAt = if (o.isNull("lastReadAt")) null else o.optLong("lastReadAt"),
        updateTime = if (o.isNull("updateTime")) null else o.optString("updateTime"),
        version = if (o.isNull("version")) null else o.optString("version").ifBlank { null },
    )

    /**
     * 通用百度网盘直连下载（支持断点续传/大小校验）：读取票据中的 dlink 与请求头，
     * 使用不带工作台 Cookie 的 baiduClient 下载到 target。返回版本与已下载大小。
     */
    private suspend fun downloadBaiduTicketToFile(
        ticket: JSONObject,
        target: File,
        label: String,
        onProgress: ((Long, Long?) -> Unit)?,
    ): BookDownloadResult {
        val downloadUrl = ticket.optString("url").trim()
        if (downloadUrl.isEmpty()) throw ApiException("${label}下载地址为空")
        val headers = ticket.optJSONObject("headers")
        val expectedTotal = ticket.optLong("size", 0L).takeIf { it > 0L }
        var existing = if (target.isFile) target.length().coerceAtLeast(0L) else 0L
        if (existing > 0L && expectedTotal != null && existing > expectedTotal) {
            target.delete()
            existing = 0L
        }
        val ticketVersion = ticket.optString("version").trim().takeIf { it.isNotEmpty() }
        if (existing > 0L && expectedTotal != null && existing == expectedTotal) {
            onProgress?.invoke(existing, expectedTotal)
            return BookDownloadResult(version = ticketVersion, size = existing)
        }
        val builder = Request.Builder().url(downloadUrl).get()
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
                    return@use BookDownloadResult(version = ticketVersion, size = existing)
                }
                if (!response.isSuccessful) throw ApiException("${label}下载失败（HTTP ${response.code}）")
                val append = existing > 0L && response.code == 206
                if (!append && response.code != 200) throw ApiException("${label}下载失败（HTTP ${response.code}）")
                val body = response.body ?: throw ApiException("${label}下载失败")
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
                    throw ApiException("${label}下载校验失败：文件大小不一致")
                }
                BookDownloadResult(version = ticketVersion, size = received)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw ApiException("${label}下载失败：${e.message ?: "网络错误"}")
        }
    }

    /** 获取通用百度下载票据；接口不存在/不支持时返回 null 以回退后端代理下载。 */
    private suspend fun fetchBaiduDownloadTicket(body: JSONObject): JSONObject? {
        return try {
            val rs = postJson("storage/baidu/ticket", body)
            val data = rs.optJSONObject("data")
            if (data?.optBoolean("supported", false) == true) data else null
        } catch (e: ApiException) {
            null
        }
    }

    /** 流式下载整本 EPUB 到本地临时文件，返回服务端版本标识用于离线缓存失效判断。 */
    suspend fun downloadBookToFile(
        bookId: String,
        target: File,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): BookDownloadResult = withContext(Dispatchers.IO) {
        val ticket = fetchBaiduDownloadTicket(JSONObject().put("area", "book").put("id", bookId))
        if (ticket != null) {
            try {
                return@withContext downloadBaiduTicketToFile(ticket, target, "书籍", onProgress)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                // 直连失败回退后端代理
                runCatching { target.delete() }
            }
        }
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
        val data = try {
            val request = Request.Builder()
                .url(url("storage/baidu/token", query))
                .post(JSONObject().toString().toRequestBody(jsonType))
                .build()
            execute(request).optJSONObject("data")
        } catch (e: ApiException) {
            if (e.code != 404 && e.code != 405) throw e
            val request = Request.Builder()
                .url(url("music/baidu/token", query))
                .post(JSONObject().toString().toRequestBody(jsonType))
                .build()
            execute(request).optJSONObject("data")
        } ?: throw ApiException("获取百度网盘令牌失败")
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
        hasTags = o.optBoolean("hasTags", false),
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

    private suspend fun refreshBaiduAccessToken(): String {
        val data = try {
            postJson("storage/baidu/token").optJSONObject("data")
        } catch (e: ApiException) {
            if (e.code == 404 || e.code == 405) postJson("music/baidu/token").optJSONObject("data") else throw e
        }
        return data?.optString("accessToken").orEmpty()
    }

    /** 通用直连上传：上传到百度后调用完成接口；返回 data（可能为 {supported, area, key, item} 或直接对象）。 */
    private suspend fun uploadViaGenericBaiduDirect(
        info: JSONObject,
        file: File,
        size: Long,
        completePath: String,
        onProgress: ((Long, Long) -> Unit)?,
    ): JSONObject {
        val uploadId = info.optString("uploadId")
        if (uploadId.isBlank()) throw ApiException("直连上传会话无效")
        try {
            uploadToBaiduDirect(info, file, size, onProgress)
        } catch (e: BaiduAuthException) {
            val newToken = refreshBaiduAccessToken()
            if (newToken.isBlank()) throw e
            uploadToBaiduDirect(JSONObject(info.toString()).put("accessToken", newToken), file, size, onProgress)
        }
        val completed = postJson(completePath, JSONObject().put("uploadId", uploadId))
        val data = completed.optJSONObject("data") ?: throw ApiException("保存上传结果失败")
        onProgress?.invoke(size, size)
        return data
    }

    /** 通用直连上传准备；接口不存在/不支持时返回 null 以回退旧上传路径。 */
    private suspend fun prepareGenericBaiduUpload(body: JSONObject): JSONObject? {
        val data = try {
            postJson("storage/baidu/upload/prepare", body).optJSONObject("data")
        } catch (e: ApiException) {
            if (e.code == 404 || e.code == 405) return null else throw e
        }
        return if (data?.optBoolean("supported", false) == true) data else null
    }

    private suspend fun uploadByDirectBaidu(
        fileName: String,
        file: File,
        size: Long,
        info: JSONObject,
        onProgress: ((Long, Long) -> Unit)?,
        completePath: String = "music/upload/direct/complete",
    ): MusicItem {
        return try {
            val data = uploadViaGenericBaiduDirect(info, file, size, completePath, onProgress)
            val itemObj = data.optJSONObject("item") ?: data
            parseMusic(itemObj)
        } catch (e: UnauthorizedException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (e: BaiduAuthException) {
            uploadByServerSession(fileName, file, size, onProgress)
        } catch (e: ApiException) {
            uploadByServerSession(fileName, file, size, onProgress)
        } catch (e: IOException) {
            uploadByServerSession(fileName, file, size, onProgress)
        }
    }

    private suspend fun uploadMusicByDirectClient(
        fileName: String,
        file: File,
        size: Long,
        onProgress: ((Long, Long) -> Unit)?,
    ): MusicItem? {
        val generic = prepareGenericBaiduUpload(
            JSONObject().put("area", "music").put("filename", fileName).put("size", size),
        )
        if (generic != null) {
            return uploadByDirectBaidu(fileName, file, size, generic, onProgress, "storage/baidu/upload/complete")
        }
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
            val rs = try {
                postJson("storage/baidu/ticket", JSONObject().put("area", "music").put("id", musicId))
            } catch (e: ApiException) {
                if (e.code != 404 && e.code != 405) throw e
                postJson("music/download/ticket", JSONObject().put("id", musicId))
            }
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

    suspend fun fetchImageBytes(imageUrl: String): ByteArray? = withContext(Dispatchers.IO) {
        val trimmed = imageUrl.trim()
        if (trimmed.isEmpty()) return@withContext null
        val resolved = when {
            trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true) -> trimmed
            trimmed.startsWith("/api/") -> baseUrl + trimmed
            trimmed.startsWith("/") -> baseUrl + "/api" + trimmed
            else -> "$baseUrl/api/${trimmed.trimStart('/')}"
        }
        val request = Request.Builder().url(resolved).get().build()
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
        val directInfo = prepareGenericBaiduUpload(
            JSONObject()
                .put("area", "netdisk")
                .put("dir", dir)
                .put("filename", fileName)
                .put("size", size)
                .put("overwrite", overwrite),
        )
        if (directInfo != null) {
            try {
                val data = uploadViaGenericBaiduDirect(
                    directInfo, file, size, "storage/baidu/upload/complete", onProgress,
                )
                val item = data.optJSONObject("item")
                if (item != null) return@withContext parseNetdiskItem(item)
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                throw e
            } catch (e: BaiduAuthException) {
                // 直连失败回退后端分片代理
            } catch (e: ApiException) {
                // 直连失败回退后端分片代理
            } catch (e: IOException) {
                // 直连失败回退后端分片代理
            }
        }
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

    suspend fun downloadNetdiskToFile(
        path: String,
        target: File,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): Long = withContext(Dispatchers.IO) {
        val ticket = fetchBaiduDownloadTicket(JSONObject().put("area", "netdisk").put("path", path))
        if (ticket != null) {
            try {
                return@withContext downloadBaiduTicketToFile(ticket, target, "文件", onProgress).size
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                // 直连失败回退后端代理
                runCatching { target.delete() }
            }
        }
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

    // ---------------- ZSXQ ----------------

    private fun JSONObject.optNullableString(name: String): String? =
        if (isNull(name)) null else optString(name).ifBlank { null }

    private fun JSONObject.optNullableBool(name: String): Boolean? =
        if (isNull(name)) null else optBoolean(name, false)

    private fun parseZsxqTopic(o: JSONObject): ZsxqTopicItem = ZsxqTopicItem(
        id = o.optString("id"),
        topicId = o.optString("topicId"),
        groupId = o.optNullableString("groupId"),
        author = o.optNullableString("author"),
        digest = o.optNullableString("digest"),
        articleTitle = o.optNullableString("articleTitle"),
        articleContent = o.optNullableString("articleContent"),
        sourceCreateTime = o.optNullableString("sourceCreateTime"),
        type = o.optNullableString("type"),
        images = o.optNullableString("images"),
        articleUrl = o.optNullableString("articleUrl"),
        cover = o.optNullableString("cover"),
        digested = o.optNullableBool("digested") ?: false,
        likesCount = if (o.isNull("likesCount")) 0 else o.optInt("likesCount", 0),
        commentCount = if (o.isNull("commentCount")) 0 else o.optInt("commentCount", 0),
        hasOwnerComment = o.optNullableBool("hasOwnerComment") ?: false,
        questionee = o.optNullableString("questionee"),
        questionText = o.optNullableString("questionText"),
        answerOwner = o.optNullableString("answerOwner"),
        answerText = o.optNullableString("answerText"),
        answered = o.optNullableBool("answered") ?: false,
    )

    suspend fun zsxqTopics(
        page: Int = 1,
        size: Int = 20,
        keyword: String? = null,
        ownerOnly: Boolean = false,
        columnId: String? = null,
    ): ZsxqPageResult {
        val body = JSONObject()
        if (!keyword.isNullOrBlank()) body.put("keyword", keyword.trim())
        if (ownerOnly) body.put("ownerOnly", true)
        if (!columnId.isNullOrBlank()) body.put("columnId", columnId.trim())
        val data = postJson(
            "zsxq/page",
            body,
            mapOf("page" to page.toString(), "size" to size.toString()),
        ).optJSONObject("data")
        val arr = data?.optJSONArray("content") ?: JSONArray()
        val items = (0 until arr.length()).mapNotNull { i ->
            arr.optJSONObject(i)?.let(::parseZsxqTopic)
        }
        val totalElements = data?.let { if (it.isNull("totalElements")) null else it.optInt("totalElements", items.size) }
        val totalPages = data?.let { if (it.isNull("totalPages")) null else it.optInt("totalPages", 0) }
        val currentNumber = data?.let { if (it.isNull("number")) page - 1 else it.optInt("number", page - 1) } ?: (page - 1)
        val pageSize = data?.let { if (it.isNull("size")) size else it.optInt("size", size) } ?: size
        val hasMore = when {
            totalPages != null && totalPages > 0 -> currentNumber + 1 < totalPages
            totalElements != null && pageSize > 0 -> (currentNumber + 1) * pageSize < totalElements
            else -> items.size >= size
        }
        return ZsxqPageResult(items = items, hasMore = hasMore)
    }

    suspend fun zsxqColumns(): List<ZsxqColumnItem> {
        val arr = getJson("zsxq/columns").optJSONArray("data") ?: JSONArray()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            ZsxqColumnItem(
                id = o.optString("id"),
                columnId = o.optString("columnId"),
                groupId = o.optNullableString("groupId"),
                name = o.optNullableString("name") ?: o.optNullableString("columnId") ?: "",
                description = o.optNullableString("description"),
                topicsCount = if (o.isNull("topicsCount")) 0 else o.optInt("topicsCount", 0),
                coverUrl = o.optNullableString("coverUrl"),
            )
        }
    }

    suspend fun zsxqColumnToc(columnId: String): List<ZsxqColumnTocItem> {
        val arr = getJson("zsxq/column/${java.net.URLEncoder.encode(columnId, "UTF-8")}/toc")
            .optJSONArray("data") ?: JSONArray()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            ZsxqColumnTocItem(
                id = o.optString("id"),
                title = o.optNullableString("title"),
                sourceCreateTime = o.optNullableString("sourceCreateTime"),
            )
        }
    }

    suspend fun zsxqTopicInfo(topicRowId: String): ZsxqTopicItem? {
        val o = getJson("zsxq/info/${java.net.URLEncoder.encode(topicRowId, "UTF-8")}")
            .optJSONObject("data") ?: return null
        return parseZsxqTopic(o)
    }

    suspend fun zsxqComments(topicIds: List<String>): Map<String, List<ZsxqCommentItem>> {
        val ids = topicIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        if (ids.isEmpty()) return emptyMap()
        val data = getJson("zsxq/comments", mapOf("topicIds" to ids.joinToString(","))).optJSONObject("data")
            ?: return emptyMap()
        val result = LinkedHashMap<String, List<ZsxqCommentItem>>()
        val keys = data.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val arr = data.optJSONArray(key) ?: continue
            val list = (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val imageList = when {
                    o.isNull("images") -> emptyList()
                    o.optJSONArray("images") != null -> {
                        val imagesArr = o.optJSONArray("images")!!
                        (0 until imagesArr.length()).mapNotNull { idx ->
                            imagesArr.optString(idx).trim().takeIf { it.isNotEmpty() && !it.equals("null", true) }
                        }
                    }
                    else -> ZsxqContent.parseImageList(o.optString("images"))
                }
                ZsxqCommentItem(
                    id = o.optString("id"),
                    parent = o.optNullableString("parent"),
                    replyTo = o.optNullableString("replyTo"),
                    author = o.optNullableString("author"),
                    text = o.optNullableString("text"),
                    images = imageList,
                    time = o.optNullableString("time"),
                    owner = o.optNullableBool("owner") ?: false,
                )
            }
            result[key] = list
        }
        return result
    }

    suspend fun zsxqFiles(topicIds: List<String>): Map<String, List<ZsxqFileItem>> {
        val ids = topicIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        if (ids.isEmpty()) return emptyMap()
        val data = getJson("zsxq/files", mapOf("topicIds" to ids.joinToString(","))).optJSONObject("data")
            ?: return emptyMap()
        val result = LinkedHashMap<String, List<ZsxqFileItem>>()
        val keys = data.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val arr = data.optJSONArray(key) ?: continue
            result[key] = (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                ZsxqFileItem(
                    fileId = o.optString("fileId"),
                    name = o.optNullableString("name"),
                    size = if (o.isNull("size")) null else o.optLong("size"),
                    contentType = o.optNullableString("contentType"),
                    stored = o.optNullableBool("stored") ?: false,
                )
            }
        }
        return result
    }

    suspend fun downloadZsxqFile(topicId: String, fileId: String, target: File): File = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url(url("zsxq/file", mapOf("topicId" to topicId, "fileId" to fileId)))
            .get()
            .build()
        client.newCall(request).execute().use { response ->
            if (response.code == 401) throw UnauthorizedException()
            if (!response.isSuccessful) throw ApiException("下载附件失败（HTTP ${response.code}）")
            val bytes = response.body?.bytes() ?: throw ApiException("下载附件失败")
            target.parentFile?.mkdirs()
            target.writeBytes(bytes)
            target
        }
    }
}
