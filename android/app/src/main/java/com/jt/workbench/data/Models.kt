package com.jt.workbench.data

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
    val author: String?,
    val status: String?,
    val progress: Int,
    val category: String?,
    val coverUrl: String?,
    val format: String? = null,
    val filename: String?,
    val size: Long?,
    val lastReadAt: Long?,
    val updateTime: String?,
    val version: String?,
) {
    val isPdf: Boolean
        get() = format.equals("pdf", ignoreCase = true) ||
            filename?.endsWith(".pdf", ignoreCase = true) == true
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
