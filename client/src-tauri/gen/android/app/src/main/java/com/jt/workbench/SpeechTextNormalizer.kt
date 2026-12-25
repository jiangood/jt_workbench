package com.jt.workbench

import java.text.Normalizer

/**
 * 听书文本送入端侧中文模型前的轻量清理。
 *
 * <p>当前 Piper VITS 中文词表不包含拉丁字母，英文/缩写（如 VCD、DNA）会被底层静默丢弃。
 * 这里把拉丁字母按中文近似读音展开（逐字母读出），同时保留原有 URL、脚注与零宽字符清理。</p>
 */
internal object SpeechTextNormalizer {
    /** A-Z 的中文近似读音，所有用字都在两套端侧模型词表中 */
    private val LETTER_READINGS = arrayOf(
        "诶", "比", "西", "迪", "伊", "艾弗", "吉", "艾尺",
        "艾", "杰", "开", "艾勒", "艾姆", "恩", "欧", "批",
        "丘", "阿", "艾斯", "提", "优", "维", "达布留", "艾克斯",
        "歪", "贼",
    )

    private val ZERO_WIDTH = Regex("[\\u200B-\\u200F\\uFEFF\\u00AD]")
    private val URL = Regex("(?i)https?://\\S+")
    private val FOOTNOTE = Regex("[\\[［【]\\s*(?:\\d{1,3}|注|图|表|插图|链接)\\s*[\\]］】]")
    private val SPACES = Regex("\\s+")
    private val COMBINING_MARKS = Regex("\\p{Mn}+")

    /**
     * 去掉零宽字符、脚注编号与 URL（避免把网址逐字符念出来），
     * 并把中文模型无法发音的拉丁字母转成可朗读的中文近似音。
     * 保持正文与高亮映射不变，只影响送给合成引擎的文本。
     */
    fun sanitize(text: String?): String {
        if (text.isNullOrBlank()) return ""
        var value = ZERO_WIDTH.replace(text, "")
        value = URL.replace(value, "链接")
        value = FOOTNOTE.replace(value, "")
        value = SPACES.replace(value, " ").trim()
        value = expandLatinLetters(value)
        return value.ifBlank { text.trim() }
    }

    internal fun expandLatinLetters(text: String): String {
        val hasLatin = text.any { ch ->
            ch in 'A'..'Z' || ch in 'a'..'z' || ch in '\uFF21'..'\uFF3A' ||
                ch in '\uFF41'..'\uFF5A' || ch in '\u00C0'..'\u024F'
        }
        if (!hasLatin) return text
        // 统一全角字母与兼容字符，并去掉拉丁重音符号
        val normalized = Normalizer.normalize(text, Normalizer.Form.NFKC)
        val plain = if (normalized.any { it in '\u00C0'..'\u024F' }) {
            Normalizer.normalize(normalized, Normalizer.Form.NFD).replace(COMBINING_MARKS, "")
        } else {
            normalized
        }
        val out = StringBuilder(plain.length * 2)
        for (ch in plain) {
            val upper = when {
                ch in 'A'..'Z' -> ch
                ch in 'a'..'z' -> ch.uppercaseChar()
                else -> null
            }
            if (upper == null) out.append(ch)
            else out.append(LETTER_READINGS[upper - 'A'])
        }
        return out.toString()
    }
}
