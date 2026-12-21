package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ZsxqContentTest {

    @Test
    fun parseArticleKeepsParagraphsAndDropsScripts() {
        val html = """
            <div>
              <script>alert('bad')</script>
              <p>第一段<br>换行</p>
              <p>第二段 &amp; 内容</p>
            </div>
        """.trimIndent()
        val content = ZsxqContent.parseArticle(html)
        assertEquals("第一段\n换行\n\n第二段 & 内容", content.text)
        assertTrue(content.images.isEmpty())
    }

    @Test
    fun parseArticleExtractsOnlyOfficialImages() {
        val html = """
            <p>正文</p>
            <img src="https://images.zsxq.com/abc.jpg">
            <img src="//images.zsxq.com/def.jpg">
            <img src="https://example.com/evil.jpg">
        """.trimIndent()
        val content = ZsxqContent.parseArticle(html)
        assertEquals(
            listOf(
                "/zsxq/image?u=" + java.net.URLEncoder.encode("https://images.zsxq.com/abc.jpg", "UTF-8"),
                "/zsxq/image?u=" + java.net.URLEncoder.encode("https://images.zsxq.com/def.jpg", "UTF-8"),
            ),
            content.images.map { ZsxqContent.imagePath(it) },
        )
        assertEquals(listOf("https://images.zsxq.com/abc.jpg", "https://images.zsxq.com/def.jpg"), content.images)
    }

    @Test
    fun parseImageListHandlesJsonArrayAndLegacySingleValue() {
        assertEquals(
            listOf("zsxq/a.jpg", "https://images.zsxq.com/b.jpg"),
            ZsxqContent.parseImageList("""["zsxq/a.jpg", "https://images.zsxq.com/b.jpg"]"""),
        )
        assertEquals(listOf("zsxq/legacy.jpg"), ZsxqContent.parseImageList("zsxq/legacy.jpg"))
        assertTrue(ZsxqContent.parseImageList("null").isEmpty())
        assertTrue(ZsxqContent.parseImageList(null).isEmpty())
    }

    @Test
    fun topicImagesFallsBackToCover() {
        assertEquals(listOf("zsxq/cover.jpg"), ZsxqContent.topicImages(null, "zsxq/cover.jpg"))
        assertEquals(listOf("zsxq/a.jpg"), ZsxqContent.topicImages("""["zsxq/a.jpg"]""", "zsxq/cover.jpg"))
    }

    @Test
    fun imagePathRejectsUnknownHostsAndProxiesKeys() {
        assertEquals("", ZsxqContent.imagePath("https://example.com/a.jpg"))
        assertEquals("/zsxq/image?key=zsxq%2Fa.jpg", ZsxqContent.imagePath("zsxq/a.jpg"))
        assertEquals("", ZsxqContent.imagePath("null"))
    }

    @Test
    fun decodeRichTextRestoresPlanetLinks() {
        val raw = "看《<e type=\"web\" href=\"https%3A%2F%2Fexample.com\" title=\"%E6%BB%A1%E4%BB%93%E7%BB%BF\" />》"
        assertEquals("看《满仓绿》", ZsxqContent.decodeRichText(raw))
        assertEquals("", ZsxqContent.decodeRichText("null"))
    }
}
