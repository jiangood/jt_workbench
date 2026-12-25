package com.jt.workbench

/**
 * 听书文本送入端侧中文模型前的轻量清理。
 *
 * <p>MOSS-TTS-Nano 对括号、书名号、引号等书面符号的口语化处理不稳定，容易读成符号名
 * 或产生异常噪声；这里保留正文与常用句读，去掉括号/引号外壳，省略号与破折号转成停顿，
 * 并清理零宽字符、URL、脚注编号及装饰符号/表情。只影响送给合成引擎的文本，
 * 正文与高亮映射保持不变。</p>
 */
internal object SpeechTextNormalizer {
    private const val PAUSE = "，"

    private val ZERO_WIDTH = Regex("[\\u200B-\\u200F\\uFEFF\\u00AD]")
    private val URL = Regex("(?i)https?://\\S+")
    private val FOOTNOTE = Regex("[\\[［【]\\s*(?:\\d{1,3}|注|图|表|插图|链接)\\s*[\\]］】]")
    private val DATE = Regex("(\\d{4})\\s*[-–—/.]\\s*(\\d{1,2})\\s*[-–—/.]\\s*(\\d{1,2})")
    private val RANGE = Regex("(?<=\\d)\\s*[~～∼\\-－]\\s*(?=\\d)")
    private val PERCENT = Regex("(\\d+(?:\\.\\d+)?)\\s*[%％]")
    private val TEMPERATURE = Regex("(?i)℃|°\\s*c")
    private val PAUSES = Regex("[…⋯—–]+")
    private val COMMON_SYMBOLS = listOf(
        Regex("[＋+]") to "加",
        Regex("[＝=]") to "等于",
        Regex("[×✕✖]") to "乘",
        Regex("[÷]") to "除以",
        Regex("±") to "正负",
        Regex("≤") to "小于等于",
        Regex("≥") to "大于等于",
        Regex("≠") to "不等于",
    )
    private val REMOVED_SEPARATORS = Regex("[-－_/／·•・~～∼]")
    private val SPACES = Regex("[\\s\\u00A0\\u2000-\\u200A\\u3000]+")
    // 其余符号（括号、引号、装饰符、箭头、表情等）直接移除
    private val UNSUPPORTED = Regex("[^\\p{L}\\p{N}\\s，。！？；：、,.!?;:]")
    private val REPEATED_PAUSE = Regex("[，,]{2,}")
    private val PAUSE_BEFORE_END = Regex("[，,]+([。！？!?])")
    private val PAUSE_AFTER_END = Regex("([。！？!?])[，,；;]+")
    private val LEADING_PAUSE = Regex("^[\\s，,；;：:、。！？!?]+")
    private val TRAILING_PAUSE = Regex("[\\s，,；;：:、]+$")

    fun sanitize(text: String?): String {
        if (text.isNullOrBlank()) return ""
        var value = ZERO_WIDTH.replace(text, "")
        value = URL.replace(value, "链接")
        value = FOOTNOTE.replace(value, "")
        value = DATE.replace(value, "$1年$2月$3日")
        value = RANGE.replace(value, "到")
        value = PERCENT.replace(value, "百分之$1")
        value = TEMPERATURE.replace(value, "摄氏度")
        for ((pattern, replacement) in COMMON_SYMBOLS) {
            value = pattern.replace(value, replacement)
        }
        value = PAUSES.replace(value, PAUSE)
        value = REMOVED_SEPARATORS.replace(value, " ")
        value = SPACES.replace(value, " ").trim()
        value = UNSUPPORTED.replace(value, "")
        value = SPACES.replace(value, " ").trim()
        value = REPEATED_PAUSE.replace(value, PAUSE)
        value = PAUSE_BEFORE_END.replace(value, "$1")
        value = PAUSE_AFTER_END.replace(value, "$1")
        value = LEADING_PAUSE.replace(value, "")
        value = TRAILING_PAUSE.replace(value, "")
        return value
    }
}
