package com.jt.workbench.data

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.TimeUnit
import kotlin.math.min

data class BaiduMusicTicket(
    val accessToken: String,
    val rootPath: String,
    val appName: String? = null,
    val expiresAt: Long? = null,
)

private const val BAIDU_API_BASE = "https://pan.baidu.com"
private const val BAIDU_PCS_BASE = "https://d.pcs.baidu.com"
private const val BAIDU_USER_AGENT = "pan.baidu.com"
private const val BAIDU_MUSIC_FOLDER = "音乐"
private const val BAIDU_UPLOAD_BLOCK_SIZE = 4L * 1024 * 1024
private const val BAIDU_MAX_UPLOAD_BLOCKS = 1024
private val BAIDU_AUTH_ERRNOS = setOf(-6, 110, 111, 20016, 20017, 31045)
private val BAIDU_NOT_FOUND_ERRNOS = setOf(-9, 12, 31066)

private class BaiduAuthException : Exception("百度网盘授权已失效")

private class BaiduFileNotFoundException(message: String) : Exception(message)

private class BaiduDownloadHandle(
    val response: Response,
    val remoteSize: Long?,
)

/**
 * Android 音乐数据面直连百度网盘：
 * 仅通过工作台轻量接口获取短期 access_token / 应用目录，之后列目录、读取歌词、
 * 断点缓存、在线播放、自动歌词与音频标签编辑均直接访问百度网盘。
 */
class BaiduMusicRepository(
    private val api: JtApi,
    private val online: MusicOnline = MusicOnline(),
    private val musicCache: MusicCache? = null,
) {
    private val apiClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    private val downloadClient: OkHttpClient = apiClient.newBuilder()
        .readTimeout(30, TimeUnit.MINUTES)
        .writeTimeout(30, TimeUnit.MINUTES)
        .build()

    private val streamClient: OkHttpClient = apiClient.newBuilder()
        .readTimeout(60, TimeUnit.SECONDS)
        .build()

    private val ticketLock = Any()

    @Volatile
    private var cachedTicket: BaiduMusicTicket? = null

    fun clearTicket() {
        synchronized(ticketLock) { cachedTicket = null }
    }

    private fun ticket(force: Boolean = false): BaiduMusicTicket {
        synchronized(ticketLock) {
            val existing = cachedTicket
            val now = System.currentTimeMillis()
            if (!force && existing != null) {
                val expiresAt = existing.expiresAt
                if (expiresAt == null || expiresAt - now > 60_000L) return existing
            }
            val fresh = api.baiduMusicTicketSync(force)
            val normalized = fresh.copy(
                accessToken = fresh.accessToken.trim(),
                rootPath = fresh.rootPath.trim().trimEnd('/'),
            )
            cachedTicket = normalized
            return normalized
        }
    }

    private fun musicFolder(): String {
        val root = ticket().rootPath.trimEnd('/')
        if (root.isEmpty()) throw ApiException("百度网盘应用目录为空")
        return "$root/$BAIDU_MUSIC_FOLDER"
    }

    private fun <T> withBaiduToken(what: String, block: (String) -> T): T {
        var force = false
        repeat(2) {
            val token = ticket(force).accessToken
            try {
                return block(token)
            } catch (_: BaiduAuthException) {
                force = true
            }
        }
        throw ApiException("百度网盘${what}失败：授权已失效，请在服务端重新授权百度网盘")
    }

    private fun errnoOf(obj: JSONObject?): Int? {
        if (obj == null) return null
        for (key in listOf("errno", "error_code")) {
            if (!obj.has(key) || obj.isNull(key)) continue
            return runCatching { obj.getInt(key) }.getOrNull()
                ?: obj.optString(key).trim().toIntOrNull()
        }
        return null
    }

    private fun jsonLong(obj: JSONObject, key: String): Long? {
        if (!obj.has(key) || obj.isNull(key)) return null
        return runCatching { obj.getLong(key) }.getOrNull()
            ?: obj.optString(key).trim().toLongOrNull()
            ?: obj.optString(key).trim().toDoubleOrNull()?.toLong()
    }

    private fun mtimeOf(obj: JSONObject): Long =
        jsonLong(obj, "server_mtime") ?: jsonLong(obj, "server_ctime") ?: 0L

    private fun executeBaiduJson(
        request: Request,
        client: OkHttpClient = apiClient,
    ): JSONObject {
        val response = try {
            client.newCall(request).execute()
        } catch (e: IOException) {
            throw ApiException("百度网盘网络请求失败：${e.message ?: "网络错误"}")
        }
        response.use { resp ->
            val raw = try {
                resp.body?.string().orEmpty()
            } catch (e: IOException) {
                throw ApiException("百度网盘网络请求失败：${e.message ?: "网络错误"}")
            }
            val json = runCatching { JSONObject(raw) }.getOrNull()
            val errno = errnoOf(json)
            val oauthError = json?.optString("error").orEmpty()
            if (resp.code == 401 ||
                (errno != null && errno in BAIDU_AUTH_ERRNOS) ||
                oauthError in setOf("invalid_token", "expired_token", "invalid_grant")
            ) {
                throw BaiduAuthException()
            }
            if (json == null) {
                if (!resp.isSuccessful) throw ApiException("百度网盘请求失败（HTTP ${resp.code}）")
                throw ApiException("百度网盘返回异常（HTTP ${resp.code}）")
            }
            if (!resp.isSuccessful && errno == null && oauthError.isEmpty()) {
                throw ApiException("百度网盘请求失败（HTTP ${resp.code}）")
            }
            return json
        }
    }

    private fun ensureBaiduOk(payload: JSONObject, what: String, allow: Set<Int> = emptySet()) {
        val errno = errnoOf(payload)
        if (errno == null || errno == 0 || errno in allow) return
        if (errno in BAIDU_AUTH_ERRNOS) throw BaiduAuthException()
        val message = listOf("errmsg", "show_msg", "error_msg", "error_description")
            .asSequence()
            .filter { payload.has(it) && !payload.isNull(it) }
            .map { payload.optString(it).trim() }
            .firstOrNull { it.isNotEmpty() }
        throw ApiException(
            "百度网盘${what}失败（错误码 $errno）" + if (message != null) "：$message" else ""
        )
    }

    private fun buildUrl(base: String, params: Map<String, String>): HttpUrl {
        val builder = base.toHttpUrl().newBuilder()
        params.forEach { (key, value) -> builder.addQueryParameter(key, value) }
        return builder.build()
    }

    private fun baiduGetJson(
        base: String,
        params: Map<String, String>,
        what: String,
        allow: Set<Int> = emptySet(),
    ): JSONObject = withBaiduToken(what) { token ->
        val url = buildUrl(base, params + ("access_token" to token))
        val request = Request.Builder()
            .url(url)
            .header("User-Agent", BAIDU_USER_AGENT)
            .get()
            .build()
        val json = executeBaiduJson(request)
        ensureBaiduOk(json, what, allow)
        json
    }

    private fun baiduPostForm(
        base: String,
        query: Map<String, String>,
        fields: Map<String, String>,
        what: String,
        allow: Set<Int> = emptySet(),
    ): JSONObject = withBaiduToken(what) { token ->
        val url = buildUrl(base, query + ("access_token" to token))
        val form = FormBody.Builder()
        fields.forEach { (key, value) -> form.add(key, value) }
        val request = Request.Builder()
            .url(url)
            .header("User-Agent", BAIDU_USER_AGENT)
            .post(form.build())
            .build()
        val json = executeBaiduJson(request)
        ensureBaiduOk(json, what, allow)
        json
    }

    private fun optString(obj: JSONObject?, key: String): String? {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null
        return obj.optString(key)
    }

    private fun listDirBlocking(remoteDir: String): List<JSONObject>? {
        val limit = 1000
        var start = 0
        val result = ArrayList<JSONObject>()
        while (true) {
            val payload = baiduGetJson(
                "$BAIDU_API_BASE/rest/2.0/xpan/file",
                mapOf(
                    "method" to "list",
                    "dir" to remoteDir,
                    "start" to start.toString(),
                    "limit" to limit.toString(),
                ),
                "列目录",
                allow = BAIDU_NOT_FOUND_ERRNOS,
            )
            val errno = errnoOf(payload)
            if (errno != null && errno in BAIDU_NOT_FOUND_ERRNOS) {
                return if (start == 0) null else result
            }
            val page = payload.optJSONArray("list") ?: break
            if (page.length() == 0) break
            for (i in 0 until page.length()) {
                page.optJSONObject(i)?.let { result.add(it) }
            }
            if (page.length() < limit) break
            start += page.length()
        }
        return result
    }

    private fun fileMetaBlocking(remotePath: String, dlink: Boolean): JSONObject? {
        val fields = linkedMapOf(
            "target" to JSONArray().put(remotePath).toString(),
        )
        if (dlink) fields["dlink"] = "1"
        val payload = baiduPostForm(
            "$BAIDU_API_BASE/rest/2.0/xpan/file",
            mapOf("method" to "filemetas"),
            fields,
            "查询文件",
            allow = BAIDU_NOT_FOUND_ERRNOS,
        )
        val topErrno = errnoOf(payload)
        if (topErrno != null && topErrno in BAIDU_NOT_FOUND_ERRNOS) return null
        val item = payload.optJSONArray("info")?.optJSONObject(0)
            ?: payload.optJSONArray("list")?.optJSONObject(0)
            ?: payload.optJSONObject("info")
            ?: return null
        val itemErrno = errnoOf(item)
        if (itemErrno != null && itemErrno in BAIDU_NOT_FOUND_ERRNOS) return null
        ensureBaiduOk(item, "查询文件")
        return item
    }

    private fun withAccessToken(dlink: String, token: String): String {
        val url = try {
            dlink.toHttpUrl()
        } catch (_: Exception) {
            throw ApiException("百度网盘下载地址无效")
        }
        return url.newBuilder().setQueryParameter("access_token", token).build().toString()
    }

    private fun openDownloadBlocking(
        remotePath: String,
        rangeHeader: String?,
        client: OkHttpClient,
    ): BaiduDownloadHandle {
        var forceRefresh = false
        for (attempt in 0..1) {
            if (forceRefresh) ticket(force = true)
            try {
                val meta = fileMetaBlocking(remotePath, dlink = true)
                    ?: throw BaiduFileNotFoundException("百度网盘文件不存在")
                val dlink = optString(meta, "dlink").orEmpty().trim()
                if (dlink.isEmpty()) throw ApiException("百度网盘未返回下载地址")
                val token = ticket().accessToken
                val url = withAccessToken(dlink, token)
                val builder = Request.Builder()
                    .url(url)
                    .header("User-Agent", BAIDU_USER_AGENT)
                    .header("Accept-Encoding", "identity")
                    .get()
                if (rangeHeader != null) builder.header("Range", rangeHeader)
                val response = try {
                    client.newCall(builder.build()).execute()
                } catch (e: IOException) {
                    throw ApiException("百度网盘下载失败：网络错误")
                }
                if (response.code == 401 || response.code == 403) {
                    response.close()
                    if (attempt == 0) {
                        forceRefresh = true
                        continue
                    }
                    throw ApiException("百度网盘授权已失效，请在服务端重新授权百度网盘")
                }
                if (!response.isSuccessful && response.code != 416) {
                    val code = response.code
                    response.close()
                    throw ApiException("百度网盘下载失败（HTTP $code）")
                }
                return BaiduDownloadHandle(response, jsonLong(meta, "size"))
            } catch (_: BaiduAuthException) {
                if (attempt == 0) {
                    forceRefresh = true
                    continue
                }
                throw ApiException("百度网盘授权已失效，请在服务端重新授权百度网盘")
            }
        }
        throw ApiException("百度网盘下载失败")
    }

    private fun downloadBytesBlocking(
        remotePath: String,
        client: OkHttpClient = downloadClient,
    ): ByteArray {
        val handle = openDownloadBlocking(remotePath, null, client)
        handle.response.use { response ->
            if (!response.isSuccessful) {
                throw ApiException("百度网盘下载失败（HTTP ${response.code}）")
            }
            val body = response.body ?: throw ApiException("百度网盘下载失败")
            return try {
                body.bytes()
            } catch (e: IOException) {
                throw ApiException("百度网盘下载失败：${e.message ?: "网络错误"}")
            }
        }
    }

    private fun parseListing(folder: String, rawItems: List<JSONObject>): List<ParsedMusicDraft> {
        val files = rawItems.map { item ->
            BaiduMusicFile(
                path = item.optString("path"),
                name = item.optString("name"),
                size = jsonLong(item, "size") ?: 0L,
                mtime = mtimeOf(item),
                isDir = (jsonLong(item, "isdir") ?: 0L) != 0L,
            )
        }
        return parseMusicDrafts(folder, files)
    }

    private fun applyCachedTags(item: MusicItem): MusicItem {
        val cache = musicCache ?: return item
        val cached = cache.info(item.id) ?: return item
        if (cached.version.isNullOrBlank() || cached.version != item.version) return item
        val file = cache.audioFile(item.id) ?: return item
        val tags = readAudioTags(file)
        if (!tags.hasTags && tags.duration == null) return item
        return item.copy(
            title = tags.title ?: item.title,
            artist = tags.artist ?: item.artist,
            album = tags.album,
            duration = tags.duration,
            hasTags = tags.hasTags,
        )
    }

    private fun applyNameOverride(item: MusicItem): MusicItem {
        val cache = musicCache ?: return item
        val override = cache.nameOverride(item.id) ?: return item
        if (!override.version.isNullOrBlank() && !item.version.isNullOrBlank() && override.version != item.version) {
            return item
        }
        return item.copy(
            title = override.title ?: item.title,
            artist = override.artist ?: item.artist,
            album = override.album ?: item.album,
            duration = override.duration ?: item.duration,
            hasTags = override.hasTags || item.hasTags,
        )
    }

    suspend fun list(): List<MusicItem> = withContext(Dispatchers.IO) {
        val folder = musicFolder()
        val raw = listDirBlocking(folder) ?: return@withContext emptyList()
        val drafts = parseListing(folder, raw)
        drafts.map { draft -> draft to applyNameOverride(applyCachedTags(draft.item)) }
            .sortedWith(
                compareByDescending<Pair<ParsedMusicDraft, MusicItem>> { it.first.mtime }
                    .thenByDescending { it.second.filename.orEmpty() }
            )
            .map { it.second }
    }

    suspend fun downloadLyrics(music: MusicItem): String? = withContext(Dispatchers.IO) {
        val remotePath = music.remotePath?.takeIf { it.isNotBlank() }
        val path = music.lrcPath?.takeIf { it.isNotBlank() }
            ?: remotePath?.let { sidecarPath(it, ".lrc") }
            ?: return@withContext null
        val bytes = try {
            downloadBytesBlocking(path)
        } catch (_: BaiduFileNotFoundException) {
            return@withContext null
        }
        decodeLrcBytes(bytes)
    }

    suspend fun downloadToFile(
        music: MusicItem,
        target: File,
        onProgress: ((Long, Long?) -> Unit)? = null,
    ): MusicDownloadResult = withContext(Dispatchers.IO) {
        val remotePath = music.remotePath?.takeIf { it.isNotBlank() }
            ?: throw ApiException("音乐文件缺少网盘路径")
        val expected = music.size?.takeIf { it > 0L }
        var existing = if (target.isFile) target.length().coerceAtLeast(0L) else 0L
        if (existing > 0L && expected != null && existing > expected) {
            target.delete()
            existing = 0L
        }
        if (existing > 0L && expected != null && existing == expected) {
            onProgress?.invoke(existing, expected)
            return@withContext MusicDownloadResult(version = music.version, size = existing)
        }
        val range = if (existing > 0L) "bytes=$existing-" else null
        val handle = try {
            openDownloadBlocking(remotePath, range, downloadClient)
        } catch (_: BaiduFileNotFoundException) {
            throw ApiException("百度网盘文件不存在")
        }
        handle.response.use { response ->
            if (response.code == 416 && existing > 0L) {
                val total = expected ?: handle.remoteSize
                if (total != null && existing >= total) {
                    onProgress?.invoke(existing, total)
                    return@use MusicDownloadResult(version = music.version, size = existing)
                }
                throw ApiException("下载音乐失败（HTTP 416）")
            }
            if (!response.isSuccessful) throw ApiException("下载音乐失败（HTTP ${response.code}）")
            val append = existing > 0L && response.code == 206
            if (!append && response.code != 200) {
                throw ApiException("下载音乐失败（HTTP ${response.code}）")
            }
            if (append) {
                val contentRange = response.header("Content-Range").orEmpty().trim()
                if (contentRange.isNotEmpty() && !contentRange.startsWith("bytes $existing-")) {
                    throw ApiException("下载音乐失败：服务器返回的分片范围不一致")
                }
            }
            val body = response.body ?: throw ApiException("下载音乐失败")
            val contentLength = body.contentLength().takeIf { it >= 0L }
            val total: Long? = when {
                response.code == 206 && contentLength != null -> existing + contentLength
                response.code == 206 -> expected ?: handle.remoteSize
                contentLength != null && contentLength > 0L -> contentLength
                else -> expected ?: handle.remoteSize
            }
            target.parentFile?.mkdirs()
            var received = if (append) existing else 0L
            var lastReport = 0L
            fun report(force: Boolean) {
                val now = System.currentTimeMillis()
                if (!force && now - lastReport < 100L) return
                lastReport = now
                onProgress?.invoke(received, total)
            }
            report(true)
            try {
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
            } catch (e: IOException) {
                throw ApiException("下载音乐失败：${e.message ?: "网络错误"}")
            }
            report(true)
            val validate = expected ?: handle.remoteSize
            if (validate != null && received != validate) {
                throw ApiException("下载音乐校验失败：文件大小不一致")
            }
            MusicDownloadResult(version = music.version, size = received)
        }
    }

    fun streamDataSourceFactory(music: MusicItem): DataSource.Factory {
        val remotePath = music.remotePath.orEmpty()
        return DataSource.Factory { BaiduStreamDataSource(remotePath) }
    }

    private inner class BaiduStreamDataSource(
        private val remotePath: String,
    ) : BaseDataSource(/* isNetwork= */ true) {
        private var response: Response? = null
        private var input: InputStream? = null
        private var bytesRemaining: Long = C.LENGTH_UNSET.toLong()
        private var opened = false
        private var activeDataSpec: DataSpec? = null
        private var uri: Uri = Uri.parse("baidu://music")

        private fun openError(message: String, dataSpec: DataSpec): HttpDataSource.HttpDataSourceException =
            HttpDataSource.HttpDataSourceException.createForIOException(
                IOException(message),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )

        override fun open(dataSpec: DataSpec): Long {
            if (remotePath.isBlank()) {
                throw openError("音乐文件缺少网盘路径", dataSpec)
            }
            transferInitializing(dataSpec)
            val position = dataSpec.position.coerceAtLeast(0L)
            val requestedLength = dataSpec.length
            val rangeHeader = when {
                position > 0L && requestedLength != C.LENGTH_UNSET.toLong() ->
                    "bytes=$position-${position + requestedLength - 1L}"
                position > 0L -> "bytes=$position-"
                requestedLength != C.LENGTH_UNSET.toLong() && requestedLength > 0L ->
                    "bytes=0-${requestedLength - 1L}"
                else -> null
            }
            val handle = try {
                openDownloadBlocking(remotePath, rangeHeader, streamClient)
            } catch (e: BaiduFileNotFoundException) {
                throw openError(e.message ?: "百度网盘文件不存在", dataSpec)
            } catch (e: ApiException) {
                throw openError(e.message ?: "在线播放失败", dataSpec)
            } catch (e: IOException) {
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    e,
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            val resp = handle.response
            if (resp.code == 416) {
                resp.close()
                throw openError("请求范围无效", dataSpec)
            }
            if (!resp.isSuccessful) {
                val code = resp.code
                val message = resp.message
                val headers = resp.headers.toMultimap()
                resp.close()
                throw HttpDataSource.InvalidResponseCodeException(
                    code,
                    message,
                    null,
                    headers,
                    dataSpec,
                    ByteArray(0),
                )
            }
            val body = resp.body
            if (body == null) {
                resp.close()
                throw openError("响应为空", dataSpec)
            }
            val stream = body.byteStream()
            try {
                val contentLength = body.contentLength().takeIf { it >= 0L }
                val remaining: Long = if (resp.code == 206) {
                    when {
                        requestedLength != C.LENGTH_UNSET.toLong() && contentLength != null ->
                            min(requestedLength, contentLength)
                        requestedLength != C.LENGTH_UNSET.toLong() -> requestedLength
                        contentLength != null -> contentLength
                        else -> C.LENGTH_UNSET.toLong()
                    }
                } else {
                    if (position > 0L) skipFully(stream, position)
                    val afterSkip = contentLength?.let { (it - position).coerceAtLeast(0L) }
                    when {
                        requestedLength != C.LENGTH_UNSET.toLong() && afterSkip != null ->
                            min(requestedLength, afterSkip)
                        requestedLength != C.LENGTH_UNSET.toLong() -> requestedLength
                        afterSkip != null -> afterSkip
                        else -> C.LENGTH_UNSET.toLong()
                    }
                }
                this.response = resp
                this.input = stream
                this.bytesRemaining = remaining
                this.activeDataSpec = dataSpec
                this.uri = dataSpec.uri
                this.opened = true
                transferStarted(dataSpec)
                return remaining
            } catch (e: IOException) {
                runCatching { stream.close() }
                runCatching { resp.close() }
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    e,
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (length == 0) return 0
            if (bytesRemaining == 0L) return C.RESULT_END_OF_INPUT
            val toRead = if (bytesRemaining == C.LENGTH_UNSET.toLong()) {
                length
            } else {
                min(length.toLong(), bytesRemaining).toInt()
            }
            val read = try {
                input?.read(buffer, offset, toRead) ?: C.RESULT_END_OF_INPUT
            } catch (e: IOException) {
                val spec = activeDataSpec
                if (spec != null) {
                    throw HttpDataSource.HttpDataSourceException.createForIOException(
                        e,
                        spec,
                        HttpDataSource.HttpDataSourceException.TYPE_READ,
                    )
                }
                throw e
            }
            if (read == C.RESULT_END_OF_INPUT) return C.RESULT_END_OF_INPUT
            if (bytesRemaining != C.LENGTH_UNSET.toLong()) {
                bytesRemaining -= read.toLong()
            }
            bytesTransferred(read)
            return read
        }

        override fun getUri(): Uri = uri

        override fun close() {
            val wasOpened = opened
            opened = false
            runCatching { input?.close() }
            runCatching { response?.close() }
            input = null
            response = null
            activeDataSpec = null
            bytesRemaining = C.LENGTH_UNSET.toLong()
            if (wasOpened) transferEnded()
        }

        private fun skipFully(stream: InputStream, bytesToSkip: Long) {
            var remaining = bytesToSkip
            val buffer = ByteArray(64 * 1024)
            while (remaining > 0L) {
                val read = stream.read(buffer, 0, min(buffer.size.toLong(), remaining).toInt())
                if (read < 0) throw IOException("Unexpected end of stream")
                remaining -= read.toLong()
            }
        }
    }

    private fun md5Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("MD5").digest(bytes)
            .joinToString("") { String.format(Locale.ROOT, "%02x", it) }

    private fun locateUpload(remotePath: String, uploadId: String): String {
        val payload = baiduGetJson(
            "$BAIDU_PCS_BASE/rest/2.0/pcs/file",
            mapOf(
                "method" to "locateupload",
                "appid" to "250528",
                "path" to remotePath,
                "uploadid" to uploadId,
                "upload_version" to "2.0",
            ),
            "获取上传域名",
        )
        var host = ""
        val servers = payload.optJSONArray("servers")
        if (servers != null) {
            for (i in 0 until servers.length()) {
                val server = servers.optJSONObject(i)?.optString("server").orEmpty().trim().trimEnd('/')
                if (server.startsWith("https://")) {
                    host = server
                    break
                }
            }
        }
        if (host.isEmpty()) {
            val rawHost = payload.optString("host").trim().trimEnd('/')
            if (rawHost.isNotEmpty()) {
                host = if (rawHost.startsWith("https://")) rawHost else "https://$rawHost"
            }
        }
        if (host.isEmpty()) throw ApiException("百度网盘未返回可用的上传域名")
        return host
    }

    private fun uploadBytes(remotePath: String, bytes: ByteArray) {
        if (bytes.isEmpty()) throw ApiException("上传内容为空")
        if (bytes.size.toLong() > BAIDU_UPLOAD_BLOCK_SIZE * BAIDU_MAX_UPLOAD_BLOCKS) {
            throw ApiException("文件超过百度网盘单文件 4GB 限制")
        }
        val blocks = ArrayList<ByteArray>()
        val md5s = ArrayList<String>()
        var offset = 0
        while (offset < bytes.size) {
            val end = min(bytes.size, offset + BAIDU_UPLOAD_BLOCK_SIZE.toInt())
            val block = bytes.copyOfRange(offset, end)
            blocks.add(block)
            md5s.add(md5Hex(block))
            offset = end
        }
        val blockListJson = JSONArray(md5s).toString()
        val pre = baiduPostForm(
            "$BAIDU_API_BASE/rest/2.0/xpan/file",
            mapOf("method" to "precreate"),
            linkedMapOf(
                "path" to remotePath,
                "size" to bytes.size.toString(),
                "isdir" to "0",
                "block_list" to blockListJson,
                "autoinit" to "1",
                "rtype" to "3",
            ),
            "预上传",
        )
        val uploadId = pre.optString("uploadid").trim()
        if (uploadId.isEmpty()) throw ApiException("百度网盘预上传未返回 uploadid")
        val neededArray = pre.optJSONArray("block_list")
        val neededIndexes = if (neededArray == null) {
            blocks.indices.toList()
        } else {
            (0 until neededArray.length())
                .map { neededArray.optInt(it, -1) }
                .filter { it in blocks.indices }
        }
        if (neededIndexes.isNotEmpty()) {
            val uploadHost = locateUpload(remotePath, uploadId)
            for (index in neededIndexes) {
                val block = blocks[index]
                val multipart = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart(
                        "file",
                        "part_$index",
                        block.toRequestBody("application/octet-stream".toMediaType()),
                    )
                    .build()
                val partResp = withBaiduToken("上传分片") { token ->
                    val url = buildUrl(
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
                    val request = Request.Builder()
                        .url(url)
                        .header("User-Agent", BAIDU_USER_AGENT)
                        .post(multipart)
                        .build()
                    val json = executeBaiduJson(request)
                    ensureBaiduOk(json, "上传分片")
                    json
                }
                val responseMd5 = partResp.optString("md5").trim()
                if (responseMd5.isNotEmpty() && !responseMd5.equals(md5s[index], ignoreCase = true)) {
                    throw ApiException("百度网盘分片校验失败")
                }
            }
        }
        baiduPostForm(
            "$BAIDU_API_BASE/rest/2.0/xpan/file",
            mapOf("method" to "create"),
            linkedMapOf(
                "path" to remotePath,
                "size" to bytes.size.toString(),
                "isdir" to "0",
                "block_list" to blockListJson,
                "uploadid" to uploadId,
                "rtype" to "3",
            ),
            "创建文件",
        )
    }

    private suspend fun resolveTargets(items: List<MusicItem>, targetId: String?): List<MusicItem> {
        val id = targetId?.trim().orEmpty()
        if (id.isNotEmpty()) {
            val found = items.firstOrNull { it.id == id }
                ?: list().firstOrNull { it.id == id }
                ?: throw ApiException("音乐不存在")
            return listOf(found)
        }
        return if (items.isNotEmpty()) items else list()
    }

    private fun failureTitle(item: MusicItem): String {
        val artist = item.artist?.trim().orEmpty()
        return if (artist.isNotEmpty()) "$artist - ${item.title}" else item.title
    }

    suspend fun fixNames(
        items: List<MusicItem>,
        targetId: String? = null,
    ): MusicAutoResult = withContext(Dispatchers.IO) {
        val targets = resolveTargets(items, targetId)
        if (targets.size > 200) throw ApiException("一次最多处理 200 首音乐")
        var success = 0
        var skipped = 0
        var failed = 0
        val failures = ArrayList<MusicAutoFailure>()
        for (item in targets) {
            currentCoroutineContext().ensureActive()
            try {
                val remotePath = item.remotePath?.takeIf { it.isNotBlank() }
                    ?: throw ApiException("音乐文件缺少网盘路径")
                val filename = item.filename?.takeIf { it.isNotBlank() }
                    ?: remotePath.substringAfterLast('/')
                val cache = musicCache
                val cachedAudio = cache?.audioFile(item.id)
                    ?.takeIf { cache.info(item.id)?.version == item.version }
                val tags = if (cachedAudio != null) {
                    readAudioTags(cachedAudio)
                } else {
                    val tempFile = cache?.newTempFile(item.id)
                        ?: File.createTempFile("music-tags-", ".audio")
                    try {
                        tempFile.writeBytes(downloadBytesBlocking(remotePath))
                        readAudioTags(tempFile)
                    } finally {
                        if (tempFile.exists()) tempFile.delete()
                    }
                }
                val corrected = correctedMusicNames(filename, tags)
                val duration = corrected.duration ?: item.duration
                cache?.saveNameOverride(
                    item.id,
                    MusicNameOverride(
                        version = item.version,
                        title = corrected.title,
                        artist = corrected.artist,
                        album = corrected.album,
                        duration = duration,
                        hasTags = corrected.hasTags,
                    ),
                )
                val changed = corrected.title != item.title ||
                    corrected.artist != item.artist ||
                    corrected.album != item.album ||
                    duration != item.duration
                if (changed || (!item.hasTags && corrected.hasTags)) {
                    success++
                } else {
                    skipped++
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                throw e
            } catch (e: Throwable) {
                failed++
                failures.add(MusicAutoFailure(item.id, failureTitle(item), e.message ?: "处理失败"))
            }
        }
        MusicAutoResult(
            total = targets.size,
            success = success,
            skipped = skipped,
            failed = failed,
            failures = failures,
        )
    }

    suspend fun autoLyrics(
        items: List<MusicItem>,
        targetId: String? = null,
        overwrite: Boolean = false,
    ): MusicAutoResult = withContext(Dispatchers.IO) {
        val targets = resolveTargets(items, targetId)
        if (targets.size > 500) throw ApiException("一次最多处理 500 首音乐")
        var success = 0
        var skipped = 0
        var failed = 0
        val failures = ArrayList<MusicAutoFailure>()
        for (item in targets) {
            currentCoroutineContext().ensureActive()
            if (item.hasLrc && !overwrite) {
                skipped++
                continue
            }
            try {
                val track = online.searchLyrics(item.title, item.artist, item.duration)
                    ?: throw ApiException("未找到匹配的歌词")
                val lyrics = track.lyrics?.trim().orEmpty()
                if (lyrics.isEmpty()) throw ApiException("未找到匹配的歌词")
                val remotePath = item.remotePath?.takeIf { it.isNotBlank() }
                    ?: throw ApiException("音乐文件缺少网盘路径")
                val lrcPath = item.lrcPath?.takeIf { it.isNotBlank() }
                    ?: sidecarPath(remotePath, ".lrc")
                uploadBytes(lrcPath, lyrics.toByteArray(Charsets.UTF_8))
                success++
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                throw e
            } catch (e: Throwable) {
                failed++
                failures.add(MusicAutoFailure(item.id, failureTitle(item), e.message ?: "处理失败"))
            }
        }
        MusicAutoResult(
            total = targets.size,
            success = success,
            skipped = skipped,
            failed = failed,
            failures = failures,
        )
    }

    suspend fun autoMetadata(
        items: List<MusicItem>,
        targetId: String? = null,
        overwrite: Boolean = false,
        writeLyrics: Boolean = true,
    ): MusicAutoResult = withContext(Dispatchers.IO) {
        val targets = resolveTargets(items, targetId)
        if (targets.size > 200) throw ApiException("一次最多处理 200 首音乐")
        var success = 0
        var skipped = 0
        var failed = 0
        val failures = ArrayList<MusicAutoFailure>()
        for (item in targets) {
            currentCoroutineContext().ensureActive()
            if (item.hasTags && !overwrite) {
                skipped++
                continue
            }
            try {
                var track = online.findTrack(
                    item.title,
                    item.artist,
                    item.duration,
                    requireLyrics = false,
                )
                if (track == null && writeLyrics) {
                    track = online.findTrack(
                        item.title,
                        item.artist,
                        item.duration,
                        requireLyrics = true,
                    )
                }
                if (track == null) throw ApiException("未找到匹配的在线曲目信息")
                val title = cleanMetaText(track.title)
                    ?: cleanMetaText(item.title)
                    ?: throw ApiException("在线元数据缺少歌名")
                val artist = cleanMetaText(track.artist) ?: cleanMetaText(item.artist)
                val album = cleanMetaText(track.album)
                val lyrics = track.lyrics?.trim()?.takeIf { it.isNotEmpty() }
                val remotePath = item.remotePath?.takeIf { it.isNotBlank() }
                    ?: throw ApiException("音乐文件缺少网盘路径")
                val filename = item.filename?.takeIf { it.isNotBlank() }
                    ?: remotePath.substringAfterLast('/')
                val ext = MusicCache.extensionOf(item.format, filename)
                    ?: filename.substringAfterLast('.', "audio")
                val audioBytes = downloadBytesBlocking(remotePath)
                val tempFile = musicCache?.newTempFile(item.id)
                    ?: File.createTempFile("music-tag-", ".$ext")
                try {
                    tempFile.writeBytes(audioBytes)
                    writeAudioTags(tempFile, title, artist, album, lyrics)
                    val editedBytes = tempFile.readBytes()
                    if (editedBytes.isEmpty()) throw ApiException("修改后的音频文件为空")
                    uploadBytes(remotePath, editedBytes)
                    val remote = runCatching { fileMetaBlocking(remotePath, dlink = false) }.getOrNull()
                    val remoteSize = remote?.let { jsonLong(it, "size") } ?: editedBytes.size.toLong()
                    val remoteMtime = remote?.let { mtimeOf(it) } ?: 0L
                    val newVersion = if (remoteMtime > 0L) {
                        musicVersionFor("m", filename, remoteSize, remoteMtime)
                    } else {
                        item.version
                    }
                    val cache = musicCache
                    if (cache != null) {
                        runCatching { cache.commit(item.id, tempFile, newVersion, ext) }
                    }
                } finally {
                    if (tempFile.exists()) tempFile.delete()
                }
                if (writeLyrics && !lyrics.isNullOrBlank() && (overwrite || !item.hasLrc)) {
                    try {
                        val lrcPath = item.lrcPath?.takeIf { it.isNotBlank() }
                            ?: sidecarPath(remotePath, ".lrc")
                        uploadBytes(lrcPath, lyrics.toByteArray(Charsets.UTF_8))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: UnauthorizedException) {
                        throw e
                    } catch (_: Throwable) {
                        // 歌词保存失败不影响音频标签写入
                    }
                }
                success++
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                throw e
            } catch (e: Throwable) {
                failed++
                failures.add(MusicAutoFailure(item.id, failureTitle(item), e.message ?: "处理失败"))
            }
        }
        MusicAutoResult(
            total = targets.size,
            success = success,
            skipped = skipped,
            failed = failed,
            failures = failures,
        )
    }
}
