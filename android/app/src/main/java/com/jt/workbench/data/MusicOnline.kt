package com.jt.workbench.data

import com.jt.workbench.BuildConfig
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.IOException
import java.text.Normalizer
import java.util.Locale
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

data class OnlineTrack(
    val title: String,
    val artist: String?,
    val album: String?,
    val duration: Int?,
    val lyrics: String?,
    val synced: Boolean,
    val source: String?,
)

internal fun normalizeOnlineText(value: Any?): String {
    val text = Normalizer.normalize(value?.toString().orEmpty(), Normalizer.Form.NFKC)
        .lowercase(Locale.ROOT)
    return text.filter { it.isLetterOrDigit() }
}

internal fun baseTitle(value: Any?): String {
    val text = value?.toString().orEmpty().trim()
    val withoutBrackets = text.replace(Regex("""[\(\[（【].*?[\)\]）】]"""), " ")
    return withoutBrackets.split(Regex("""\s+-\s+"""), limit = 2).firstOrNull().orEmpty().trim()
}

internal fun titleForms(value: Any?): Set<String> {
    val forms = linkedSetOf<String>()
    val raw = value?.toString().orEmpty()
    for (candidate in listOf(raw, baseTitle(raw))) {
        val normalized = normalizeOnlineText(candidate)
        if (normalized.isNotEmpty()) forms.add(normalized)
    }
    val stripped = raw.replace(Regex("""(?i)\b(feat\.?|ft\.?)\s+.+$"""), "").trim()
    if (stripped.isNotEmpty()) {
        val normalized = normalizeOnlineText(stripped)
        if (normalized.isNotEmpty()) forms.add(normalized)
    }
    return forms
}

internal fun artistForms(value: Any?): Set<String> {
    val text = value?.toString().orEmpty().trim()
    if (text.isEmpty()) return emptySet()
    val pieces = text.split(
        Regex(
            """\s*(?:/|,|，|、|&|;|；|\bfeat\.?\b|\bft\.?\b)\s*""",
            RegexOption.IGNORE_CASE,
        )
    )
    val forms = linkedSetOf<String>()
    for (piece in listOf(text) + pieces) {
        val normalized = normalizeOnlineText(piece)
        if (normalized.isNotEmpty()) forms.add(normalized)
    }
    return forms
}

internal fun onlineDurationSeconds(value: Any?): Int? {
    if (value == null || value == JSONObject.NULL) return null
    val number = when (value) {
        is Number -> value.toDouble()
        is String -> value.trim().toDoubleOrNull()
        else -> null
    } ?: return null
    if (number.isNaN() || number.isInfinite() || number <= 0.0) return null
    return Math.round(number).toInt()
}

internal fun scoreOnlineCandidate(
    queryTitle: String,
    queryArtist: String?,
    queryDuration: Int?,
    candTitle: Any?,
    candArtist: Any?,
    candDuration: Int?,
    hasLyrics: Boolean,
    synced: Boolean,
): Double {
    val queryTitleForms = titleForms(queryTitle)
    val candTitleForms = titleForms(candTitle)
    if (queryTitleForms.isEmpty() || candTitleForms.isEmpty()) return -1.0
    var titleScore = 0.0
    if (queryTitleForms.intersect(candTitleForms).isNotEmpty()) {
        titleScore = 100.0
    } else {
        for (q in queryTitleForms) {
            for (c in candTitleForms) {
                if (q.length >= 2 && c.length >= 2 && (q.contains(c) || c.contains(q))) {
                    titleScore = max(titleScore, 65.0)
                }
            }
        }
    }
    if (titleScore <= 0.0) return -1.0
    var score = titleScore
    if (!queryArtist.isNullOrBlank()) {
        val queryArtists = artistForms(queryArtist)
        val candArtists = artistForms(candArtist)
        when {
            queryArtists.intersect(candArtists).isNotEmpty() -> score += 50.0
            queryArtists.any { a ->
                candArtists.any { b ->
                    a.length >= 2 && b.length >= 2 && (a.contains(b) || b.contains(a))
                }
            } -> score += 25.0
            else -> score -= 35.0
        }
    }
    if (queryDuration != null && queryDuration > 0 && candDuration != null && candDuration > 0) {
        val diff = abs(queryDuration - candDuration)
        score += when {
            diff <= 2 -> 18.0
            diff <= 5 -> 12.0
            diff <= 10 -> 6.0
            diff > 30 -> -10.0
            else -> 0.0
        }
    }
    if (hasLyrics) {
        score += 4.0
        if (synced) score += 2.0
    }
    return score
}

internal fun plainToLrc(plain: String, duration: Int?): String {
    val lines = plain.split(Regex("""\r\n|\r|\n"""))
        .map { it.trim() }
        .filter { it.isNotEmpty() }
    if (lines.isEmpty()) return ""
    var total = (duration ?: 0).toDouble()
    if (total <= 0.0) total = max(lines.size * 4.0, 4.0)
    val step = max(1.5, min(8.0, (total - 1.0) / max(lines.size, 1)))
    return lines.mapIndexed { index, line ->
        val seconds = 1.0 + index * step
        val minutes = (seconds / 60.0).toInt()
        val remain = seconds - minutes * 60
        String.format(Locale.US, "[%02d:%05.2f]%s", minutes, remain, line)
    }.joinToString("\n")
}

internal fun cleanOnlineLyrics(raw: Any?, duration: Int?): Pair<String?, Boolean> {
    val text = raw?.toString().orEmpty().trim()
    if (text.isEmpty()) return null to false
    val normalized = text.replace("\r\n", "\n").replace("\r", "\n").replace("\uFEFF", "").trim()
    if (normalized.isEmpty() || normalized.contains('\u0000') || normalized.length > 500_000) {
        return null to false
    }
    if (Regex("""\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]""").containsMatchIn(normalized)) {
        return normalized to true
    }
    val converted = plainToLrc(normalized, duration)
    return (converted.ifBlank { null }) to false
}

class MusicOnline(
    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build(),
) {
    private val userAgent = "jt-workbench/${BuildConfig.VERSION_NAME} (https://github.com/jiangood/jt_workbench)"

    private fun optString(obj: JSONObject, key: String): String? =
        if (!obj.has(key) || obj.isNull(key)) null else obj.optString(key)

    private fun arrItems(value: Any?): List<JSONObject> {
        val arr = value as? JSONArray ?: return emptyList()
        val result = ArrayList<JSONObject>(arr.length())
        for (i in 0 until arr.length()) {
            arr.optJSONObject(i)?.let { result.add(it) }
        }
        return result
    }

    private fun getJson(
        url: String,
        params: Map<String, String>,
        headers: Map<String, String> = emptyMap(),
    ): Any {
        val urlBuilder = url.toHttpUrl().newBuilder()
        params.forEach { (key, value) -> urlBuilder.addQueryParameter(key, value) }
        val requestBuilder = Request.Builder()
            .url(urlBuilder.build())
            .get()
            .header("User-Agent", userAgent)
            .header("Accept", "application/json")
        headers.forEach { (key, value) -> requestBuilder.header(key, value) }
        val response = try {
            client.newCall(requestBuilder.build()).execute()
        } catch (e: IOException) {
            throw ApiException("在线搜索失败：网络错误")
        }
        response.use { resp ->
            if (resp.code >= 400) throw ApiException("在线搜索失败（HTTP ${resp.code}）")
            val raw = try {
                resp.body?.string().orEmpty()
            } catch (e: IOException) {
                throw ApiException("在线搜索失败：网络错误")
            }
            return try {
                JSONTokener(raw).nextValue()
            } catch (e: Exception) {
                throw ApiException("在线搜索返回数据异常")
            }
        }
    }

    private fun searchLrclib(
        title: String,
        artist: String?,
        duration: Int?,
        requireLyrics: Boolean,
    ): OnlineTrack? {
        val params = linkedMapOf("track_name" to title)
        if (!artist.isNullOrBlank()) params["artist_name"] = artist
        var candidates = arrItems(getJson("$LRCLIB_API/search", params))
        if (candidates.isEmpty() && !artist.isNullOrBlank()) {
            candidates = arrItems(
                getJson("$LRCLIB_API/search", mapOf("q" to "$artist $title".trim()))
            )
        }
        var best: Pair<Double, OnlineTrack>? = null
        for (cand in candidates) {
            val candTitle = (optString(cand, "trackName").orEmpty().ifBlank {
                optString(cand, "name").orEmpty()
            }).trim()
            val candArtist = optString(cand, "artistName")?.trim()?.takeIf { it.isNotEmpty() }
            val candDuration = onlineDurationSeconds(cand.opt("duration"))
            val syncedRaw = optString(cand, "syncedLyrics").orEmpty().trim()
            val plainRaw = optString(cand, "plainLyrics").orEmpty().trim()
            val instrumental = cand.optBoolean("instrumental", false)
            var lyrics: String? = null
            var synced = false
            if (instrumental) {
                if (requireLyrics) continue
            } else {
                val cleaned = cleanOnlineLyrics(syncedRaw.ifBlank { plainRaw }, candDuration)
                lyrics = cleaned.first
                synced = cleaned.second
            }
            if (requireLyrics && lyrics.isNullOrBlank()) continue
            val score = scoreOnlineCandidate(
                title,
                artist,
                duration,
                candTitle,
                candArtist,
                candDuration,
                hasLyrics = !lyrics.isNullOrBlank(),
                synced = synced,
            )
            if (score < 55.0) continue
            val album = optString(cand, "albumName")?.trim()?.takeIf { it.isNotEmpty() }
            val entry = OnlineTrack(
                title = candTitle.ifBlank { title },
                artist = candArtist ?: artist,
                album = album,
                duration = candDuration,
                lyrics = lyrics,
                synced = synced,
                source = "lrclib",
            )
            if (best == null || score > best.first) best = score to entry
        }
        return best?.second
    }

    private fun neteaseLyric(songId: Any?): String? {
        if (songId == null || songId == JSONObject.NULL) return null
        val payload = getJson(
            "$NETEASE_API/song/lyric",
            mapOf("id" to songId.toString(), "lv" to "1", "kv" to "1", "tv" to "-1"),
            headers = mapOf("Referer" to "https://music.163.com/"),
        ) as? JSONObject ?: return null
        for (key in listOf("lrc", "klyric")) {
            val section = payload.optJSONObject(key) ?: continue
            val lyric = optString(section, "lyric").orEmpty().trim()
            if (lyric.isNotEmpty()) return lyric
        }
        return null
    }

    private fun searchNetease(
        title: String,
        artist: String?,
        duration: Int?,
        requireLyrics: Boolean,
    ): OnlineTrack? {
        val query = if (artist.isNullOrBlank()) title else "$title $artist".trim()
        val payload = getJson(
            "$NETEASE_API/search/get/web",
            mapOf("s" to query, "type" to "1", "limit" to "10", "offset" to "0"),
            headers = mapOf("Referer" to "https://music.163.com/"),
        ) as? JSONObject ?: return null
        val songs = payload.optJSONObject("result")?.optJSONArray("songs") ?: return null
        data class Ranked(
            val score: Double,
            val id: Any?,
            val title: String,
            val artist: String?,
            val album: String?,
            val duration: Int?,
        )
        val ranked = ArrayList<Ranked>()
        for (i in 0 until songs.length()) {
            val song = songs.optJSONObject(i) ?: continue
            val artistsRaw = song.optJSONArray("artists") ?: song.optJSONArray("ar")
            val artistNames = ArrayList<String>()
            if (artistsRaw != null) {
                for (j in 0 until artistsRaw.length()) {
                    val item = artistsRaw.optJSONObject(j) ?: continue
                    val name = optString(item, "name").orEmpty().trim()
                    if (name.isNotEmpty()) artistNames.add(name)
                }
            }
            val candArtist = artistNames.joinToString(" / ").ifEmpty { null }
            val albumRaw = song.optJSONObject("album") ?: song.optJSONObject("al")
            val album = albumRaw?.let { optString(it, "name") }?.trim()?.takeIf { it.isNotEmpty() }
            val rawDuration = song.opt("duration")?.takeIf {
                it != JSONObject.NULL && (it !is Number || it.toDouble() > 0.0)
            } ?: song.opt("dt")
            val candDuration = onlineDurationSeconds(rawDuration)
            val candTitle = song.optString("name")
            val score = scoreOnlineCandidate(
                title,
                artist,
                duration,
                candTitle,
                candArtist,
                candDuration,
                hasLyrics = true,
                synced = true,
            )
            if (score < 55.0) continue
            ranked.add(
                Ranked(
                    score = score,
                    id = song.opt("id"),
                    title = candTitle.ifBlank { title },
                    artist = candArtist,
                    album = album,
                    duration = candDuration,
                )
            )
        }
        ranked.sortByDescending { it.score }
        for (entry in ranked.take(3)) {
            val raw = neteaseLyric(entry.id) ?: continue
            val cleaned = cleanOnlineLyrics(raw, entry.duration)
            val lyrics = cleaned.first
            if (requireLyrics && lyrics.isNullOrBlank()) continue
            return OnlineTrack(
                title = entry.title,
                artist = entry.artist,
                album = entry.album,
                duration = entry.duration,
                lyrics = lyrics,
                synced = cleaned.second,
                source = "netease",
            )
        }
        return null
    }

    fun findTrack(
        title: String,
        artist: String? = null,
        duration: Int? = null,
        requireLyrics: Boolean = false,
    ): OnlineTrack? {
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) return null
        val cleanArtist = artist?.trim()?.takeIf { it.isNotEmpty() }
        val errors = ArrayList<String>()
        var found: OnlineTrack? = null
        val providers: List<(String, String?, Int?, Boolean) -> OnlineTrack?> = listOf(
            ::searchLrclib,
            ::searchNetease,
        )
        for (provider in providers) {
            val result = try {
                provider(cleanTitle, cleanArtist, duration, requireLyrics)
            } catch (e: ApiException) {
                errors.add(e.message ?: "在线搜索失败")
                continue
            }
            if (result != null) {
                val existing = found
                if (existing == null) {
                    found = result
                } else if (existing.lyrics.isNullOrBlank() && !result.lyrics.isNullOrBlank()) {
                    found = existing.copy(
                        lyrics = result.lyrics,
                        synced = result.synced,
                        source = result.source,
                    )
                }
                if (!requireLyrics || !result.lyrics.isNullOrBlank()) return result
            }
        }
        if (found != null) return found
        if (errors.size == 2) throw ApiException(errors.last())
        return null
    }

    fun searchLyrics(title: String, artist: String? = null, duration: Int? = null): OnlineTrack? =
        findTrack(title, artist, duration, requireLyrics = true)

    companion object {
        private const val LRCLIB_API = "https://lrclib.net/api"
        private const val NETEASE_API = "https://music.163.com/api"
    }
}
