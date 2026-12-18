package com.jt.workbench.data

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.Properties
import java.util.UUID
import java.util.zip.ZipFile

data class CachedBook(
    val bookId: String,
    val version: String?,
    val size: Long,
    val cachedAt: Long,
)

/**
 * 书籍整本离线缓存：EPUB 持久化保存在应用私有 files/books 目录，不随系统清理 cacheDir 丢失。
 * 每本书一个 `<id>.epub` 与 `<id>.meta` 元数据文件，写入时先落临时文件并校验 EPUB，再原子替换。
 */
class BookCache(private val rootDir: File) {
    fun epubFile(bookId: String): File = File(rootDir, "${safeId(bookId)}.epub")

    private fun metaFile(bookId: String): File = File(rootDir, "${safeId(bookId)}.meta")

    fun newTempFile(bookId: String): File {
        rootDir.mkdirs()
        return File(rootDir, "${safeId(bookId)}.tmp-${UUID.randomUUID()}")
    }

    fun isCached(bookId: String): Boolean {
        val file = epubFile(bookId)
        return file.isFile && file.length() > 0
    }

    fun info(bookId: String): CachedBook? {
        val file = epubFile(bookId)
        if (!file.isFile || file.length() <= 0L) return null
        val props = readMeta(metaFile(bookId))
        return CachedBook(
            bookId = bookId,
            version = props?.getProperty("version")?.takeIf { it.isNotBlank() },
            size = file.length(),
            cachedAt = props?.getProperty("cachedAt")?.toLongOrNull() ?: 0L,
        )
    }

    /**
     * 把下载完成的临时文件提交为正式缓存。成功前不会破坏已有缓存；
     * 文件为空或不是合法 EPUB（缺少 META-INF/container.xml）时抛出异常并保留临时文件供调用方清理。
     */
    fun commit(bookId: String, tempFile: File, version: String?): CachedBook {
        if (!tempFile.isFile || tempFile.length() <= 0L) {
            throw IOException("下载的文件为空")
        }
        validateEpub(tempFile)
        rootDir.mkdirs()
        val target = epubFile(bookId)
        val backup = if (target.exists()) File(rootDir, "${safeId(bookId)}.bak-${UUID.randomUUID()}") else null
        if (backup != null && !target.renameTo(backup)) {
            throw IOException("保存缓存失败：无法替换旧文件")
        }
        if (!tempFile.renameTo(target)) {
            if (backup != null) backup.renameTo(target)
            throw IOException("保存缓存失败")
        }
        backup?.delete()
        val entry = CachedBook(
            bookId = bookId,
            version = version?.trim()?.takeIf { it.isNotEmpty() },
            size = target.length(),
            cachedAt = System.currentTimeMillis(),
        )
        writeMeta(metaFile(bookId), entry)
        return entry
    }

    fun remove(bookId: String) {
        val prefix = "${safeId(bookId)}."
        epubFile(bookId).delete()
        metaFile(bookId).delete()
        rootDir.listFiles()
            ?.filter { it.name.startsWith(prefix) && (it.name.contains(".tmp-") || it.name.contains(".bak-")) }
            ?.forEach { it.delete() }
    }

    private fun validateEpub(file: File) {
        try {
            ZipFile(file).use { zip ->
                if (zip.getEntry("META-INF/container.xml") == null) {
                    throw IllegalArgumentException("下载的文件不是有效的 EPUB")
                }
            }
        } catch (e: IllegalArgumentException) {
            throw e
        } catch (e: Exception) {
            throw IllegalArgumentException("下载的文件不是有效的 EPUB", e)
        }
    }

    private fun readMeta(file: File): Properties? {
        if (!file.isFile) return null
        return runCatching {
            Properties().apply { FileInputStream(file).use { load(it) } }
        }.getOrNull()
    }

    private fun writeMeta(file: File, entry: CachedBook) {
        try {
            val tmp = File(rootDir, "${file.name}.tmp-${UUID.randomUUID()}")
            FileOutputStream(tmp).use { out ->
                val props = Properties()
                entry.version?.let { props.setProperty("version", it) }
                props.setProperty("size", entry.size.toString())
                props.setProperty("cachedAt", entry.cachedAt.toString())
                props.store(out, null)
            }
            if (file.exists()) file.delete()
            if (!tmp.renameTo(file)) tmp.delete()
        } catch (_: Exception) {
            // 元数据写入失败不影响本地缓存正文使用（版本信息按未知处理）
        }
    }

    private fun safeId(bookId: String): String {
        val cleaned = bookId.replace(Regex("[^A-Za-z0-9_-]"), "_")
        return cleaned.ifEmpty { "_" }
    }

    companion object {
        fun isStale(cachedVersion: String?, remoteVersion: String?): Boolean {
            if (cachedVersion.isNullOrBlank() || remoteVersion.isNullOrBlank()) return false
            return cachedVersion != remoteVersion
        }
    }
}
