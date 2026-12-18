package com.jt.workbench.data

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.Properties
import java.util.UUID

data class CachedMusic(
    val musicId: String,
    val version: String?,
    val size: Long,
    val cachedAt: Long,
    val fileName: String,
)

/**
 * 音乐离线缓存：保存在应用私有 files/music 目录，必须先同步下载到本地才能播放。
 * 每首歌一个音频文件与 `.meta` 元数据，写入时先落临时文件，成功后再原子替换。
 */
class MusicCache(private val rootDir: File) {
    fun audioFile(musicId: String): File? {
        val entry = info(musicId) ?: return null
        val file = File(rootDir, entry.fileName)
        return if (file.isFile && file.length() > 0L) file else null
    }

    private fun metaFile(musicId: String): File = File(rootDir, "${safeId(musicId)}.meta")

    fun newTempFile(musicId: String): File {
        rootDir.mkdirs()
        return File(rootDir, "${safeId(musicId)}.tmp-${UUID.randomUUID()}")
    }

    /** 可续传的固定分片临时文件；按远端版本哈希区分，版本变化时不会拼接旧数据。 */
    fun partialFile(musicId: String, version: String? = null): File {
        rootDir.mkdirs()
        val versionPart = if (version.isNullOrBlank()) {
            "noversion"
        } else {
            MessageDigest.getInstance("MD5").digest(version.toByteArray())
                .take(6).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
        }
        return File(rootDir, "${safeId(musicId)}.$versionPart.part")
    }

    fun isCached(musicId: String): Boolean = audioFile(musicId) != null

    fun info(musicId: String): CachedMusic? {
        val props = readMeta(metaFile(musicId))
        val fileName = props?.getProperty("fileName")?.takeIf { it.isNotBlank() }
            ?: rootDir.listFiles()
                ?.firstOrNull { it.isFile && it.name.startsWith("${safeId(musicId)}.") && isAudioName(it.name) }
                ?.name
            ?: return null
        val file = File(rootDir, fileName)
        if (!file.isFile || file.length() <= 0L) return null
        return CachedMusic(
            musicId = musicId,
            version = props?.getProperty("version")?.takeIf { it.isNotBlank() },
            size = file.length(),
            cachedAt = props?.getProperty("cachedAt")?.toLongOrNull() ?: 0L,
            fileName = fileName,
        )
    }

    fun commit(musicId: String, tempFile: File, version: String?, extension: String): CachedMusic {
        if (!tempFile.isFile || tempFile.length() <= 0L) {
            throw IOException("下载的文件为空")
        }
        rootDir.mkdirs()
        val safeExt = sanitizeExtension(extension) ?: "audio"
        val fileName = "${safeId(musicId)}.$safeExt"
        val target = File(rootDir, fileName)
        val previous = info(musicId)
        val backup = if (target.exists()) File(rootDir, "${safeId(musicId)}.bak-${UUID.randomUUID()}") else null
        if (backup != null && !target.renameTo(backup)) {
            throw IOException("保存缓存失败：无法替换旧文件")
        }
        if (!tempFile.renameTo(target)) {
            if (backup != null) backup.renameTo(target)
            throw IOException("保存缓存失败")
        }
        backup?.delete()
        if (previous != null && previous.fileName != fileName) {
            File(rootDir, previous.fileName).delete()
        }
        rootDir.listFiles()
            ?.filter { it.isFile && it.name.startsWith("${safeId(musicId)}.") && it.name.endsWith(".part") }
            ?.forEach { it.delete() }
        val entry = CachedMusic(
            musicId = musicId,
            version = version?.trim()?.takeIf { it.isNotEmpty() },
            size = target.length(),
            cachedAt = System.currentTimeMillis(),
            fileName = fileName,
        )
        writeMeta(metaFile(musicId), entry)
        return entry
    }

    fun remove(musicId: String) {
        val prefix = "${safeId(musicId)}."
        rootDir.listFiles()
            ?.filter { it.name.startsWith(prefix) }
            ?.forEach { it.delete() }
    }

    private fun isAudioName(name: String): Boolean {
        val lower = name.lowercase()
        return !lower.endsWith(".meta") &&
            !lower.endsWith(".part") &&
            !lower.contains(".tmp-") &&
            !lower.contains(".bak-")
    }

    private fun readMeta(file: File): Properties? {
        if (!file.isFile) return null
        return runCatching {
            Properties().apply { FileInputStream(file).use { load(it) } }
        }.getOrNull()
    }

    private fun writeMeta(file: File, entry: CachedMusic) {
        try {
            val tmp = File(rootDir, "${file.name}.tmp-${UUID.randomUUID()}")
            FileOutputStream(tmp).use { out ->
                val props = Properties()
                entry.version?.let { props.setProperty("version", it) }
                props.setProperty("size", entry.size.toString())
                props.setProperty("cachedAt", entry.cachedAt.toString())
                props.setProperty("fileName", entry.fileName)
                props.store(out, null)
            }
            if (file.exists()) file.delete()
            if (!tmp.renameTo(file)) tmp.delete()
        } catch (_: Exception) {
            // 元数据写入失败不影响本地缓存正文使用（版本信息按未知处理）
        }
    }

    private fun safeId(musicId: String): String {
        val cleaned = musicId.replace(Regex("[^A-Za-z0-9_-]"), "_")
        return cleaned.ifEmpty { "_" }
    }

    companion object {
        fun isStale(cachedVersion: String?, remoteVersion: String?): Boolean {
            if (cachedVersion.isNullOrBlank() || remoteVersion.isNullOrBlank()) return false
            return cachedVersion != remoteVersion
        }

        fun extensionOf(format: String?, filename: String? = null): String? {
            val candidates = listOf(format, filename?.substringAfterLast('.', ""))
            for (raw in candidates) {
                val ext = raw.orEmpty().trim().trimStart('.').lowercase()
                if (ext.matches(Regex("[a-z0-9]{1,8}"))) return ext
            }
            return null
        }

        private fun sanitizeExtension(value: String?): String? {
            val ext = value.orEmpty().trim().trimStart('.').lowercase()
            return ext.takeIf { it.matches(Regex("[a-z0-9]{1,8}")) }
        }
    }
}
