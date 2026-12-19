package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class BookCacheTest {
    private fun tempRoot(): File = Files.createTempDirectory("jt-book-cache-test").toFile()

    private fun writeTemp(root: File, content: ByteArray = epubBytes()): File {
        val file = File(root, "download-${System.nanoTime()}.tmp")
        file.writeBytes(content)
        return file
    }

    private fun epubBytes(): ByteArray {
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zip ->
            zip.putNextEntry(ZipEntry("mimetype"))
            zip.write("application/epub+zip".toByteArray())
            zip.closeEntry()
            zip.putNextEntry(ZipEntry("META-INF/container.xml"))
            zip.write("<container/>".toByteArray())
            zip.closeEntry()
        }
        return out.toByteArray()
    }

    @Test
    fun commitsValidEpubAndStoresVersion() {
        val root = tempRoot()
        val cache = BookCache(root)
        val temp = writeTemp(root)
        try {
            assertFalse(cache.isCached("book-1"))
            val entry = cache.commit("book-1", temp, "v1")
            assertTrue(cache.isCached("book-1"))
            assertEquals("v1", entry.version)
            assertTrue(entry.size > 0)
            assertFalse(temp.exists())

            val info = cache.info("book-1")
            assertNotNull(info)
            assertEquals("v1", info?.version)
            assertEquals(entry.size, info?.size)
            assertFalse(BookCache.isStale(info?.version, "v1"))
            assertTrue(BookCache.isStale(info?.version, "v2"))
            assertFalse(BookCache.isStale(null, "v2"))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun invalidDownloadKeepsExistingCache() {
        val root = tempRoot()
        val cache = BookCache(root)
        val first = writeTemp(root)
        val second = writeTemp(root, "not an epub".toByteArray())
        try {
            cache.commit("book-2", first, "v1")
            var failed = false
            try {
                cache.commit("book-2", second, "v2")
            } catch (_: IllegalArgumentException) {
                failed = true
            }
            assertTrue(failed)
            assertTrue(second.exists())
            assertEquals("v1", cache.info("book-2")?.version)
            assertTrue(cache.isCached("book-2"))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun commitsPdfValidatesHeaderAndUsesPdfPath() {
        val root = tempRoot()
        val cache = BookCache(root)
        val temp = writeTemp(root, "%PDF-1.4\n1 0 obj\n%%EOF\n".toByteArray())
        try {
            assertFalse(cache.isCached("pdf-1"))
            val entry = cache.commit("pdf-1", temp, "v1", "pdf")
            assertTrue(cache.isCached("pdf-1"))
            assertEquals("v1", entry.version)
            assertTrue(cache.pdfFile("pdf-1").exists())
            assertFalse(cache.epubFile("pdf-1").exists())
            assertEquals(cache.pdfFile("pdf-1").path, cache.bookFile("pdf-1", "pdf").path)

            val bad = writeTemp(root, "not a pdf".toByteArray())
            var failed = false
            try {
                cache.commit("pdf-1", bad, "v2", "pdf")
            } catch (_: IllegalArgumentException) {
                failed = true
            }
            assertTrue(failed)
            assertEquals("v1", cache.info("pdf-1")?.version)

            cache.remove("pdf-1")
            assertFalse(cache.isCached("pdf-1"))
            assertFalse(cache.pdfFile("pdf-1").exists())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun replacesOldVersionAndRemovesFiles() {
        val root = tempRoot()
        val cache = BookCache(root)
        val first = writeTemp(root)
        val second = writeTemp(root)
        try {
            cache.commit("book-3", first, "v1")
            val updated = cache.commit("book-3", second, "v2")
            assertEquals("v2", updated.version)
            assertEquals("v2", cache.info("book-3")?.version)

            cache.remove("book-3")
            assertFalse(cache.isCached("book-3"))
            assertNull(cache.info("book-3"))
            assertFalse(cache.epubFile("book-3").exists())
        } finally {
            root.deleteRecursively()
        }
    }
}
