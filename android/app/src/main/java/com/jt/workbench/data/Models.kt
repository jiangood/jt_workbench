package com.jt.workbench.data

import java.security.MessageDigest
import java.util.Locale

data class UserInfo(
    val id: String,
    val name: String,
    val account: String,
    val permissions: List<String> = emptyList(),
) {
    fun hasPermission(code: String): Boolean =
        permissions.contains("*") || permissions.contains(code)
}

data class Attachment(
    val objectName: String,
    val name: String,
    val size: Long?,
)

data class NoteItem(
    val id: String,
    val title: String,
    val content: String?,
    val folderId: String?,
    val folderName: String?,
    val encrypted: Boolean,
    val starred: Boolean,
    val deletedAt: String?,
    val updateTime: String?,
    val createTime: String?,
    val attachments: List<Attachment> = emptyList(),
)

data class NoteFolder(
    val id: String,
    val name: String,
)

data class ReminderItem(
    val id: String,
    val title: String,
    val description: String?,
    val type: String?,
    val lunar: Boolean,
    val lunarMonth: Int?,
    val lunarDay: Int?,
    val lunarLeap: Boolean,
    val eventDate: String?,
    val remindOffsets: Int?,
    val remindOffsetsJson: String?,
    val remindAt: String?,
    val enabled: Boolean,
    val status: String?,
    val countdownDays: Int?,
    val nextOccurrenceDate: String?,
    val lastError: String?,
)


data class NetdiskItem(
    val path: String,
    val name: String,
    val isDir: Boolean,
    val size: Long,
    val mtime: Long?,
    val updateTime: String?,
)

data class BookItem(
    val id: String,
    val title: String,
    val status: String?,
    val progress: Int,
    val format: String? = null,
    val filename: String?,
    val size: Long?,
    val lastReadAt: Long?,
    val updateTime: String?,
    val version: String?,
    /** 非空时表示书籍来自网盘文件（目前支持网盘 EPUB 直接阅读），而非「书籍」目录书库。 */
    val netdiskPath: String? = null,
) {
    val isPdf: Boolean
        get() = format.equals("pdf", ignoreCase = true) ||
            filename?.endsWith(".pdf", ignoreCase = true) == true
}

fun isNetdiskEpubName(name: String): Boolean =
    name.lowercase(Locale.ROOT).endsWith(".epub") && !name.startsWith(".")

/** 网盘 EPUB 使用稳定的本地缓存/阅读位置 key，避免中文或同名路径在安全化后冲突。 */
fun netdiskBookId(path: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(path.toByteArray(Charsets.UTF_8))
    return "netdisk-" + digest.joinToString("") { byte -> "%02x".format(byte) }.take(32)
}

fun netdiskEpubBook(item: NetdiskItem): BookItem {
    val lower = item.name.lowercase(Locale.ROOT)
    val title = if (lower.endsWith(".epub")) item.name.dropLast(5).ifBlank { item.name } else item.name
    val version = listOfNotNull(item.size.toString(), item.updateTime, item.mtime?.toString()).joinToString(":")
    return BookItem(
        id = netdiskBookId(item.path),
        title = title,
        status = "reading",
        progress = 0,
        format = "epub",
        filename = item.name,
        size = item.size,
        lastReadAt = null,
        updateTime = item.updateTime,
        version = version,
        netdiskPath = item.path,
    )
}

data class BookDownloadResult(
    val version: String?,
    val size: Long,
)

data class MusicItem(
    val id: String,
    val title: String,
    val artist: String?,
    val album: String?,
    val duration: Int?,
    val format: String?,
    val filename: String?,
    val size: Long?,
    val updateTime: String?,
    val version: String?,
    val hasLrc: Boolean = false,
    val lrcFilename: String? = null,
    val lrcSize: Long? = null,
    val lrcVersion: String? = null,
    val remotePath: String? = null,
    val lrcPath: String? = null,
    val hasTags: Boolean = false,
)

data class MusicDownloadResult(
    val version: String?,
    val size: Long,
)


data class LyricUploadFailure(
    val filename: String,
    val message: String,
)

data class LyricUploadResult(
    val total: Int,
    val success: Int,
    val failures: List<LyricUploadFailure>,
)

data class MusicAutoFailure(
    val id: String,
    val title: String,
    val message: String,
)

data class MusicAutoResult(
    val total: Int,
    val success: Int,
    val skipped: Int,
    val failed: Int,
    val failures: List<MusicAutoFailure> = emptyList(),
    val updatedItem: MusicItem? = null,
)

data class MusicFixNamePreview(
    val title: String,
    val artist: String?,
    val album: String?,
    val duration: Int?,
    val hasTags: Boolean,
    val currentFilename: String,
    val filename: String,
    val changed: Boolean,
)

data class ZsxqPageResult(
    val items: List<ZsxqTopicItem>,
    val hasMore: Boolean,
)

data class ZsxqTopicItem(
    val id: String,
    val topicId: String,
    val groupId: String?,
    val author: String?,
    val digest: String?,
    val articleTitle: String?,
    val articleContent: String?,
    val sourceCreateTime: String?,
    val type: String?,
    val images: String? = null,
    val articleUrl: String? = null,
    val cover: String? = null,
    val digested: Boolean = false,
    val likesCount: Int = 0,
    val commentCount: Int = 0,
    val hasOwnerComment: Boolean = false,
    val questionee: String? = null,
    val questionText: String? = null,
    val answerOwner: String? = null,
    val answerText: String? = null,
    val answered: Boolean = false,
)

data class ZsxqColumnItem(
    val id: String,
    val columnId: String,
    val groupId: String?,
    val name: String,
    val description: String?,
    val topicsCount: Int,
    val coverUrl: String?,
)

data class ZsxqColumnTocItem(
    val id: String,
    val title: String?,
    val sourceCreateTime: String?,
)

data class ZsxqCommentItem(
    val id: String,
    val parent: String?,
    val replyTo: String?,
    val author: String?,
    val text: String?,
    val images: List<String> = emptyList(),
    val time: String?,
    val owner: Boolean = false,
)

data class ZsxqFileItem(
    val fileId: String,
    val name: String?,
    val size: Long?,
    val contentType: String?,
    val stored: Boolean = false,
)
