package com.jt.workbench.data

import org.jsoup.Jsoup
import org.jsoup.nodes.TextNode
import org.jsoup.parser.Parser
import java.net.URLDecoder
import java.net.URLEncoder

data class ZsxqArticleContent(
    val text: String,
    val images: List<String>,
)

/** 知识星球内容解析：HTML/富文本转可读文本、图片代理地址、images JSON 数组。纯 Kotlin/Jsoup，便于单测。 */
object ZsxqContent {
    private const val OFFICIAL_IMAGE_PREFIX = "https://images.zsxq.com/"
    private val RICH_TAG_RE = Regex("<e\\b([^>]*?)(?:/\\s*>|>([\\s\\S]*?)</e\\s*>)", RegexOption.IGNORE_CASE)
    private val ATTR_RE = Regex("([^\\s=/>]+)(?:\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'=<>`]+)))?")

    fun parseArticle(rawHtml: String?): ZsxqArticleContent {
        val html = cleanHtml(rawHtml)
        if (html.isEmpty()) return ZsxqArticleContent("", emptyList())
        val images = extractArticleImages(html).filter { imagePath(it).isNotEmpty() }.distinct()
        return ZsxqArticleContent(htmlToReadableText(html), images)
    }

    fun htmlToReadableText(rawHtml: String?): String {
        val html = cleanHtml(rawHtml)
        if (html.isEmpty()) return ""
        val doc = Jsoup.parse(html)
        doc.select("script,style,iframe,noscript,object,embed,form,button").remove()
        doc.select("br").forEach { it.replaceWith(TextNode("\n")) }
        doc.select("li").forEach { it.prependText("· ") }
        doc.select("p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre,tr").forEach { it.prependText("\n\n") }
        return doc.body().wholeText()
            .replace('\u00a0', ' ')
            .replace(Regex("[ \\t]+\\n"), "\n")
            .replace(Regex("\\n{3,}"), "\n\n")
            .trim()
    }

    fun extractArticleImages(rawHtml: String?): List<String> {
        val html = cleanHtml(rawHtml)
        if (html.isEmpty()) return emptyList()
        val doc = Jsoup.parse(html)
        return doc.select("img").mapNotNull { img ->
            val src = img.attr("src").trim().ifEmpty { img.attr("data-src").trim() }
            when {
                src.isEmpty() -> null
                src.startsWith("//") -> "https:$src"
                else -> src
            }
        }.distinct()
    }

    /** 对象存储 key 走站内代理；旧外链仅允许星球官方图片域名，统一经 /zsxq/image 代理。 */
    fun imagePath(value: String): String {
        val v = value.trim()
        if (v.isEmpty() || v.equals("null", ignoreCase = true)) return ""
        if (v.startsWith("http://", ignoreCase = true) || v.startsWith("https://", ignoreCase = true)) {
            return if (v.startsWith(OFFICIAL_IMAGE_PREFIX, ignoreCase = true)) {
                "/zsxq/image?u=${URLEncoder.encode(v, "UTF-8")}"
            } else {
                ""
            }
        }
        if (v.startsWith("/zsxq/image")) return v
        if (v.startsWith("/")) return ""
        return "/zsxq/image?key=${URLEncoder.encode(v, "UTF-8")}"
    }

    /** images 列为 JSON 字符串数组；兼容旧数据的单个 key/URL。 */
    fun parseImageList(raw: String?): List<String> {
        val s = raw?.trim().orEmpty()
        if (s.isEmpty() || s.equals("null", ignoreCase = true)) return emptyList()
        if (!s.startsWith("[")) return listOf(s)
        val out = mutableListOf<String>()
        var i = 1
        while (i < s.length) {
            while (i < s.length && (s[i].isWhitespace() || s[i] == ',')) i++
            if (i >= s.length || s[i] == ']') break
            if (s[i] != '"') {
                i++
                continue
            }
            i++
            val sb = StringBuilder()
            while (i < s.length) {
                val c = s[i++]
                if (c == '\\' && i < s.length) {
                    when (val e = s[i++]) {
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        '"' -> sb.append('"')
                        '\\' -> sb.append('\\')
                        '/' -> sb.append('/')
                        'u' -> {
                            if (i + 4 <= s.length) {
                                val hex = s.substring(i, i + 4)
                                i += 4
                                hex.toIntOrNull(16)?.let { sb.append(it.toChar()) }
                            }
                        }
                        else -> sb.append(e)
                    }
                } else if (c == '"') {
                    break
                } else {
                    sb.append(c)
                }
            }
            val value = sb.toString().trim()
            if (value.isNotEmpty()) out.add(value)
        }
        return out
    }

    fun topicImages(images: String?, cover: String?): List<String> {
        val list = parseImageList(images)
        if (list.isNotEmpty()) return list
        val c = cover?.trim().orEmpty()
        return if (c.isNotEmpty() && !c.equals("null", ignoreCase = true)) listOf(c) else emptyList()
    }

    /** 星球正文里的自定义 <e .../> 富文本标记还原为可读文本。 */
    fun decodeRichText(raw: String?): String {
        val source = raw?.trim().orEmpty()
        if (source.isEmpty() || source.equals("null", ignoreCase = true)) return ""
        val sb = StringBuilder()
        var cursor = 0
        for (match in RICH_TAG_RE.findAll(source)) {
            if (match.range.first > cursor) {
                sb.append(decodeEntities(source.substring(cursor, match.range.first)))
            }
            val attrs = parseAttributes(match.groupValues[1])
            val title = decodeAttribute(
                attrs["title"] ?: attrs["name"] ?: attrs["text"] ?: attrs["value"] ?: ""
            )
            val body = decodeEntities(match.groupValues[2]).trim()
            val label = title.ifBlank { body }
            if (label.isNotBlank()) sb.append(label)
            cursor = match.range.last + 1
        }
        if (cursor < source.length) sb.append(decodeEntities(source.substring(cursor)))
        return sb.toString().replace('\u00a0', ' ').trim()
    }

    private fun cleanHtml(raw: String?): String {
        val html = raw?.trim().orEmpty()
        return if (html.isEmpty() || html.equals("null", ignoreCase = true)) "" else html
    }

    private fun parseAttributes(source: String): Map<String, String> {
        val attrs = LinkedHashMap<String, String>()
        for (match in ATTR_RE.findAll(source)) {
            val name = match.groupValues[1].lowercase()
            val value = match.groupValues[2].ifEmpty { match.groupValues[3] }.ifEmpty { match.groupValues[4] }
            attrs[name] = value
        }
        return attrs
    }

    private fun decodeEntities(value: String): String = Parser.unescapeEntities(value, false)

    private fun decodeAttribute(value: String): String {
        val decoded = runCatching { URLDecoder.decode(value, "UTF-8") }.getOrDefault(value)
        return decodeEntities(decoded)
    }
}
