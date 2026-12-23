package com.jt.workbench.data

import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

internal val AUDIO_EXTENSIONS = setOf(
    "mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "wma", "ape", "aif", "aiff",
)

internal data class BaiduMusicFile(
    val path: String,
    val name: String,
    val size: Long,
    val mtime: Long,
    val isDir: Boolean = false,
)

internal data class ParsedMusicDraft(
    val item: MusicItem,
    val mtime: Long,
)

internal fun sha1Hex(text: String): String =
    MessageDigest.getInstance("SHA-1").digest(text.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) }

internal fun audioExtensionOf(name: String?): String? {
    val base = name.orEmpty().trim()
    if (!base.contains('.')) return null
    val ext = base.substringAfterLast('.').trim().lowercase(Locale.ROOT)
    return ext.takeIf { it in AUDIO_EXTENSIONS }
}

/** 与后端 services/music.py 的 title_artist_from_filename 保持一致；统一约定 `歌名 - 歌手`。 */
internal fun titleArtistFromFilename(filename: String?): Pair<String, String?> {
    val base = filename.orEmpty().trim().replace(Regex("\\.[^.]+$"), "").trim()
    if (base.isEmpty()) return "未命名音乐" to null
    if (base.contains(" - ")) {
        val parts = base.split(" - ", limit = 2)
        val title = parts[0].trim()
        val artist = parts.getOrElse(1) { "" }.trim()
        if (title.isNotEmpty()) return title to artist.ifEmpty { null }
    }
    return base to null
}

internal data class CorrectedMusicNames(
    val title: String,
    val artist: String?,
    val album: String?,
    val duration: Int?,
    val hasTags: Boolean,
)

/** 纠正曲目名称时优先采用音频自身标签，缺失字段再回退到文件名解析结果。 */
internal fun correctedMusicNames(filename: String?, tags: AudioTagFields): CorrectedMusicNames {
    val (fileTitle, fileArtist) = titleArtistFromFilename(filename)
    return CorrectedMusicNames(
        title = cleanMetaText(tags.title) ?: fileTitle,
        artist = cleanMetaText(tags.artist) ?: fileArtist,
        album = cleanMetaText(tags.album),
        duration = tags.duration,
        hasTags = tags.hasTags,
    )
}

internal fun sanitizeFilenamePart(value: String): String {
    val cleaned = buildString {
        for (ch in value) {
            append(
                when (ch) {
                    '/', '\\', ':', '*', '?', '"', '<', '>', '|' -> '_'
                    else -> if (ch.isISOControl()) '_' else ch
                },
            )
        }
    }
    return cleaned.trim().replace(Regex("\\s+"), " ").trim('.', ' ')
}

internal fun correctedMusicFilename(filename: String?, title: String, artist: String?): String {
    val safeTitle = sanitizeFilenamePart(title)
    val safeArtist = artist?.let(::sanitizeFilenamePart)?.takeIf { it.isNotEmpty() }
    val stem = when {
        safeTitle.isNotEmpty() && safeArtist != null -> "$safeTitle - $safeArtist"
        safeTitle.isNotEmpty() -> safeTitle
        safeArtist != null -> safeArtist
        else -> "未命名音乐"
    }
    val name = filename.orEmpty().trim()
    val dot = name.lastIndexOf('.')
    val ext = if (dot > 0 && dot < name.length - 1) name.substring(dot + 1).trim() else ""
    return if (ext.isEmpty()) stem else "$stem.$ext"
}

internal fun musicKeyForFilename(filename: String): String = "baidu:音乐/$filename"

internal fun musicIdForFilename(filename: String): String =
    "m" + sha1Hex(musicKeyForFilename(filename)).take(20)

internal fun musicVersionFor(prefix: String, filename: String, size: Long, mtime: Long): String {
    val key = musicKeyForFilename(filename)
    return "$prefix-" + sha1Hex("$key:$size:$mtime").take(16)
}

internal fun sidecarPath(remotePath: String, suffix: String): String {
    val slash = remotePath.lastIndexOf('/')
    val parent = if (slash >= 0) remotePath.substring(0, slash) else ""
    val name = if (slash >= 0) remotePath.substring(slash + 1) else remotePath
    val dotted = name.lastIndexOf('.')
    val stem = if (dotted > 0) name.substring(0, dotted) else name
    return if (parent.isEmpty()) "$stem$suffix" else "$parent/$stem$suffix"
}

internal fun formatServerTime(seconds: Long?): String? {
    if (seconds == null || seconds <= 0L) return null
    return runCatching {
        SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date(seconds * 1000L))
    }.getOrNull()
}

/** 与后端 services/music_library.py 的目录扫描规则保持一致。 */
internal fun parseMusicDrafts(folder: String, rawItems: List<BaiduMusicFile>): List<ParsedMusicDraft> {
    val files = LinkedHashMap<String, BaiduMusicFile>()
    for (item in rawItems) {
        if (item.isDir) continue
        val path = item.path
        if (!path.startsWith("$folder/")) continue
        val name = path.substring(folder.length + 1)
        if (name.isEmpty() || name.contains('/') || name.startsWith(".")) continue
        files[name] = item
    }
    val lrcByStem = HashMap<String, Pair<String, BaiduMusicFile>>()
    for ((name, item) in files) {
        if (name.lowercase(Locale.ROOT).endsWith(".lrc")) {
            val stem = name.substring(0, name.length - 4).lowercase(Locale.ROOT)
            lrcByStem[stem] = name to item
        }
    }
    val drafts = ArrayList<ParsedMusicDraft>()
    for ((name, item) in files) {
        val ext = audioExtensionOf(name) ?: continue
        val (parsedTitle, parsedArtist) = titleArtistFromFilename(name)
        val stem = if (name.length > ext.length) {
            name.substring(0, name.length - ext.length - 1)
        } else {
            name
        }
        val stemKey = stem.lowercase(Locale.ROOT)
        val lrc = lrcByStem[stemKey]
        val lrcName = lrc?.first
        val lrcItem = lrc?.second
        val size = item.size
        val mtime = item.mtime
        val lrcSize = lrcItem?.size ?: 0L
        val lrcMtime = lrcItem?.mtime ?: 0L
        val remotePath = "$folder/$name"
        val lrcPath = lrcName?.let { "$folder/$it" }
        val music = MusicItem(
            id = musicIdForFilename(name),
            title = parsedTitle,
            artist = parsedArtist,
            album = null,
            duration = null,
            format = ext,
            filename = name,
            size = size,
            updateTime = formatServerTime(mtime),
            version = musicVersionFor("m", name, size, mtime),
            hasLrc = lrcItem != null,
            lrcFilename = lrcName,
            lrcSize = lrcItem?.size,
            lrcVersion = if (lrcName != null && lrcItem != null) {
                musicVersionFor("lrc", lrcName, lrcSize, lrcMtime)
            } else null,
            remotePath = remotePath,
            lrcPath = lrcPath,
        )
        drafts.add(ParsedMusicDraft(music, mtime))
    }
    return drafts
}

internal fun filterMusic(items: List<MusicItem>, keyword: String?): List<MusicItem> {
    val query = keyword.orEmpty().trim().lowercase(Locale.ROOT)
    if (query.isEmpty()) return items
    return items.filter { item ->
        listOfNotNull(item.title, item.artist, item.album, item.filename).any { value ->
            value.lowercase(Locale.ROOT).contains(query)
        }
    }
}

internal fun decodeLrcBytes(bytes: ByteArray): String {
    if (bytes.isEmpty()) throw ApiException("歌词文件为空")
    if (bytes.size > 2 * 1024 * 1024) throw ApiException("歌词文件过大")
    val encodings = listOf("UTF-8", "GB18030", "BIG5")
    var text: String? = null
    for (name in encodings) {
        val decoded = runCatching {
            val decoder = Charset.forName(name).newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
            decoder.decode(java.nio.ByteBuffer.wrap(bytes)).toString()
        }.getOrNull()
        if (decoded != null) {
            text = decoded
            break
        }
    }
    val value = text ?: throw ApiException("歌词文件编码不支持，请使用 UTF-8")
    val normalized = value.replace("\r\n", "\n").replace("\r", "\n").replace("\uFEFF", "").trim()
    if (normalized.isEmpty()) throw ApiException("歌词文件为空")
    if (normalized.contains('\u0000')) throw ApiException("歌词文件包含非法字符")
    if (normalized.length > 500_000) throw ApiException("歌词内容过长")
    return normalized
}

internal fun cleanMetaText(value: String?, maxLength: Int = 256): String? {
    if (value == null) return null
    val cleaned = value.trim().replace(Regex("\\s+"), " ")
    return cleaned.take(maxLength).ifEmpty { null }
}

internal fun cleanMetaDuration(value: Any?): Int? {
    if (value == null || value == org.json.JSONObject.NULL) return null
    val number = when (value) {
        is Number -> value.toDouble()
        is String -> value.trim().toDoubleOrNull()
        else -> null
    } ?: return null
    if (number.isNaN() || number.isInfinite()) return null
    val rounded = Math.round(number)
    if (rounded <= 0L || rounded > Int.MAX_VALUE) return null
    return rounded.toInt()
}
