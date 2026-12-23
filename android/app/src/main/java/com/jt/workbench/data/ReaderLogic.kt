package com.jt.workbench.data

import kotlin.math.roundToInt

data class SpeechPlan(
    val chunks: List<String>,
    val blockIndices: List<Int>,
    /** 每个 chunk 在对应正文块文本里的字符区间（用于朗读高亮） */
    val chunkRanges: List<IntRange?> = emptyList(),
)

/** 整体进度 0-100，按「章节序号 + 章内比例」计算，与 Web 阅读页一致。 */
fun positionToProgress(chapterIndex: Int, fraction: Float, chapterCount: Int): Int {
    if (chapterCount <= 0) return 0
    val pos = (chapterIndex.coerceAtLeast(0) + fraction.coerceIn(0f, 1f))
        .coerceIn(0f, chapterCount.toFloat())
    return ((pos / chapterCount) * 100f).roundToInt().coerceIn(0, 100)
}

/** 反向换算：整体进度 -> (章节序号, 章内比例)。 */
fun progressToPosition(progress: Int, chapterCount: Int): Pair<Int, Float> {
    if (chapterCount <= 0) return 0 to 0f
    val ratio = progress.coerceIn(0, 100) / 100f
    val pos = ratio * chapterCount
    val chapter = pos.toInt().coerceIn(0, chapterCount - 1)
    val fraction = (pos - chapter).coerceIn(0f, 1f)
    return chapter to fraction
}

fun splitSpeechText(text: String, maxLength: Int = 180): List<String> {
    if (text.isBlank()) return emptyList()
    val limit = maxLength.coerceAtLeast(20)
    val parts = Regex("[^。！？!?，,;；\\n]+[。！？!?，,;；\\n]?").findAll(text)
        .map { it.value.trim() }
        .filter { it.isNotEmpty() }
        .toList()
    val out = ArrayList<String>()
    val buffer = StringBuilder()
    fun flush() {
        if (buffer.isNotEmpty()) {
            out.add(buffer.toString())
            buffer.clear()
        }
    }
    for (part in parts) {
        if (part.length > limit) {
            flush()
            part.chunked(limit).forEach { out.add(it) }
            continue
        }
        if (buffer.length + part.length > limit) flush()
        buffer.append(part)
    }
    flush()
    return out
}

fun buildSpeechPlan(blocks: List<EpubBlock>, maxLength: Int = 180): SpeechPlan {
    val chunks = ArrayList<String>()
    val blockIndices = ArrayList<Int>()
    val chunkRanges = ArrayList<IntRange?>()
    blocks.forEachIndexed { index, block ->
        if (block is EpubBlock.Text) {
            // 记录去掉空白后的字符到原文下标的映射，朗读分块时忽略空白也能定位回正文位置
            val compact = StringBuilder()
            val positions = ArrayList<Int>()
            for (i in block.text.indices) {
                val ch = block.text[i]
                if (!ch.isWhitespace()) {
                    compact.append(ch)
                    positions.add(i)
                }
            }
            var cursor = 0
            for (chunk in splitSpeechText(block.text, maxLength)) {
                chunks.add(chunk)
                blockIndices.add(index)
                val needle = buildString {
                    for (ch in chunk) if (!ch.isWhitespace()) append(ch)
                }
                var pos = if (needle.isEmpty()) -1 else compact.indexOf(needle, cursor)
                if (pos < 0 && needle.isNotEmpty()) pos = compact.indexOf(needle)
                val range = if (pos >= 0 && pos + needle.length <= positions.size) {
                    positions[pos]..positions[pos + needle.length - 1]
                } else {
                    null
                }
                chunkRanges.add(range)
                if (pos >= 0) cursor = pos + needle.length
            }
        }
    }
    return SpeechPlan(chunks, blockIndices, chunkRanges)
}

/** 从指定正文块开始截取朗读计划；该块及之后没有可读内容时返回 null。 */
fun sliceSpeechPlan(plan: SpeechPlan, startBlockIndex: Int): SpeechPlan? {
    val start = plan.blockIndices.indexOfFirst { it >= startBlockIndex }
    if (start < 0) return null
    val ranges = if (plan.chunkRanges.size == plan.chunks.size) {
        plan.chunkRanges.subList(start, plan.chunks.size).toList()
    } else {
        emptyList()
    }
    return SpeechPlan(
        chunks = plan.chunks.subList(start, plan.chunks.size).toList(),
        blockIndices = plan.blockIndices.subList(start, plan.blockIndices.size).toList(),
        chunkRanges = ranges,
    )
}
