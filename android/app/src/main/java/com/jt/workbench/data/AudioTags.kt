package com.jt.workbench.data

import org.jaudiotagger.audio.AudioFileIO
import org.jaudiotagger.tag.FieldKey
import java.io.File

internal data class AudioTagFields(
    val title: String? = null,
    val artist: String? = null,
    val album: String? = null,
    val duration: Int? = null,
    val hasTags: Boolean = false,
)

/** 读取音频文件自身的标签（标题/歌手/专辑/时长）；不支持或损坏时返回空字段。 */
internal fun readAudioTags(file: File): AudioTagFields {
    if (!file.isFile || file.length() <= 0L) return AudioTagFields()
    return runCatching {
        val audio = AudioFileIO.read(file)
        val tag = audio.tag
        val title = cleanMetaText(tag?.getFirst(FieldKey.TITLE))
        val artist = cleanMetaText(tag?.getFirst(FieldKey.ARTIST))
        val album = cleanMetaText(tag?.getFirst(FieldKey.ALBUM))
        val duration = audio.audioHeader?.trackLength?.takeIf { it > 0 }
        AudioTagFields(
            title = title,
            artist = artist,
            album = album,
            duration = duration,
            hasTags = title != null || artist != null || album != null,
        )
    }.getOrDefault(AudioTagFields())
}

/** 将曲目信息与歌词写入音频文件自身标签，尽量保留其它已有标签。 */
internal fun writeAudioTags(
    file: File,
    title: String,
    artist: String?,
    album: String?,
    lyrics: String?,
) {
    val audio = try {
        AudioFileIO.read(file)
    } catch (e: Throwable) {
        throw ApiException("读取音频元数据失败：${e.message ?: "未知错误"}")
    }
    try {
        val tag = audio.tagOrCreateAndSetDefault
        tag.setField(FieldKey.TITLE, title)
        if (!artist.isNullOrBlank()) tag.setField(FieldKey.ARTIST, artist)
        if (!album.isNullOrBlank()) tag.setField(FieldKey.ALBUM, album)
        if (!lyrics.isNullOrBlank()) tag.setField(FieldKey.LYRICS, lyrics)
        audio.commit()
    } catch (e: Throwable) {
        throw ApiException("写入音频标签失败：${e.message ?: "未知错误"}")
    }
}
