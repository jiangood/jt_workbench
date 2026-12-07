package com.jt.workbench.modules.zsxq.repo;

import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest;
import org.springframework.boot.jdbc.test.autoconfigure.AutoConfigureTestDatabase;
import org.springframework.boot.jpa.test.autoconfigure.TestEntityManager;
import org.springframework.boot.persistence.autoconfigure.EntityScan;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.jpa.repository.config.EnableJpaRepositories;
import org.springframework.test.context.ContextConfiguration;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** 仓库查询初始化与 CLOB 正文搜索回归：避免应用启动阶段查询校验失败。 */
@DataJpaTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:zsxq-topic-repository;MODE=MySQL;DB_CLOSE_DELAY=-1",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "spring.jpa.hibernate.ddl-auto=create-drop",
        "spring.jpa.properties.hibernate.dialect=org.hibernate.dialect.H2Dialect"
})
@ContextConfiguration(classes = ZsxqTopicRepositoryTest.RepositoryTestConfig.class)
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)
class ZsxqTopicRepositoryTest {

    @Autowired
    private TestEntityManager entityManager;

    @Autowired
    private ZsxqTopicRepository repository;

    @Test
    void searchMatchesArticleContentCaseInsensitively() {
        ZsxqTopic topic = new ZsxqTopic();
        topic.setId("topic-1");
        topic.setTopicId("123");
        topic.setGroupId("group-1");
        topic.setAuthorId("author-1");
        topic.setArticleTitle("标题");
        topic.setArticleContent("<p>" + "x".repeat(12_000) + "Hibernate CLOB Search</p>");
        entityManager.persistAndFlush(topic);
        entityManager.clear();

        Page<ZsxqTopic> result = repository.search(
                "clob search", null, false, null, PageRequest.of(0, 10));

        assertEquals(1, result.getTotalElements());
        assertTrue(result.getContent().stream().anyMatch(item -> "topic-1".equals(item.getId())));
    }

    @Test
    void searchFiltersByRead() {
        ZsxqTopic read = new ZsxqTopic();
        read.setId("topic-read");
        read.setTopicId("1");
        read.setGroupId("g1");
        read.setDigest("已读内容");
        read.setRead(true);
        entityManager.persistAndFlush(read);

        ZsxqTopic unread = new ZsxqTopic();
        unread.setId("topic-unread");
        unread.setTopicId("2");
        unread.setGroupId("g1");
        unread.setDigest("未读内容");
        unread.setRead(false);
        entityManager.persistAndFlush(unread);

        ZsxqTopic plain = new ZsxqTopic();
        plain.setId("topic-plain");
        plain.setTopicId("3");
        plain.setGroupId("g1");
        plain.setDigest("默认未读内容");
        entityManager.persistAndFlush(plain);
        entityManager.clear();

        Page<ZsxqTopic> readResult = repository.search(null, null, false, "READ", PageRequest.of(0, 10));
        assertEquals(1, readResult.getTotalElements());
        assertEquals("topic-read", readResult.getContent().get(0).getId());

        Page<ZsxqTopic> unreadResult = repository.search(null, null, false, "UNREAD", PageRequest.of(0, 10));
        assertEquals(2, unreadResult.getTotalElements());
        assertTrue(unreadResult.getContent().stream().anyMatch(item -> "topic-unread".equals(item.getId())));
        assertTrue(unreadResult.getContent().stream().anyMatch(item -> "topic-plain".equals(item.getId())));

        Page<ZsxqTopic> allResult = repository.search(null, null, false, null, PageRequest.of(0, 10));
        assertEquals(3, allResult.getTotalElements());
    }

    @Test
    void searchCountsReadDistributionWithKeyword() {
        ZsxqTopic read = new ZsxqTopic();
        read.setId("topic-count-read");
        read.setTopicId("11");
        read.setGroupId("g1");
        read.setDigest("筛选统计 已读");
        read.setRead(true);
        entityManager.persistAndFlush(read);

        ZsxqTopic unread = new ZsxqTopic();
        unread.setId("topic-count-unread");
        unread.setTopicId("12");
        unread.setGroupId("g1");
        unread.setDigest("筛选统计 未读");
        unread.setRead(false);
        entityManager.persistAndFlush(unread);

        ZsxqTopic other = new ZsxqTopic();
        other.setId("topic-count-other");
        other.setTopicId("13");
        other.setGroupId("g1");
        other.setDigest("其他内容");
        entityManager.persistAndFlush(other);
        entityManager.clear();

        PageRequest single = PageRequest.of(0, 1);
        assertEquals(2, repository.search("筛选统计", null, false, null, single).getTotalElements());
        assertEquals(1, repository.search("筛选统计", null, false, "READ", single).getTotalElements());
        assertEquals(1, repository.search("筛选统计", null, false, "UNREAD", single).getTotalElements());
    }

    /** 专栏目录：只返回当前专栏、未软删除的文章，按发布时间正序且带标题/已读状态。 */
    @Test
    void columnTocReturnsVisibleArticlesInSourceOrder() {
        ZsxqTopic later = new ZsxqTopic();
        later.setId("toc-later");
        later.setTopicId("toc-t2");
        later.setColumnId("column-a");
        later.setArticleTitle("第二篇");
        later.setSourceCreateTime("2025-02-01T08:00:00+0800");
        later.setRead(true);
        entityManager.persistAndFlush(later);

        ZsxqTopic earlier = new ZsxqTopic();
        earlier.setId("toc-earlier");
        earlier.setTopicId("toc-t1");
        earlier.setColumnId("column-a");
        earlier.setArticleTitle("第一篇");
        earlier.setSourceCreateTime("2025-01-01T08:00:00+0800");
        entityManager.persistAndFlush(earlier);

        ZsxqTopic hidden = new ZsxqTopic();
        hidden.setId("toc-hidden");
        hidden.setTopicId("toc-t3");
        hidden.setColumnId("column-a");
        hidden.setArticleTitle("已删除");
        hidden.setSourceCreateTime("2025-01-15T08:00:00+0800");
        hidden.setVisible(false);
        entityManager.persistAndFlush(hidden);

        ZsxqTopic otherColumn = new ZsxqTopic();
        otherColumn.setId("toc-other");
        otherColumn.setTopicId("toc-t4");
        otherColumn.setColumnId("column-b");
        otherColumn.setArticleTitle("其他专栏");
        otherColumn.setSourceCreateTime("2025-01-02T08:00:00+0800");
        entityManager.persistAndFlush(otherColumn);
        entityManager.clear();

        var toc = repository.findColumnToc("column-a");
        assertEquals(2, toc.size());
        assertEquals("toc-earlier", toc.get(0).id());
        assertEquals("第一篇", toc.get(0).title());
        assertEquals("2025-01-01T08:00:00+0800", toc.get(0).sourceCreateTime());
        assertEquals(Boolean.FALSE, toc.get(0).read());
        assertEquals("toc-later", toc.get(1).id());
        assertEquals(Boolean.TRUE, toc.get(1).read());
    }

    /** 软删除：visible=false 的话题不再出现在列表查询结果中。 */
    @Test
    void searchExcludesSoftDeletedTopics() {
        ZsxqTopic hidden = new ZsxqTopic();
        hidden.setId("topic-hidden");
        hidden.setTopicId("31");
        hidden.setGroupId("g1");
        hidden.setDigest("水贴内容");
        hidden.setVisible(false);
        entityManager.persistAndFlush(hidden);

        ZsxqTopic visible = new ZsxqTopic();
        visible.setId("topic-visible");
        visible.setTopicId("32");
        visible.setGroupId("g1");
        visible.setDigest("正常内容");
        entityManager.persistAndFlush(visible);
        entityManager.clear();

        Page<ZsxqTopic> result = repository.search(null, null, false, null, PageRequest.of(0, 10));
        assertEquals(1, result.getTotalElements());
        assertEquals("topic-visible", result.getContent().get(0).getId());
    }

    /** 精华标识：实体映射 round-trip；默认 false。 */
    @Test
    void digestedRoundTrip() {
        ZsxqTopic digested = new ZsxqTopic();
        digested.setId("digested-1");
        digested.setTopicId("d-t1");
        digested.setGroupId("g1");
        digested.setDigested(true);
        entityManager.persistAndFlush(digested);

        ZsxqTopic plain = new ZsxqTopic();
        plain.setId("digested-2");
        plain.setTopicId("d-t2");
        plain.setGroupId("g1");
        entityManager.persistAndFlush(plain);
        entityManager.clear();

        assertTrue(repository.findById("digested-1").orElseThrow().getDigested());
        assertEquals(Boolean.FALSE, repository.findById("digested-2").orElseThrow().getDigested());
    }

    /** 问答帖新增列：实体映射 round-trip。 */
    @Test
    void qaFieldsRoundTrip() {
        ZsxqTopic topic = new ZsxqTopic();
        topic.setId("qa-1");
        topic.setTopicId("qa-t1");
        topic.setGroupId("g1");
        topic.setType("q&a");
        topic.setAnswered(true);
        topic.setQuestionee("被提问人");
        topic.setQuestioneeId("9");
        topic.setQuestionText("提问内容");
        topic.setAnswerOwner("回答人");
        topic.setAnswerOwnerId("3");
        topic.setAnswerText("回答内容");
        entityManager.persistAndFlush(topic);
        entityManager.clear();

        ZsxqTopic loaded = repository.findById("qa-1").orElseThrow();
        assertEquals("q&a", loaded.getType());
        assertTrue(loaded.getAnswered());
        assertEquals("被提问人", loaded.getQuestionee());
        assertEquals("9", loaded.getQuestioneeId());
        assertEquals("提问内容", loaded.getQuestionText());
        assertEquals("回答人", loaded.getAnswerOwner());
        assertEquals("3", loaded.getAnswerOwnerId());
        assertEquals("回答内容", loaded.getAnswerText());
    }

    @Configuration(proxyBeanMethods = false)
    @EnableJpaRepositories(basePackageClasses = ZsxqTopicRepository.class)
    @EntityScan(basePackageClasses = ZsxqTopic.class)
    static class RepositoryTestConfig {
    }
}
