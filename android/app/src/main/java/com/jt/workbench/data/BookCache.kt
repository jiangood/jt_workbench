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
 * 书籍整本离线缓存：EPUB/PDF 持久化保存在应用私有 files/books 目录，不随系统清理 cacheDir 丢失。
 * 每本书一个 `<id>.<格式>` 与 `<id>.meta` 元数据文件，写入时先落临时文件并校验格式，再原子替换。
 */
class BookCache(private val rootDir: File) {
    fun epubFile(bookId: String): File = File(rootDir, "${safeId(bookId)}.epub")

    fun pdfFile(bookId: String): File = File(rootDir, "${safeId(bookId)}.pdf")

    fun bookFile(bookId: String, format: String?): File {
        val ext = if (format.equals("pdf", ignoreCase = true)) "pdf" else "epub"
        return File(rootDir, "${safeId(bookId)}.$ext")
    }

    private fun existingFile(bookId: String): File? =
        listOf(epubFile(bookId), pdfFile(bookId)).firstOrNull { it.isFile && it.length() > 0L }

    private fun metaFile(bookId: String): File = File(rootDir, "${safeId(bookId)}.meta")

    fun newTempFile(bookId: String): File {
        rootDir.mkdirs()
        return File(rootDir, "${safeId(bookId)}.tmp-${UUID.randomUUID()}")
    }

    fun isCached(bookId: String): Boolean = existingFile(bookId) != null

    fun info(bookId: String): CachedBook? {
        val file = existingFile(bookId) ?: return null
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
     * 文件为空或格式校验失败（EPUB 缺 container.xml / PDF 缺文件头）时抛出异常并保留临时文件供调用方清理。
     */
    fun commit(bookId: String, tempFile: File, version: String?, format: String? = "epub"): CachedBook {
        if (!tempFile.isFile || tempFile.length() <= 0L) {
            throw IOException("下载的文件为空")
        }
        val normalized = if (format.equals("pdf", ignoreCase = true)) "pdf" else "epub"
        if (normalized == "pdf") validatePdf(tempFile) else validateEpub(tempFile)
        rootDir.mkdirs()
        val target = bookFile(bookId, normalized)
        val backup = if (target.exists()) File(rootDir, "${safeId(bookId)}.bak-${UUID.randomUUID()}") else null
        if (backup != null && !target.renameTo(backup)) {
            throw IOException("保存缓存失败：无法替换旧文件")
        }
        if (!tempFile.renameTo(target)) {
            if (backup != null) backup.renameTo(target)
            throw IOException("保存缓存失败")
        }
        backup?.delete()
        val other = if (normalized == "pdf") epubFile(bookId) else pdfFile(bookId)
        other.delete()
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
        pdfFile(bookId).delete()
        metaFile(bookId).delete()
        rootDir.listFiles()
            ?.filter { it.name.startsWith(prefix) && (it.name.contains(".tmp-") || it.name.contains(".bak-")) }
            ?.forEach { it.delete() }
    }

    private fun validatePdf(file: File) {
        val header = ByteArray(5)
        val read = runCatching { FileInputStream(file).use { it.read(header) } }.getOrDefault(0)
        val text = String(header, 0, read.coerceAtLeast(0), Charsets.US_ASCII)
        if (!text.startsWith("%PDF-")) {
            throw IllegalArgumentException("下载的文件不是有效的 PDF")
        }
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
