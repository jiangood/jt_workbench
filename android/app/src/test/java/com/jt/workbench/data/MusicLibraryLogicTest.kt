package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.nio.charset.Charset

class MusicLibraryLogicTest {
    @Test
    fun parsesTitleAndArtistFromFilename() {
        assertEquals("晴天" to "周杰伦", titleArtistFromFilename("晴天 - 周杰伦.mp3"))
        assertEquals("A" to "B - C", titleArtistFromFilename("A - B - C.flac"))
        assertEquals("未命名歌曲" to null, titleArtistFromFilename("未命名歌曲.MP3"))
        assertEquals("未命名音乐" to null, titleArtistFromFilename("  "))
    }

    @Test
    fun correctedNamesPreferAudioTagsThenFilename() {
        val tagged = correctedMusicNames(
            "文件歌名 - 文件歌手.mp3",
            AudioTagFields(title = "标签歌名", artist = "标签歌手", album = "专辑", duration = 200, hasTags = true),
        )
        assertEquals("标签歌名", tagged.title)
        assertEquals("标签歌手", tagged.artist)
        assertEquals("专辑", tagged.album)
        assertEquals(200, tagged.duration)
        assertTrue(tagged.hasTags)

        val titleOnly = correctedMusicNames(
            "文件歌名 - 文件歌手.mp3",
            AudioTagFields(title = "标签歌名", hasTags = true),
        )
        assertEquals("标签歌名", titleOnly.title)
        assertEquals("文件歌手", titleOnly.artist)
        assertNull(titleOnly.album)

        val fallback = correctedMusicNames("文件歌名 - 文件歌手.mp3", AudioTagFields())
        assertEquals("文件歌名", fallback.title)
        assertEquals("文件歌手", fallback.artist)
        assertFalse(fallback.hasTags)
    }

    @Test
    fun correctedFilenameUsesTitleArtistAndOriginalExtension() {
        assertEquals(
            "新歌名 - 歌手.mp3",
            correctedMusicFilename("旧名字.mp3", "新歌名", "歌手"),
        )
        assertEquals(
            "A_B_C - D_E.flac",
            correctedMusicFilename("旧名字.flac", "A/B:C", "D?E"),
        )
        assertEquals(
            "纯歌名.mp3",
            correctedMusicFilename("旧名字.mp3", "纯歌名", null),
        )
    }

    @Test
    fun recognizesAudioExtensions() {
        assertEquals("mp3", audioExtensionOf("a.MP3"))
        assertEquals("flac", audioExtensionOf("a.b.flac"))
        assertNull(audioExtensionOf("a.txt"))
        assertNull(audioExtensionOf("noext"))
        assertNull(audioExtensionOf(null))
    }

    @Test
    fun idsAndVersionsMatchBackendRules() {
        val name = "周杰伦 - 晴天.mp3"
        assertEquals("baidu:音乐/$name", musicKeyForFilename(name))
        assertEquals("maefbf28b9443b3325be5", musicIdForFilename(name))
        assertEquals("m-9e99f43931ff8aff", musicVersionFor("m", name, 123456, 1700000000))
        assertEquals("lrc-ed93e5f09e2ebb91", musicVersionFor("lrc", "周杰伦 - 晴天.lrc", 100, 1700000100))
        assertEquals("m502a4b79ce49e2754d6c", musicIdForFilename("song.flac"))
    }

    @Test
    fun sidecarPathsReplaceAudioExtension() {
        val folder = "/apps/workbench/音乐"
        val audio = "$folder/周杰伦 - 晴天.v2.mp3"
        assertEquals("$folder/周杰伦 - 晴天.v2.lrc", sidecarPath(audio, ".lrc"))
        assertEquals("plain.lrc", sidecarPath("plain", ".lrc"))
    }

    @Test
    fun parsesListingIntoMusicItemsWithSidecars() {
        val folder = "/apps/workbench/音乐"
        val raw = listOf(
            BaiduMusicFile(
                path = "$folder/周杰伦 - 晴天.mp3",
                name = "周杰伦 - 晴天.mp3",
                size = 123456,
                mtime = 1700000000,
            ),
            BaiduMusicFile(
                path = "$folder/周杰伦 - 晴天.lrc",
                name = "周杰伦 - 晴天.lrc",
                size = 100,
                mtime = 1700000100,
            ),
            BaiduMusicFile(
                path = "$folder/song.flac",
                name = "song.flac",
                size = 999,
                mtime = 1700000300,
            ),
            BaiduMusicFile(
                path = "$folder/orphan.lrc",
                name = "orphan.lrc",
                size = 12,
                mtime = 1700000400,
            ),
            BaiduMusicFile(
                path = "$folder/.hidden.mp3",
                name = ".hidden.mp3",
                size = 10,
                mtime = 1700000500,
            ),
            BaiduMusicFile(
                path = "$folder/sub/nested.mp3",
                name = "nested.mp3",
                size = 10,
                mtime = 1700000600,
            ),
            BaiduMusicFile(
                path = "$folder/sub",
                name = "sub",
                size = 0,
                mtime = 1700000700,
                isDir = true,
            ),
            BaiduMusicFile(
                path = "$folder/readme.txt",
                name = "readme.txt",
                size = 5,
                mtime = 1700000800,
            ),
        )
        val drafts = parseMusicDrafts(folder, raw)
        assertEquals(2, drafts.size)

        val first = drafts[0]
        val firstItem = first.item
        assertEquals(1700000000L, first.mtime)
        assertEquals("maefbf28b9443b3325be5", firstItem.id)
        assertEquals("周杰伦", firstItem.title)
        assertEquals("晴天", firstItem.artist)
        assertEquals("mp3", firstItem.format)
        assertEquals("周杰伦 - 晴天.mp3", firstItem.filename)
        assertEquals(123456L, firstItem.size)
        assertEquals("$folder/周杰伦 - 晴天.mp3", firstItem.remotePath)
        assertEquals("m-9e99f43931ff8aff", firstItem.version)
        assertTrue(firstItem.hasLrc)
        assertEquals("周杰伦 - 晴天.lrc", firstItem.lrcFilename)
        assertEquals(100L, firstItem.lrcSize)
        assertEquals("lrc-ed93e5f09e2ebb91", firstItem.lrcVersion)
        assertEquals("$folder/周杰伦 - 晴天.lrc", firstItem.lrcPath)
        assertTrue(firstItem.updateTime != null)
        assertFalse(firstItem.hasTags)

        val second = drafts[1]
        assertEquals("song", second.item.title)
        assertNull(second.item.artist)
        assertEquals("flac", second.item.format)
        assertFalse(second.item.hasLrc)
        assertNull(second.item.lrcPath)
        assertNull(second.item.lrcVersion)
    }

    @Test
    fun filterMusicMatchesCaseInsensitivelyOnMetadataAndFilename() {
        val items = listOf(
            MusicItem(
                id = "1",
                title = "晴天",
                artist = "周杰伦",
                album = "叶惠美",
                duration = null,
                format = "mp3",
                filename = "周杰伦 - 晴天.mp3",
                size = 1,
                updateTime = null,
                version = null,
            ),
            MusicItem(
                id = "2",
                title = "Hello",
                artist = "Adele",
                album = null,
                duration = null,
                format = "flac",
                filename = "adele - hello.flac",
                size = 1,
                updateTime = null,
                version = null,
            ),
        )
        assertEquals(items, filterMusic(items, "  "))
        assertEquals(listOf("1"), filterMusic(items, "周杰伦").map { it.id })
        assertEquals(listOf("1"), filterMusic(items, "叶惠美").map { it.id })
        assertEquals(listOf("2"), filterMusic(items, "HELLO").map { it.id })
        assertEquals(listOf("2"), filterMusic(items, "flac").map { it.id })
        assertTrue(filterMusic(items, "不存在").isEmpty())
    }

    @Test
    fun decodesUtf8BomAndGb18030Lyrics() {
        val bom = byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte())
        val utf8 = bom + "[00:01.00]第一句\r\n第二句".toByteArray(Charsets.UTF_8)
        assertEquals("[00:01.00]第一句\n第二句", decodeLrcBytes(utf8))

        val gb = "[00:01.00]中文歌词".toByteArray(Charset.forName("GB18030"))
        assertEquals("[00:01.00]中文歌词", decodeLrcBytes(gb))
    }

    @Test
    fun rejectsEmptyAndOversizedLyrics() {
        assertApiError { decodeLrcBytes(ByteArray(0)) }
        assertApiError { decodeLrcBytes(ByteArray(2 * 1024 * 1024 + 1) { 'a'.code.toByte() }) }
        assertApiError { decodeLrcBytes("  \n  ".toByteArray()) }
    }

    @Test
    fun cleansMetadataTextAndDuration() {
        assertNull(cleanMetaText(null))
        assertNull(cleanMetaText("  \n "))
        assertEquals("a b c", cleanMetaText(" a\t b\n c "))
        assertEquals("abc", cleanMetaText("abcdef", maxLength = 3))
        assertNull(cleanMetaDuration(null))
        assertEquals(42, cleanMetaDuration("42.4"))
        assertNull(cleanMetaDuration("not-a-number"))
        assertNull(cleanMetaDuration(-1))
    }

    @Test
    fun writesAndReadsAudioTags() {
        val samples = 8000
        val dataLen = samples * 2
        val header = java.nio.ByteBuffer.allocate(44).order(java.nio.ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray(Charsets.US_ASCII))
        header.putInt(36 + dataLen)
        header.put("WAVE".toByteArray(Charsets.US_ASCII))
        header.put("fmt ".toByteArray(Charsets.US_ASCII))
        header.putInt(16)
        header.putShort(1)
        header.putShort(1)
        header.putInt(8000)
        header.putInt(16000)
        header.putShort(2)
        header.putShort(16)
        header.put("data".toByteArray(Charsets.US_ASCII))
        header.putInt(dataLen)
        val file = java.io.File.createTempFile("jt-tag-", ".wav")
        try {
            file.outputStream().use { out ->
                out.write(header.array())
                out.write(ByteArray(dataLen))
            }
            assertFalse(readAudioTags(file).hasTags)
            writeAudioTags(file, "晴天", "周杰伦", "叶惠美", "歌词")
            val tags = readAudioTags(file)
            assertEquals("晴天", tags.title)
            assertEquals("周杰伦", tags.artist)
            assertEquals("叶惠美", tags.album)
            assertEquals(1, tags.duration)
            assertTrue(tags.hasTags)
        } finally {
            file.delete()
        }
    }

    private fun assertApiError(block: () -> Unit) {
        try {
            block()
            fail("Expected ApiException")
        } catch (_: ApiException) {
            // expected
        }
    }
}
