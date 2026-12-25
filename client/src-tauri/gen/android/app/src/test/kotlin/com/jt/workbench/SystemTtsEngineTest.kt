package com.jt.workbench

import java.util.Locale
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SystemTtsEngineTest {
    @Test
    fun recognizesChineseLocales() {
        assertTrue(SystemTtsEngine.isChineseLocale(Locale.SIMPLIFIED_CHINESE))
        assertTrue(SystemTtsEngine.isChineseLocale(Locale.TRADITIONAL_CHINESE))
        assertTrue(SystemTtsEngine.isChineseLocale(Locale.CHINESE))
        assertTrue(SystemTtsEngine.isChineseLocale(Locale.forLanguageTag("zh-HK")))
        assertTrue(SystemTtsEngine.isChineseLocale(Locale.forLanguageTag("cmn-Hans-CN")))
        assertTrue(SystemTtsEngine.isChineseLocale(Locale.forLanguageTag("yue-HK")))
    }

    @Test
    fun rejectsNonChineseLocales() {
        assertFalse(SystemTtsEngine.isChineseLocale(null))
        assertFalse(SystemTtsEngine.isChineseLocale(Locale.US))
        assertFalse(SystemTtsEngine.isChineseLocale(Locale.JAPAN))
        assertFalse(SystemTtsEngine.isChineseLocale(Locale.KOREA))
        assertFalse(SystemTtsEngine.isChineseLocale(Locale.forLanguageTag("en-GB")))
    }
}
