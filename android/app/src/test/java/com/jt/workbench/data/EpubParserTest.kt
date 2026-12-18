package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class EpubParserTest {
    private fun buildEpub(): ByteArray {
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zip ->
            fun add(name: String, text: String) {
                zip.putNextEntry(ZipEntry(name))
                zip.write(text.toByteArray(Charsets.UTF_8))
                zip.closeEntry()
            }
            add("mimetype", "application/epub+zip")
            add("META-INF/container.xml", """
                <?xml version="1.0"?>
                <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
                  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
                </container>
            """.trimIndent())
            add("OEBPS/content.opf", """
                <?xml version="1.0" encoding="UTF-8"?>
                <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
                  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                    <dc:title>测试书籍</dc:title>
                    <dc:creator>测试作者</dc:creator>
                  </metadata>
                  <manifest>
                    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
                    <item id="c1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/>
                    <item id="img" href="images/pic.png" media-type="image/png"/>
                  </manifest>
                  <spine><itemref idref="c1"/></spine>
                </package>
            """.trimIndent())
            add("OEBPS/nav.xhtml", """
                <html><body>
                  <nav epub:type="toc">
                    <ol>
                      <li>
                        <a href="text/chapter1.xhtml">第一章 开始</a>
                        <ol>
                          <li><a href="text/chapter1.xhtml#sec1">第一节</a></li>
                        </ol>
                      </li>
                    </ol>
                  </nav>
                </body></html>
            """.trimIndent())
            add("OEBPS/text/chapter1.xhtml", """
                <html><body>
                  <h1>第一章</h1>
                  <p>中文正文 <strong>加粗</strong></p>
                  <p>第一行<br/>第二行</p>
                  <blockquote>引用内容</blockquote>
                  <img src="../images/pic.png" alt="插图"/>
                </body></html>
            """.trimIndent())
            zip.putNextEntry(ZipEntry("OEBPS/images/pic.png"))
            zip.write(byteArrayOf(1, 2, 3, 4))
            zip.closeEntry()
        }
        return out.toByteArray()
    }

    @Test
    fun parsesMetadataTocBlocksAndImages() {
        val parsed = EpubParser.parse(buildEpub())
        assertEquals("测试书籍", parsed.title)
        assertEquals("测试作者", parsed.author)
        assertEquals(1, parsed.chapters.size)
        val chapter = parsed.chapters[0]
        assertEquals("第一章 开始", chapter.title)
        val texts = chapter.blocks.filterIsInstance<EpubBlock.Text>()
        assertTrue(texts.any { it.style == BlockStyle.TITLE && it.text == "第一章" })
        assertTrue(texts.any { it.style == BlockStyle.BODY && it.text.contains("中文正文") })
        assertTrue(texts.any { it.style == BlockStyle.BODY && it.text == "第一行\n第二行" })
        assertTrue(texts.any { it.style == BlockStyle.QUOTE && it.text == "引用内容" })
        val image = chapter.blocks.filterIsInstance<EpubBlock.Image>().first()
        assertEquals("OEBPS/images/pic.png", image.path)
        assertEquals("插图", image.alt)
        assertTrue(parsed.images.containsKey(image.path))
    }

    @Test
    fun parsesNestedTocWithFragments() {
        val parsed = EpubParser.parse(buildEpub())
        assertEquals(2, parsed.toc.size)
        val first = parsed.toc[0]
        assertEquals("第一章 开始", first.label)
        assertEquals("OEBPS/text/chapter1.xhtml", first.path)
        assertEquals(null, first.fragment)
        assertEquals(0, first.depth)
        val second = parsed.toc[1]
        assertEquals("第一节", second.label)
        assertEquals("OEBPS/text/chapter1.xhtml", second.path)
        assertEquals("sec1", second.fragment)
        assertEquals(1, second.depth)
    }
}
