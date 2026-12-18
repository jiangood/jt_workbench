package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class MusicCacheTest {
    private fun tempRoot(): File = Files.createTempDirectory("jt-music-cache-test").toFile()

    private fun writeTemp(root: File, content: ByteArray): File {
        val file = File(root, "download-${System.nanoTime()}.tmp")
        file.writeBytes(content)
        return file
    }

    @Test
    fun commitsFilePreservesExtensionAndStoresVersion() {
        val root = tempRoot()
        val cache = MusicCache(root)
        val temp = writeTemp(root, "fake-mp3-data".toByteArray())
        try {
            assertFalse(cache.isCached("music-1"))
            val entry = cache.commit("music-1", temp, "v1", "mp3")
            assertTrue(cache.isCached("music-1"))
            assertEquals("v1", entry.version)
            assertEquals("music-1.mp3", entry.fileName)
            assertTrue(entry.size > 0)
            assertFalse(temp.exists())

            val info = cache.info("music-1")
            assertNotNull(info)
            assertEquals("v1", info?.version)
            assertEquals(entry.size, info?.size)
            val file = cache.audioFile("music-1")
            assertEquals("fake-mp3-data", file?.readText())
            assertFalse(MusicCache.isStale(info?.version, "v1"))
            assertTrue(MusicCache.isStale(info?.version, "v2"))
            assertFalse(MusicCache.isStale(null, "v2"))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun emptyDownloadKeepsExistingCache() {
        val root = tempRoot()
        val cache = MusicCache(root)
        val first = writeTemp(root, "first".toByteArray())
        val second = writeTemp(root, ByteArray(0))
        try {
            cache.commit("music-2", first, "v1", "flac")
            var failed = false
            try {
                cache.commit("music-2", second, "v2", "flac")
            } catch (_: Exception) {
                failed = true
            }
            assertTrue(failed)
            assertTrue(second.exists())
            assertEquals("v1", cache.info("music-2")?.version)
            assertEquals("first", cache.audioFile("music-2")?.readText())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun replacesOldExtensionAndRemovesAllFiles() {
        val root = tempRoot()
        val cache = MusicCache(root)
        val first = writeTemp(root, "old".toByteArray())
        val second = writeTemp(root, "new".toByteArray())
        try {
            cache.commit("music-3", first, "v1", "mp3")
            val updated = cache.commit("music-3", second, "v2", "flac")
            assertEquals("v2", updated.version)
            assertEquals("music-3.flac", updated.fileName)
            assertFalse(File(root, "music-3.mp3").exists())
            assertEquals("new", cache.audioFile("music-3")?.readText())

            cache.remove("music-3")
            assertFalse(cache.isCached("music-3"))
            assertNull(cache.info("music-3"))
            assertNull(cache.audioFile("music-3"))
            assertEquals(0, root.listFiles()?.size ?: 0)
        } finally {
            root.deleteRecursively()
        }
    }
}
