package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.book.entity.Book;
import com.jt.workbench.modules.book.service.BookResource;
import com.jt.workbench.modules.book.service.BookResourceNotFoundException;
import com.jt.workbench.modules.zsxq.dto.ZsxqTocItem;
import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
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
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** 星主信息流虚拟 EPUB：目录、星主过滤与版本。 */
class ZsxqOwnerContentProviderTest {

    private final ZsxqGroupRepository groupRepository = mock(ZsxqGroupRepository.class);
    private final ZsxqTopicRepository topicRepository = mock(ZsxqTopicRepository.class);
    private final ZsxqTopicHtmlService htmlService = mock(ZsxqTopicHtmlService.class);
    private final ZsxqOwnerContentProvider provider =
            new ZsxqOwnerContentProvider(topicRepository, htmlService, groupRepository);

    @Test
    void buildsOpfWithGroupTitleAndOwner() throws Exception {
        givenGroup();
        when(topicRepository.findOwnerToc("g1"))
                .thenReturn(List.of(new ZsxqTocItem("t1", "星主帖", "2026-01-01T10:00:00")));

        String opf = text(provider.open(book(), "v1", "OEBPS/content.opf"));
        assertTrue(opf.contains("<dc:title>测试星球 · 星主</dc:title>"));
        assertTrue(opf.contains("<dc:creator>星主</dc:creator>"));
        assertTrue(opf.contains("ch-t1.xhtml"));
        assertXml(opf);
    }

    @Test
    void rendersOwnerChapter() throws Exception {
        givenGroup();
        ZsxqTopic topic = new ZsxqTopic();
        topic.setId("t1");
        topic.setGroupId("g1");
        topic.setAuthor("星主");
        topic.setVisible(true);
        topic.setArticleTitle("标题");
        topic.setSourceCreateTime("2026-01-01T10:00:00");
        when(topicRepository.findById("t1")).thenReturn(Optional.of(topic));
        when(htmlService.ensure(topic)).thenReturn("<p>正文</p>");

        String chapter = text(provider.open(book(), "v1", "OEBPS/ch-t1.xhtml"));
        assertTrue(chapter.contains("标题"));
        assertTrue(chapter.contains("正文"));
        assertXml(chapter);
    }

    @Test
    void rejectsNonOwnerChapter() {
        givenGroup();
        ZsxqTopic topic = new ZsxqTopic();
        topic.setId("t1");
        topic.setGroupId("g1");
        topic.setAuthor("其他成员");
        topic.setVisible(true);
        when(topicRepository.findById("t1")).thenReturn(Optional.of(topic));

        assertThrows(BookResourceNotFoundException.class,
                () -> provider.open(book(), "v1", "OEBPS/ch-t1.xhtml"));
    }

    @Test
    void versionFollowsOwnerTopicCountAndUpdate() {
        when(topicRepository.countOwnerTopics("g1")).thenReturn(5L);
        LocalDateTime updated = LocalDateTime.of(2026, 2, 3, 4, 5, 6);
        when(topicRepository.maxOwnerUpdateTime("g1")).thenReturn(updated);

        long stamp = updated.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
        assertEquals("o5-" + stamp, provider.version(book()));
    }

    private void givenGroup() {
        ZsxqGroup group = new ZsxqGroup();
        group.setId("g1");
        group.setName("测试星球");
        group.setOwner("星主");
        group.setOwnerId("9");
        when(groupRepository.findById("g1")).thenReturn(Optional.of(group));
    }

    private Book book() {
        Book book = new Book();
        book.setSourceType(ZsxqVirtualBookService.SOURCE_OWNER);
        book.setSourceRef("g1");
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
