package com.jt.workbench

import org.junit.Assert.assertEquals
import org.junit.Test

class KokoroTextNormalizerTest {
    private val lexicon = setOf("hello", "wi-fi", "ok", "a", "i", "v", "c", "d")

    @Test
    fun keepsChineseAndKnownEnglishWords() {
        assertEquals("你好 hello", KokoroTextNormalizer.normalize("你好 hello", lexicon))
        assertEquals("Wi-Fi 很强", KokoroTextNormalizer.normalize("Wi-Fi 很强", lexicon))
    }

    @Test
    fun spellsAcronymsAndUnknownEnglishWords() {
        assertEquals("v c d", KokoroTextNormalizer.normalize("VCD", lexicon))
        assertEquals("d n a检测", KokoroTextNormalizer.normalize("DNA检测", lexicon))
        assertEquals("o p e n a i", KokoroTextNormalizer.normalize("OpenAI", lexicon))
        assertEquals("f o o-b a r", KokoroTextNormalizer.normalize("foo-bar", lexicon))
    }

    @Test
    fun leavesNumbersAndPunctuation() {
        assertEquals("2026年，3.14", KokoroTextNormalizer.normalize("2026年，3.14", lexicon))
    }
}
