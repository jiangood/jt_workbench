package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.book.entity.Book;
import com.jt.workbench.modules.book.service.BookResource;
import com.jt.workbench.modules.book.service.BookResourceNotFoundException;
import com.jt.workbench.modules.zsxq.dto.ZsxqTocItem;
import com.jt.workbench.modules.zsxq.entity.ZsxqColumn;
import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import com.jt.workbench.modules.zsxq.repo.ZsxqColumnRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqGroupRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqTopicRepository;
import org.junit.jupiter.api.Test;

import javax.xml.parsers.DocumentBuilderFactory;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** 专栏虚拟 EPUB：结构、正文清洗与路径校验。 */
class ZsxqColumnContentProviderTest {

    private final ZsxqColumnRepository columnRepository = mock(ZsxqColumnRepository.class);
    private final ZsxqGroupRepository groupRepository = mock(ZsxqGroupRepository.class);
    private final ZsxqTopicRepository topicRepository = mock(ZsxqTopicRepository.class);
    private final ZsxqTopicHtmlService htmlService = mock(ZsxqTopicHtmlService.class);
    private final ZsxqColumnContentProvider provider =
            new ZsxqColumnContentProvider(topicRepository, htmlService, columnRepository, groupRepository);

    @Test
    void buildsOpfAndNavFromColumnToc() throws Exception {
        givenColumn();
        when(topicRepository.findColumnToc("c1"))
                .thenReturn(List.of(new ZsxqTocItem("t1", "第一篇", "2026-01-01T10:00:00")));

        String opf = text(provider.open(book(), "v1", "OEBPS/content.opf"));
        assertTrue(opf.contains("<dc:title>测试专栏</dc:title>"));
        assertTrue(opf.contains("href=\"ch-t1.xhtml\""));
        assertTrue(opf.contains("<itemref idref=\"ch-t1\"/>"));
        assertXml(opf);

        String nav = text(provider.open(book(), "v1", "OEBPS/nav.xhtml"));
        assertTrue(nav.contains("ch-t1.xhtml"));
        assertTrue(nav.contains("第一篇"));
        assertXml(nav);
    }

    @Test
    void sanitizesChapterAndRewritesZsxqImages() throws Exception {
        givenColumn();
        ZsxqTopic topic = new ZsxqTopic();
        topic.setId("t1");
        topic.setColumnId("c1");
        topic.setVisible(true);
        topic.setArticleTitle("标题");
        topic.setSourceCreateTime("2026-01-01T10:00:00");
        String content = "<p>正文</p><script>alert(1)</script>"
                + "<img src=\"https://images.zsxq.com/a.jpg\" srcset=\"x\"/>";
        topic.setArticleContent(content);
        when(topicRepository.findById("t1")).thenReturn(Optional.of(topic));
        when(htmlService.ensure(topic)).thenReturn(content);

        String chapter = text(provider.open(book(), "v1", "OEBPS/ch-t1.xhtml"));
        assertTrue(chapter.contains("<h1 class=\"chapter-title\">标题</h1>"));
        assertTrue(chapter.contains("正文"));
        assertFalse(chapter.contains("alert(1)"));
        assertFalse(chapter.contains("script"));
        assertTrue(chapter.contains("../../../../../admin/zsxq/image?u="));
        assertXml(chapter);
    }

    @Test
    void rejectsPathTraversalAndUnknownChapter() {
        givenColumn();
        assertThrows(BookResourceNotFoundException.class,
                () -> provider.open(book(), "v1", "OEBPS/../content.opf"));
        assertThrows(BookResourceNotFoundException.class,
                () -> provider.open(book(), "v1", "OEBPS/ch-missing.xhtml"));
    }

    @Test
    void emptyColumnGetsPlaceholderChapter() throws Exception {
        givenColumn();
        when(topicRepository.findColumnToc("c1")).thenReturn(List.of());

        String opf = text(provider.open(book(), "v1", "OEBPS/content.opf"));
        assertTrue(opf.contains("ch-empty.xhtml"));
        assertXml(opf);

        String chapter = text(provider.open(book(), "v1", "OEBPS/ch-empty.xhtml"));
        assertTrue(chapter.contains("暂无文章"));
        assertXml(chapter);
    }

    @Test
    void versionFollowsTopicCountAndLastUpdate() {
        when(topicRepository.countColumnTopics("c1")).thenReturn(3L);
        LocalDateTime updated = LocalDateTime.of(2026, 1, 2, 3, 4, 5);
        when(topicRepository.maxColumnUpdateTime("c1")).thenReturn(updated);

        long stamp = updated.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
        assertEquals("c3-" + stamp, provider.version(book()));
    }

    private void givenColumn() {
        ZsxqColumn column = new ZsxqColumn();
        column.setColumnId("c1");
        column.setName("测试专栏");
        column.setGroupId("g1");
        column.setVisible(true);
        when(columnRepository.findByColumnId("c1")).thenReturn(Optional.of(column));

        ZsxqGroup group = new ZsxqGroup();
        group.setName("测试星球");
        when(groupRepository.findById("g1")).thenReturn(Optional.of(group));
    }

    private Book book() {
        Book book = new Book();
        book.setSourceType(ZsxqVirtualBookService.SOURCE_COLUMN);
        book.setSourceRef("c1");
        return book;
    }

    private String text(BookResource resource) throws Exception {
        return new String(resource.body().getContentAsByteArray(), StandardCharsets.UTF_8);
    }

    private void assertXml(String content) throws Exception {
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        factory.newDocumentBuilder().parse(new ByteArrayInputStream(content.getBytes(StandardCharsets.UTF_8)));
    }
}
