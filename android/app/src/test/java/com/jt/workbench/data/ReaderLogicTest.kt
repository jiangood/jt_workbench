package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ReaderLogicTest {
    @Test
    fun buildsStableNetdiskEpubBook() {
        val item = NetdiskItem(
            path = "知识星球/测试星球.epub",
            name = "测试星球.epub",
            isDir = false,
            size = 1234,
            mtime = 1700000000000,
            updateTime = "2026-12-20 10:00:00",
        )
        assertTrue(isNetdiskEpubName(item.name))
        assertTrue(isNetdiskEpubName("BOOK.EPUB"))
        assertTrue(!isNetdiskEpubName(".hidden.epub"))
        val book = netdiskEpubBook(item)
        assertEquals("测试星球", book.title)
        assertEquals("epub", book.format)
        assertEquals(item.path, book.netdiskPath)
        assertEquals(netdiskBookId(item.path), book.id)
        assertTrue(book.id.startsWith("netdisk-"))
        assertTrue(netdiskBookId(item.path) != netdiskBookId("知识星球/星球二.epub"))
    }

    @Test
    fun mapsProgressAndPosition() {
        assertEquals(0, positionToProgress(0, 0f, 10))
        assertEquals(25, positionToProgress(2, 0.5f, 10))
        assertEquals(100, positionToProgress(9, 1f, 10))
        assertEquals(0, positionToProgress(0, 0f, 0))

        assertEquals(0 to 0f, progressToPosition(0, 10))
        assertEquals(2 to 0.5f, progressToPosition(25, 10))
        assertEquals(9 to 1f, progressToPosition(100, 10))
        assertEquals(0 to 0f, progressToPosition(50, 0))
    }

    @Test
    fun splitsSpeechTextWithinLimit() {
        val chunks = splitSpeechText("第一句。第二句！第三句？", 180)
        assertEquals(listOf("第一句。第二句！第三句？"), chunks)
        val long = "长".repeat(450)
        val split = splitSpeechText(long, 100)
        assertTrue(split.size >= 5)
        assertTrue(split.all { it.length <= 100 })
        assertEquals(long, split.joinToString(""))
        assertTrue(splitSpeechText("   ").isEmpty())
    }

    @Test
    fun buildsSpeechPlanWithBlockIndices() {
        val blocks = listOf(
            EpubBlock.Text("第一章", BlockStyle.TITLE),
            EpubBlock.Image("img.png"),
            EpubBlock.Text("第一句。第二句。", BlockStyle.BODY),
        )
        val plan = buildSpeechPlan(blocks, 180)
        assertEquals(listOf("第一章", "第一句。第二句。"), plan.chunks)
        assertEquals(listOf(0, 2), plan.blockIndices)
        assertEquals(listOf(0..2, 0..7), plan.chunkRanges)
    }

    @Test
    fun slicesSpeechPlanFromCurrentBlock() {
        val blocks = listOf(
            EpubBlock.Text("第一章", BlockStyle.TITLE),
            EpubBlock.Image("img.png"),
            EpubBlock.Text("第一段。第二段。", BlockStyle.BODY),
            EpubBlock.Text("第三段。", BlockStyle.BODY),
        )
        val plan = buildSpeechPlan(blocks, 180)

        assertEquals(plan, sliceSpeechPlan(plan, 0))
        val fromImage = sliceSpeechPlan(plan, 1)
        assertEquals(listOf("第一段。第二段。", "第三段。"), fromImage?.chunks)
        assertEquals(listOf(2, 3), fromImage?.blockIndices)
        assertEquals(listOf(0..7, 0..3), fromImage?.chunkRanges)

        val fromLast = sliceSpeechPlan(plan, 3)
        assertEquals(listOf("第三段。"), fromLast?.chunks)
        assertEquals(listOf(3), fromLast?.blockIndices)
        assertEquals(listOf(0..3), fromLast?.chunkRanges)

        assertEquals(null, sliceSpeechPlan(plan, 4))
        assertEquals(null, sliceSpeechPlan(SpeechPlan(emptyList(), emptyList()), 0))
    }
}
