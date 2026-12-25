package com.jt.workbench

import org.junit.Assert.assertEquals
import org.junit.Test

class SpeechTextNormalizerTest {
    @Test
    fun removesBracketAndQuoteShellsKeepingContent() {
        assertEquals("系统提示开始", SpeechTextNormalizer.sanitize("【系统提示】开始"))
        assertEquals("三体", SpeechTextNormalizer.sanitize("《三体》"))
        assertEquals("他说：好。", SpeechTextNormalizer.sanitize("他说：“好。”"))
        assertEquals("第一章", SpeechTextNormalizer.sanitize("第【一】章"))
    }

    @Test
    fun turnsPunctuationAndSymbolsIntoSpeechFriendlyText() {
        assertEquals("我，不知道", SpeechTextNormalizer.sanitize("我……不知道"))
        assertEquals("等等", SpeechTextNormalizer.sanitize("等等……"))
        assertEquals("他说，好", SpeechTextNormalizer.sanitize("他说——好"))
        assertEquals("百分之50", SpeechTextNormalizer.sanitize("50%"))
        assertEquals("36摄氏度", SpeechTextNormalizer.sanitize("36℃"))
        assertEquals("3乘4等于12", SpeechTextNormalizer.sanitize("3×4=12"))
        assertEquals("1到3", SpeechTextNormalizer.sanitize("1～3"))
        assertEquals("2026年12月25日", SpeechTextNormalizer.sanitize("2026-12-25"))
        assertEquals("二分之一", SpeechTextNormalizer.sanitize("1/2"))
        assertEquals("四分之三", SpeechTextNormalizer.sanitize("3/4"))
        assertEquals("十二分之五", SpeechTextNormalizer.sanitize("5 / 12"))
        assertEquals("一百分之五十", SpeechTextNormalizer.sanitize("50/100"))
        assertEquals("2026年12月25日", SpeechTextNormalizer.sanitize("2026/12/25"))
    }

    @Test
    fun removesDecorativeSymbolsAndEmoji() {
        assertEquals("第一章开始", SpeechTextNormalizer.sanitize("★第一章★开始😀"))
        assertEquals("", SpeechTextNormalizer.sanitize("【】"))
        assertEquals("", SpeechTextNormalizer.sanitize("※※※"))
    }

    @Test
    fun keepsUrlsFootnotesAndPlainProse() {
        assertEquals("链接", SpeechTextNormalizer.sanitize("https://example.com/VCD"))
        assertEquals("正文。", SpeechTextNormalizer.sanitize("正文[1]。"))
        assertEquals("正文。", SpeechTextNormalizer.sanitize("正文【注】。"))
        assertEquals("你好，世界！", SpeechTextNormalizer.sanitize("你好，世界！"))
        assertEquals("2026年", SpeechTextNormalizer.sanitize("2026年"))
    }
}
