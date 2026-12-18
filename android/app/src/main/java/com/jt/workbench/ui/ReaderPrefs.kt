package com.jt.workbench.ui

import android.content.SharedPreferences
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import kotlin.math.abs

data class ReaderTheme(
    val key: String,
    val label: String,
    val bg: Color,
    val fg: Color,
    val sub: Color,
    val border: Color,
    val panel: Color,
) {
    val isDark: Boolean get() = bg.luminance() < 0.4f
}

/**
 * 与 Web 阅读页一致的护眼底色顺序：豆沙绿 → 护眼 → 暖灰 → 雾蓝 → 米黄 → 石墨 → 夜间 → 白。
 */
val READER_THEMES = listOf(
    ReaderTheme("bean", "豆沙绿", Color(0xFFCFE6D3), Color(0xFF1F2D22), Color(0xFF647B6B), Color(0xFFBBD9C1), Color(0xFFD9EBDC)),
    ReaderTheme("green", "护眼", Color(0xFFDFE9DA), Color(0xFF23321F), Color(0xFF6D7D66), Color(0xFFCBD8C4), Color(0xFFE7EFE2)),
    ReaderTheme("stone", "暖灰", Color(0xFFE9E7E2), Color(0xFF302E2A), Color(0xFF7D7A73), Color(0xFFD8D5CE), Color(0xFFF0EEE9)),
    ReaderTheme("mist", "雾蓝", Color(0xFFDDE6EF), Color(0xFF22303D), Color(0xFF6C7986), Color(0xFFC8D5E2), Color(0xFFE6EDF5)),
    ReaderTheme("sepia", "米黄", Color(0xFFF6F0E0), Color(0xFF38301F), Color(0xFF8A7D60), Color(0xFFE4DCC6), Color(0xFFFAF5E6)),
    ReaderTheme("graphite", "石墨", Color(0xFF26292C), Color(0xFFC6CBD1), Color(0xFF8A9096), Color(0xFF34383B), Color(0xFF2D3033)),
    ReaderTheme("dark", "夜间", Color(0xFF1C1C1D), Color(0xFFD0D3D8), Color(0xFF8A8D92), Color(0xFF2C2C2E), Color(0xFF242426)),
    ReaderTheme("paper", "白", Color(0xFFFFFFFF), Color(0xFF1F1F1F), Color(0xFF8C8C8C), Color(0xFFEDEDED), Color(0xFFFFFFFF)),
)

const val DEFAULT_THEME_KEY = "bean"

fun readerTheme(key: String): ReaderTheme =
    READER_THEMES.firstOrNull { it.key == key } ?: READER_THEMES.first()

val READER_FONT_FAMILIES = listOf(
    "default" to "默认",
    "serif" to "衬线",
    "sans" to "无衬线",
)

val READER_FONT_WEIGHTS = listOf(
    400 to "常规",
    500 to "中等",
    600 to "加粗",
)

val READER_LINE_HEIGHTS = listOf(
    1.55f to "紧凑",
    1.75f to "标准",
    2.0f to "宽松",
)

val READER_MARGINS = listOf(
    "narrow" to "窄",
    "standard" to "标准",
    "wide" to "宽",
)

val READER_AUTO_SCROLL_OPTIONS = listOf(
    0 to "关闭",
    1 to "慢",
    2 to "标准",
    3 to "快",
)

val SPEECH_RATES = listOf(0.8f, 1.0f, 1.2f, 1.5f, 1.8f, 2.0f)

data class SpeechVolumeOption(val value: Float, val label: String, val hint: String)

val SPEECH_VOLUMES = listOf(
    SpeechVolumeOption(1.0f, "标准", "1.0x"),
    SpeechVolumeOption(1.5f, "增强", "1.5x"),
    SpeechVolumeOption(2.0f, "强力", "2.0x"),
)

fun formatSpeechRate(rate: Float): String =
    "${String.format(java.util.Locale.US, "%.1f", rate).removeSuffix(".0")}x"

fun formatSpeechVolume(value: Float): String {
    val option = SPEECH_VOLUMES.firstOrNull { abs(it.value - value) < 0.001f } ?: SPEECH_VOLUMES.first()
    return "${option.label} ${option.hint}"
}

fun marginHorizontalDp(margin: String): Int = when (margin) {
    "narrow" -> 12
    "wide" -> 30
    else -> 20
}

data class ReaderPrefs(
    val theme: String = DEFAULT_THEME_KEY,
    val fontSize: Int = 21,
    val family: String = "default",
    val weight: Int = 400,
    val lineHeight: Float = 1.75f,
    val margin: String = "standard",
    val autoScrollSpeed: Int = 0,
    val speechRate: Float = 1.0f,
    val speechVolume: Float = 1.0f,
)

data class ReaderPosition(
    val chapterIndex: Int,
    val itemIndex: Int,
    val itemOffset: Int,
    val fraction: Float,
)

object ReaderPrefsStore {
    const val PREFS_NAME = "reader_prefs"

    private const val KEY_THEME = "theme"
    private const val KEY_SIZE = "size"
    private const val KEY_LEGACY_SIZE = "font_size"
    private const val KEY_FAMILY = "family"
    private const val KEY_WEIGHT = "weight"
    private const val KEY_LINE_HEIGHT = "line_height"
    private const val KEY_MARGIN = "margin"
    private const val KEY_AUTO_SCROLL = "auto_scroll_speed"
    private const val KEY_SPEECH_RATE = "speech_rate"
    private const val KEY_SPEECH_VOLUME = "speech_volume"

    fun load(prefs: SharedPreferences): ReaderPrefs {
        val theme = prefs.getString(KEY_THEME, null)
            ?.takeIf { key -> READER_THEMES.any { it.key == key } }
            ?: DEFAULT_THEME_KEY
        val legacySize = prefs.getInt(KEY_LEGACY_SIZE, 21)
        val size = prefs.getInt(KEY_SIZE, legacySize).coerceIn(14, 30)
        val family = prefs.getString(KEY_FAMILY, null)
            ?.takeIf { key -> READER_FONT_FAMILIES.any { it.first == key } }
            ?: "default"
        val weight = prefs.getInt(KEY_WEIGHT, 400)
            .takeIf { value -> READER_FONT_WEIGHTS.any { it.first == value } }
            ?: 400
        val lineHeight = prefs.getFloat(KEY_LINE_HEIGHT, 1.75f)
            .takeIf { value -> READER_LINE_HEIGHTS.any { abs(it.first - value) < 0.01f } }
            ?: 1.75f
        val margin = prefs.getString(KEY_MARGIN, null)
            ?.takeIf { key -> READER_MARGINS.any { it.first == key } }
            ?: "standard"
        val autoScroll = prefs.getInt(KEY_AUTO_SCROLL, 0).coerceIn(0, 3)
        val rate = normalizeSpeechRate(prefs.getFloat(KEY_SPEECH_RATE, 1.0f))
        val volume = normalizeSpeechVolume(prefs.getFloat(KEY_SPEECH_VOLUME, 1.0f))
        return ReaderPrefs(
            theme = theme,
            fontSize = size,
            family = family,
            weight = weight,
            lineHeight = lineHeight,
            margin = margin,
            autoScrollSpeed = autoScroll,
            speechRate = rate,
            speechVolume = volume,
        )
    }

    fun save(prefs: SharedPreferences, value: ReaderPrefs) {
        prefs.edit()
            .putString(KEY_THEME, value.theme)
            .putInt(KEY_SIZE, value.fontSize.coerceIn(14, 30))
            .putInt(KEY_LEGACY_SIZE, value.fontSize.coerceIn(14, 30))
            .putString(KEY_FAMILY, value.family)
            .putInt(KEY_WEIGHT, value.weight)
            .putFloat(KEY_LINE_HEIGHT, value.lineHeight)
            .putString(KEY_MARGIN, value.margin)
            .putInt(KEY_AUTO_SCROLL, value.autoScrollSpeed.coerceIn(0, 3))
            .putFloat(KEY_SPEECH_RATE, normalizeSpeechRate(value.speechRate))
            .putFloat(KEY_SPEECH_VOLUME, normalizeSpeechVolume(value.speechVolume))
            .apply()
    }

    fun loadPosition(prefs: SharedPreferences, bookId: String): ReaderPosition? {
        if (!prefs.contains(positionKey(bookId))) return null
        return ReaderPosition(
            chapterIndex = prefs.getInt("${positionKey(bookId)}_chapter", 0),
            itemIndex = prefs.getInt("${positionKey(bookId)}_item", 0),
            itemOffset = prefs.getInt("${positionKey(bookId)}_offset", 0),
            fraction = prefs.getFloat("${positionKey(bookId)}_fraction", 0f).coerceIn(0f, 1f),
        )
    }

    fun savePosition(prefs: SharedPreferences, bookId: String, position: ReaderPosition) {
        prefs.edit()
            .putBoolean(positionKey(bookId), true)
            .putInt("${positionKey(bookId)}_chapter", position.chapterIndex)
            .putInt("${positionKey(bookId)}_item", position.itemIndex)
            .putInt("${positionKey(bookId)}_offset", position.itemOffset)
            .putFloat("${positionKey(bookId)}_fraction", position.fraction.coerceIn(0f, 1f))
            .apply()
    }

    private fun positionKey(bookId: String): String = "pos_$bookId"
}

fun normalizeSpeechRate(value: Float): Float =
    SPEECH_RATES.firstOrNull { abs(it - value) < 0.001f } ?: 1.0f

fun normalizeSpeechVolume(value: Float): Float =
    SPEECH_VOLUMES.firstOrNull { abs(it.value - value) < 0.001f }?.value ?: 1.0f
