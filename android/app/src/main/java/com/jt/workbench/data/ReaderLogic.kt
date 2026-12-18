package com.jt.workbench.data

import kotlin.math.roundToInt

data class SpeechPlan(
    val chunks: List<String>,
    val blockIndices: List<Int>,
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
    blocks.forEachIndexed { index, block ->
        if (block is EpubBlock.Text) {
            for (chunk in splitSpeechText(block.text, maxLength)) {
                chunks.add(chunk)
                blockIndices.add(index)
            }
        }
    }
    return SpeechPlan(chunks, blockIndices)
}

/** 从指定正文块开始截取朗读计划；该块及之后没有可读内容时返回 null。 */
fun sliceSpeechPlan(plan: SpeechPlan, startBlockIndex: Int): SpeechPlan? {
    val start = plan.blockIndices.indexOfFirst { it >= startBlockIndex }
    if (start < 0) return null
    return SpeechPlan(
        chunks = plan.chunks.subList(start, plan.chunks.size).toList(),
        blockIndices = plan.blockIndices.subList(start, plan.blockIndices.size).toList(),
    )
}
