package com.jt.workbench

import java.io.File
import java.text.Normalizer
import java.util.Locale
import java.util.PriorityQueue
import org.json.JSONArray
import org.json.JSONObject

/**
 * MOSS-TTS-Nano 的 SentencePiece BPE 分词器（纯 Kotlin，无原生依赖）。
 *
 * <p>tokenizer.json 由构建脚本从官方 tokenizer.model 转换而来：
 * `{"pieces":[[piece, score, type], ...]}`。归一化采用 Unicode NFKC + 空白折叠，
 * 与官方 SentencePiece 的 nmt_nfkc 行为保持接近；BPE 合并按词片 score 从高到低进行，
 * 未收录字符走 UTF-8 字节回退。</p>
 */
class MossTokenizer private constructor(
    private val pieces: HashMap<String, Piece>,
    private val byteIds: HashMap<Int, Int>,
) {
    private data class Piece(val id: Int, val score: Double, val type: Int)

    private data class MergeCandidate(
        val left: Int,
        val right: Int,
        val merged: String,
        val score: Double,
        val length: Int,
        val order: Long,
    )

    fun encode(text: String): IntArray {
        val normalized = normalize(text)
        if (normalized.isEmpty()) return IntArray(0)
        val symbols = ArrayList<String>(normalized.length)
        var index = 0
        while (index < normalized.length) {
            val codePoint = normalized.codePointAt(index)
            val step = Character.charCount(codePoint)
            symbols.add(normalized.substring(index, index + step))
            index += step
        }
        val total = symbols.size
        if (total == 0) return IntArray(0)
        val alive = BooleanArray(total) { true }
        val prev = IntArray(total) { it - 1 }
        val next = IntArray(total) { if (it + 1 < total) it + 1 else -1 }
        var order = 0L
        val queue = PriorityQueue<MergeCandidate>(
            compareByDescending<MergeCandidate> { it.score }
                .thenByDescending { it.length }
                .thenBy { it.order }
        )

        fun push(left: Int) {
            if (left < 0 || !alive[left]) return
            val right = next[left]
            if (right < 0 || !alive[right]) return
            val merged = symbols[left] + symbols[right]
            val piece = pieces[merged] ?: return
            if (piece.type != TYPE_NORMAL && piece.type != TYPE_USER_DEFINED) return
            queue.add(MergeCandidate(left, right, merged, piece.score, merged.length, order++))
        }

        for (i in 0 until total) push(i)
        while (queue.isNotEmpty()) {
            val candidate = queue.poll() ?: break
            val left = candidate.left
            val right = candidate.right
            if (!alive[left] || !alive[right] || next[left] != right) continue
            if (symbols[left] + symbols[right] != candidate.merged) continue
            symbols[left] = candidate.merged
            alive[right] = false
            next[left] = next[right]
            val afterRight = next[right]
            if (afterRight >= 0) prev[afterRight] = left
            push(prev[left])
            push(left)
        }

        val out = ArrayList<Int>(total)
        for (i in 0 until total) {
            if (!alive[i]) continue
            val symbol = symbols[i]
            val piece = pieces[symbol]
            if (piece != null && (piece.type == TYPE_NORMAL || piece.type == TYPE_USER_DEFINED)) {
                out.add(piece.id)
                continue
            }
            val bytes = symbol.toByteArray(Charsets.UTF_8)
            for (byte in bytes) {
                val id = byteIds[byte.toInt() and 0xff]
                if (id != null) out.add(id)
            }
        }
        return out.toIntArray()
    }

    /** SentencePiece nmt_nfkc 的近似：NFKC、去控制字符、空白折叠、加 ▁ 前缀。 */
    fun normalize(text: String): String {
        val nfkc = Normalizer.normalize(text, Normalizer.Form.NFKC)
        val sb = StringBuilder(nfkc.length + 2)
        var pendingSpace = false
        for (ch in nfkc) {
            val category = Character.getType(ch)
            if (ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '\u00A0' ||
                Character.isWhitespace(ch) || Character.isSpaceChar(ch)
            ) {
                if (sb.isNotEmpty()) pendingSpace = true
                continue
            }
            if (category == Character.CONTROL.toInt() || category == Character.FORMAT.toInt()) {
                continue
            }
            if (pendingSpace) {
                sb.append(' ')
                pendingSpace = false
            }
            sb.append(ch)
        }
        val cleaned = sb.toString().trim(' ')
        if (cleaned.isEmpty()) return ""
        return "▁" + cleaned.replace(' ', '▁')
    }

    companion object {
        private const val TYPE_NORMAL = 1
        private const val TYPE_USER_DEFINED = 4
        private const val TYPE_BYTE = 6

        fun load(file: File): MossTokenizer {
            require(file.isFile) { "Missing tokenizer file: ${file.absolutePath}" }
            val root = JSONObject(file.readText(Charsets.UTF_8))
            val array: JSONArray = root.getJSONArray("pieces")
            val pieces = HashMap<String, Piece>(array.length() * 2)
            val byteIds = HashMap<Int, Int>()
            for (i in 0 until array.length()) {
                val row = array.getJSONArray(i)
                val piece = row.getString(0)
                val score = row.getDouble(1)
                val type = row.getInt(2)
                if (type == TYPE_NORMAL || type == TYPE_USER_DEFINED) {
                    pieces[piece] = Piece(i, score, type)
                } else if (type == TYPE_BYTE) {
                    val value = parseBytePiece(piece)
                    if (value != null) byteIds[value] = i
                }
            }
            if (pieces.isEmpty()) error("Tokenizer vocabulary is empty")
            return MossTokenizer(pieces, byteIds)
        }

        private fun parseBytePiece(piece: String): Int? {
            val lower = piece.lowercase(Locale.US)
            if (!lower.startsWith("<0x") || !lower.endsWith(">")) return null
            return lower.substring(3, lower.length - 1).toIntOrNull(16)
        }
    }
}
