package com.jt.workbench

import org.junit.Assert.assertEquals
import org.junit.Test

class SpeechTextNormalizerTest {
    @Test
    fun expandsEnglishAbbreviations() {
        assertEquals("维西迪光盘", SpeechTextNormalizer.sanitize("VCD光盘"))
        assertEquals("迪恩诶检测", SpeechTextNormalizer.sanitize("DNA检测"))
        assertEquals("维西迪", SpeechTextNormalizer.sanitize("vcd"))
    }

    @Test
    fun expandsFullWidthAndAccentedLatinLetters() {
        assertEquals("迪恩诶检测", SpeechTextNormalizer.sanitize("ＤＮＡ检测"))
        assertEquals("西诶艾弗伊", SpeechTextNormalizer.sanitize("café"))
    }

    @Test
    fun keepsUrlsFootnotesAndChinese() {
        assertEquals("链接", SpeechTextNormalizer.sanitize("https://example.com/VCD"))
        assertEquals("正文。", SpeechTextNormalizer.sanitize("正文[1]。"))
        assertEquals("2026年", SpeechTextNormalizer.sanitize("2026年"))
    }
}
