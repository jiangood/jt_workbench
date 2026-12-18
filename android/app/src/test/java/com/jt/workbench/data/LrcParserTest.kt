package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Test

class LrcParserTest {
    @Test
    fun parsesTimestampedLinesAndFindsCurrent() {
        val lines = LrcParser.parse("[ti:测试]\n[00:01.00]第一句\n[00:05.500][00:10.25]第二句\n[01:02.3]第三句\n")
        assertEquals(4, lines.size)
        assertEquals(1000L, lines[0].timeMs)
        assertEquals("第一句", lines[0].text)
        assertEquals(5500L, lines[1].timeMs)
        assertEquals(10250L, lines[2].timeMs)
        assertEquals("第二句", lines[2].text)
        assertEquals(62300L, lines[3].timeMs)
        assertEquals(-1, LrcParser.currentIndex(lines, 500))
        assertEquals(0, LrcParser.currentIndex(lines, 1000))
        assertEquals(2, LrcParser.currentIndex(lines, 12000))
        assertEquals(3, LrcParser.currentIndex(lines, 90000))
    }
}
