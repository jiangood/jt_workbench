package com.jt.workbench.data

import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode
import org.jsoup.parser.Parser
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.URLDecoder
import java.util.zip.ZipInputStream

sealed interface EpubBlock {
    data class Text(val text: String, val style: BlockStyle) : EpubBlock
    data class Image(val path: String, val alt: String? = null) : EpubBlock
}

enum class BlockStyle {
    TITLE, HEADING, SUBHEADING, BODY, QUOTE, LIST, CODE
}

data class EpubChapter(
    val title: String,
    val path: String,
    val blocks: List<EpubBlock>,
)

data class EpubTocItem(
    val label: String,
    val path: String,
    val fragment: String?,
    val depth: Int,
)

data class ParsedEpub(
    val title: String,
    val author: String?,
    val chapters: List<EpubChapter>,
    val images: Map<String, ByteArray>,
    val toc: List<EpubTocItem> = emptyList(),
)

/**
 * 轻量 EPUB 2/3 解析器：容器 -> OPF -> spine/nav/NCX -> XHTML 正文块。
 * 仅依赖 JDK Zip 与 jsoup，不依赖 WebView / Web 渲染引擎。
 */
object EpubParser {
    private data class ManifestItem(val id: String, val href: String, val mediaType: String, val properties: String)

    private val BLOCK_TEXT_TAGS = setOf(
        "p", "div", "section", "article", "main", "header", "footer", "aside",
        "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "pre",
        "tr", "td", "th", "dd", "dt", "figcaption", "figure",
    )

    fun parse(bytes: ByteArray): ParsedEpub {
        val entries = readEntries(bytes)
        val containerBytes = entries["META-INF/container.xml"]
            ?: error("EPUB 缺少 META-INF/container.xml")
        val containerDoc = Jsoup.parse(String(containerBytes, Charsets.UTF_8), "", Parser.xmlParser())
        val opfPath = containerDoc.select("rootfile").firstOrNull()?.attr("full-path")?.let { normalizePath(it) }
            ?: error("EPUB 未声明有效的 OPF 路径")
        val opfBytes = entries[opfPath] ?: error("EPUB 缺少 OPF 文件: $opfPath")
        val opfDoc = Jsoup.parse(String(opfBytes, Charsets.UTF_8), "", Parser.xmlParser())

        val title = opfDoc.select("dc\\:title, title").firstOrNull()?.text()?.trim().orEmpty().ifBlank { "未命名书籍" }
        val author = opfDoc.select("dc\\:creator, creator").firstOrNull()?.text()?.trim()?.ifBlank { null }

        val manifest = LinkedHashMap<String, ManifestItem>()
        for (item in opfDoc.select("manifest item")) {
            val id = item.attr("id").trim()
            val rawHref = item.attr("href").trim()
            if (id.isEmpty() || rawHref.isEmpty()) continue
            val href = resolvePath(opfPath, rawHref)
            manifest[id] = ManifestItem(
                id = id,
                href = href,
                mediaType = item.attr("media-type").trim().lowercase(),
                properties = item.attr("properties").trim(),
            )
        }

        val navItem = manifest.values.firstOrNull { it.properties.split(' ').contains("nav") }
        val navToc = navItem?.let { entry ->
            entries[entry.href]?.let { parseNavToc(it, entry.href) }
        }.orEmpty()
        val ncxItem = manifest.values.firstOrNull { it.mediaType == "application/x-dtbncx+xml" }
        val ncxToc = ncxItem?.let { entry ->
            entries[entry.href]?.let { parseNcxToc(it, entry.href) }
        }.orEmpty()
        val toc = if (navToc.isNotEmpty()) navToc else ncxToc

        val titles = LinkedHashMap<String, String>()
        for (entry in navToc + ncxToc) {
            if (entry.path.isNotEmpty() && entry.label.isNotBlank()) {
                titles.putIfAbsent(entry.path, entry.label)
            }
        }

        val images = LinkedHashMap<String, ByteArray>()
        for ((path, data) in entries) {
            val lower = path.lowercase()
            if (lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".png") ||
                lower.endsWith(".webp") || lower.endsWith(".gif") || lower.endsWith(".bmp")
            ) {
                images[path] = data
            }
        }

        val chapters = ArrayList<EpubChapter>()
        var chapterNo = 0
        for (itemRef in opfDoc.select("spine itemref")) {
            val idRef = itemRef.attr("idref").trim()
            val item = manifest[idRef] ?: continue
            if (item.mediaType.isNotEmpty() && !item.mediaType.contains("html") && !item.mediaType.contains("xml")) continue
            val htmlBytes = entries[item.href] ?: continue
            chapterNo++
            val html = String(htmlBytes, Charsets.UTF_8)
            val blocks = parseBlocks(html, item.href, entries)
            if (blocks.isEmpty()) continue
            var chapterTitle = titles[item.href]
            if (chapterTitle.isNullOrBlank()) {
                val doc = Jsoup.parse(html)
                chapterTitle = doc.selectFirst("h1,h2,h3,title")?.text()?.trim()?.ifBlank { null }
            }
            if (chapterTitle.isNullOrBlank()) chapterTitle = "第 $chapterNo 章"
            chapters.add(EpubChapter(chapterTitle, item.href, blocks))
        }
        if (chapters.isEmpty()) error("这本书没有可读章节")
        return ParsedEpub(title, author, chapters, images, toc)
    }

    private fun parseNavToc(navBytes: ByteArray, navHref: String): List<EpubTocItem> {
        val doc = Jsoup.parse(String(navBytes, Charsets.UTF_8))
        val navs = doc.select("nav")
        val tocNav = navs.firstOrNull { nav ->
            nav.attributes().asList().any { attr ->
                attr.key.endsWith("type", ignoreCase = true) && attr.value.contains("toc", ignoreCase = true)
            }
        } ?: navs.firstOrNull { it.selectFirst("ol, ul") != null } ?: return emptyList()
        val rootList = tocNav.children().firstOrNull {
            it.tagName().equals("ol", ignoreCase = true) || it.tagName().equals("ul", ignoreCase = true)
        } ?: tocNav.selectFirst("ol, ul") ?: return emptyList()
        val out = ArrayList<EpubTocItem>()
        collectNavItems(rootList, navHref, 0, out)
        return out
    }

    private fun collectNavItems(list: Element, baseHref: String, depth: Int, out: MutableList<EpubTocItem>) {
        for (li in list.children()) {
            if (!li.tagName().equals("li", ignoreCase = true)) continue
            val link = li.children().firstOrNull { it.tagName().equals("a", ignoreCase = true) }
            if (link != null) {
                val rawHref = link.attr("href").trim()
                val label = normalizeLabel(link.text())
                if (rawHref.isNotEmpty() && label.isNotEmpty()) {
                    val (path, fragment) = resolveLink(baseHref, rawHref)
                    if (path.isNotEmpty()) out.add(EpubTocItem(label, path, fragment, depth))
                }
            }
            val nested = li.children().firstOrNull {
                it.tagName().equals("ol", ignoreCase = true) || it.tagName().equals("ul", ignoreCase = true)
            }
            if (nested != null) collectNavItems(nested, baseHref, depth + 1, out)
        }
    }

    private fun parseNcxToc(ncxBytes: ByteArray, ncxHref: String): List<EpubTocItem> {
        val doc = Jsoup.parse(String(ncxBytes, Charsets.UTF_8), "", Parser.xmlParser())
        val navMap = doc.selectFirst("navMap") ?: return emptyList()
        val out = ArrayList<EpubTocItem>()
        collectNcxPoints(navMap, ncxHref, 0, out)
        return out
    }

    private fun collectNcxPoints(parent: Element, baseHref: String, depth: Int, out: MutableList<EpubTocItem>) {
        for (child in parent.children()) {
            if (!child.tagName().equals("navPoint", ignoreCase = true)) continue
            val label = child.children().firstOrNull { it.tagName().equals("navLabel", ignoreCase = true) }
                ?.text()?.let { normalizeLabel(it) }.orEmpty()
            val src = child.children().firstOrNull { it.tagName().equals("content", ignoreCase = true) }
                ?.attr("src")?.trim().orEmpty()
            if (label.isNotEmpty() && src.isNotEmpty()) {
                val (path, fragment) = resolveLink(baseHref, src)
                if (path.isNotEmpty()) out.add(EpubTocItem(label, path, fragment, depth))
            }
            collectNcxPoints(child, baseHref, depth + 1, out)
        }
    }

    private fun normalizeLabel(text: String): String =
        text.replace('\u00A0', ' ').replace(Regex("\\s+"), " ").trim()

    private fun resolveLink(baseFile: String, href: String): Pair<String, String?> {
        val beforeHash = href.substringBefore('#').substringBefore('?')
        val fragment = href.substringAfter('#', "").substringBefore('?').trim().ifEmpty { null }
        val path = if (beforeHash.isBlank()) baseFile else resolvePath(baseFile, beforeHash)
        return path to fragment
    }

    private fun readEntries(bytes: ByteArray): Map<String, ByteArray> {
        val map = LinkedHashMap<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                if (entry.isDirectory) continue
                val name = normalizePath(entry.name)
                if (name.isEmpty()) continue
                val out = ByteArrayOutputStream()
                val buffer = ByteArray(16 * 1024)
                while (true) {
                    val read = zip.read(buffer)
                    if (read <= 0) break
                    out.write(buffer, 0, read)
                }
                map[name] = out.toByteArray()
            }
        }
        return map
    }

    private fun parseBlocks(html: String, chapterPath: String, entries: Map<String, ByteArray>): List<EpubBlock> {
        val doc = Jsoup.parse(html)
        val body = doc.body()
        val result = ArrayList<EpubBlock>()
        collectBlocks(body, chapterPath, entries, result)
        return result
    }

    private fun collectBlocks(el: Element, chapterPath: String, entries: Map<String, ByteArray>, out: MutableList<EpubBlock>) {
        for (child in el.children()) {
            val tag = child.tagName().lowercase()
            when (tag) {
                "h1" -> addTextBlock(child, BlockStyle.TITLE, out)
                "h2", "h3" -> addTextBlock(child, BlockStyle.HEADING, out)
                "h4", "h5", "h6" -> addTextBlock(child, BlockStyle.SUBHEADING, out)
                "p" -> {
                    val text = elementText(child)
                    if (text.isNotEmpty()) out.add(EpubBlock.Text(text, BlockStyle.BODY))
                    addImages(child, chapterPath, entries, out)
                }
                "li" -> {
                    val text = elementText(child)
                    if (text.isNotEmpty()) out.add(EpubBlock.Text("• $text", BlockStyle.LIST))
                    addImages(child, chapterPath, entries, out)
                }
                "blockquote" -> {
                    val text = elementText(child)
                    if (text.isNotEmpty()) out.add(EpubBlock.Text(text, BlockStyle.QUOTE))
                    addImages(child, chapterPath, entries, out)
                }
                "pre" -> {
                    val text = child.wholeText().replace("\r\n", "\n").replace('\r', '\n').trim('\n')
                    if (text.isNotBlank()) out.add(EpubBlock.Text(text, BlockStyle.CODE))
                }
                "img", "image" -> addImages(child.parent() ?: child, chapterPath, entries, out, only = child)
                "table" -> {
                    for (row in child.select("tr")) {
                        val cells = row.select("th,td").joinToString(" | ") { clean(it.text()) }
                        if (cells.isNotBlank()) out.add(EpubBlock.Text(cells, BlockStyle.BODY))
                    }
                }
                "div", "section", "article", "main", "header", "footer", "aside", "figure", "figcaption",
                "ul", "ol", "dl", "dd", "dt", "body", "nav" -> {
                    if (child.children().isEmpty()) {
                        val text = elementText(child)
                        if (text.isNotEmpty()) out.add(EpubBlock.Text(text, BlockStyle.BODY))
                    } else {
                        collectBlocks(child, chapterPath, entries, out)
                    }
                }
                "br", "hr", "script", "style", "head" -> Unit
                else -> {
                    if (child.children().isEmpty()) {
                        val text = elementText(child)
                        if (text.isNotEmpty()) out.add(EpubBlock.Text(text, BlockStyle.BODY))
                    } else {
                        collectBlocks(child, chapterPath, entries, out)
                    }
                }
            }
        }
    }

    private fun addTextBlock(el: Element, style: BlockStyle, out: MutableList<EpubBlock>) {
        val text = elementText(el)
        if (text.isNotEmpty()) out.add(EpubBlock.Text(text, style))
    }

    private fun addImages(
        parent: Element,
        chapterPath: String,
        entries: Map<String, ByteArray>,
        out: MutableList<EpubBlock>,
        only: Element? = null,
    ) {
        val nodes = if (only != null) listOf(only) else parent.select("img, image")
        for (img in nodes) {
            val rawSrc = img.attr("src").ifBlank { img.attr("xlink:href") }.ifBlank { img.attr("href") }.trim()
            if (rawSrc.isEmpty() || rawSrc.startsWith("data:", ignoreCase = true) ||
                rawSrc.startsWith("http://", ignoreCase = true) || rawSrc.startsWith("https://", ignoreCase = true)
            ) continue
            val path = resolvePath(chapterPath, rawSrc)
            if (entries.containsKey(path)) {
                val lower = path.lowercase()
                if (lower.endsWith(".svg")) continue
                val alt = img.attr("alt").trim().ifBlank { null }
                out.add(EpubBlock.Image(path, alt))
            }
        }
    }

    /** 提取块内文本：保留 `<br>` 与嵌套块级元素产生的换行，避免整段文字被拼成一行。 */
    private fun elementText(el: Element): String {
        val sb = StringBuilder()
        for (child in el.childNodes()) appendTextNode(child, sb)
        return cleanLines(sb.toString())
    }

    private fun appendTextNode(node: Node, sb: StringBuilder) {
        when (node) {
            is TextNode -> sb.append(node.text())
            is Element -> {
                val tag = node.tagName().lowercase()
                if (tag == "script" || tag == "style" || tag == "noscript" || tag == "svg") return
                if (tag == "br") {
                    sb.append('\n')
                    return
                }
                val block = tag in BLOCK_TEXT_TAGS
                if (block && sb.isNotEmpty() && !sb.endsWith("\n")) sb.append('\n')
                for (child in node.childNodes()) appendTextNode(child, sb)
                if (block && sb.isNotEmpty() && !sb.endsWith("\n")) sb.append('\n')
            }
            else -> Unit
        }
    }

    private fun cleanLines(text: String): String =
        text.replace('\u00A0', ' ')
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .split('\n')
            .map { it.replace(Regex("[\\t ]+"), " ").trim() }
            .filter { it.isNotEmpty() }
            .joinToString("\n")

    private fun clean(text: String): String =
        text.replace('\u00A0', ' ').replace(Regex("\\s+"), " ").trim()

    private fun resolvePath(baseFile: String, href: String): String {
        val cleanedHref = href.substringBefore('#').substringBefore('?')
        if (cleanedHref.isEmpty()) return ""
        val decoded = runCatching {
            URLDecoder.decode(cleanedHref.replace("+", "%2B"), "UTF-8")
        }.getOrDefault(cleanedHref)
        if (decoded.startsWith("/")) return normalizePath(decoded)
        val baseDir = baseFile.substringBeforeLast('/', "")
        return normalizePath(if (baseDir.isEmpty()) decoded else "$baseDir/$decoded")
    }

    private fun normalizePath(path: String): String {
        val text = path.replace('\\', '/').trim().trimStart('/')
        val parts = ArrayList<String>()
        for (part in text.split('/')) {
            when (part) {
                "", "." -> Unit
                ".." -> if (parts.isNotEmpty()) parts.removeAt(parts.size - 1)
                else -> parts.add(part)
            }
        }
        return parts.joinToString("/")
    }
}
