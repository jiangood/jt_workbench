package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MusicOnlineLogicTest {
    @Test
    fun normalizesTextAndStripsBracketsOrFeat() {
        assertEquals("周杰伦jay晴天", normalizeOnlineText(" 周杰伦（Jay）— 晴天！ "))
        assertEquals("晴天", baseTitle("晴天 (Live)"))
        assertEquals("晴天", baseTitle("晴天 [伴奏] - 现场版"))
        val forms = titleForms("晴天 feat. 某人")
        assertTrue(forms.contains("晴天feat某人"))
        assertTrue(forms.contains("晴天"))
    }

    @Test
    fun splitsArtistForms() {
        val forms = artistForms("周杰伦 / 费玉清 feat. 某人")
        assertTrue(forms.contains("周杰伦"))
        assertTrue(forms.contains("费玉清"))
        assertTrue(forms.contains("某人"))
        assertTrue(artistForms("  ").isEmpty())
    }

    @Test
    fun scoresMatchingCandidateHigher() {
        val exact = scoreOnlineCandidate(
            queryTitle = "晴天",
            queryArtist = "周杰伦",
            queryDuration = 269,
            candTitle = "晴天",
            candArtist = "周杰伦",
            candDuration = 269,
            hasLyrics = true,
            synced = true,
        )
        val wrongArtist = scoreOnlineCandidate(
            queryTitle = "晴天",
            queryArtist = "周杰伦",
            queryDuration = 269,
            candTitle = "晴天",
            candArtist = "别人",
            candDuration = 200,
            hasLyrics = false,
            synced = false,
        )
        val noTitle = scoreOnlineCandidate(
            queryTitle = "晴天",
            queryArtist = "周杰伦",
            queryDuration = 269,
            candTitle = "稻香",
            candArtist = "周杰伦",
            candDuration = 269,
            hasLyrics = true,
            synced = true,
        )
        assertTrue(exact > wrongArtist)
        assertTrue(wrongArtist > 0)
        assertEquals(-1.0, noTitle, 0.0)
    }

    @Test
    fun convertsPlainTextToTimedLyrics() {
        val lrc = plainToLrc("第一句\n\n 第二句 \n第三句", duration = 12)
        val lines = lrc.split("\n")
        assertEquals(3, lines.size)
        assertTrue(lines[0].startsWith("[00:01.00]第一句"))
        assertTrue(Regex("""\[\d{2}:\d{2}\.\d{2}]第二句""").matches(lines[1]))
        assertTrue(Regex("""\[\d{2}:\d{2}\.\d{2}]第三句""").matches(lines[2]))
        assertEquals("", plainToLrc("  ", null))
    }

    @Test
    fun cleansSyncedAndPlainLyrics() {
        val synced = cleanOnlineLyrics("\uFEFF[00:01.00]第一句\r\n[00:02.50]第二句", null)
        assertEquals("[00:01.00]第一句\n[00:02.50]第二句", synced.first)
        assertTrue(synced.second)

        val plain = cleanOnlineLyrics("第一句\n第二句", 10)
        assertTrue(plain.first?.startsWith("[") == true)
        assertFalse(plain.second)

        val invalid = cleanOnlineLyrics(" \u0000 ", null)
        assertNull(invalid.first)
        assertFalse(invalid.second)
    }
}
