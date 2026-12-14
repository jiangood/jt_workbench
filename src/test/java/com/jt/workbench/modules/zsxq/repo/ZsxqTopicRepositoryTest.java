package com.jt.workbench.modules.zsxq.repo;

import com.jt.workbench.modules.zsxq.dto.ZsxqLatestTopic;
import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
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

import java.util.List;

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
                "clob search", null, false, PageRequest.of(0, 10));

        assertEquals(1, result.getTotalElements());
        assertTrue(result.getContent().stream().anyMatch(item -> "topic-1".equals(item.getId())));
    }

    @Test
    void searchCountsWithKeyword() {
        ZsxqTopic first = new ZsxqTopic();
        first.setId("topic-count-first");
        first.setTopicId("11");
        first.setGroupId("g1");
        first.setDigest("筛选统计 第一条");
        entityManager.persistAndFlush(first);

        ZsxqTopic second = new ZsxqTopic();
        second.setId("topic-count-second");
        second.setTopicId("12");
        second.setGroupId("g1");
        second.setDigest("筛选统计 第二条");
        entityManager.persistAndFlush(second);

        ZsxqTopic other = new ZsxqTopic();
        other.setId("topic-count-other");
        other.setTopicId("13");
        other.setGroupId("g1");
        other.setDigest("其他内容");
        entityManager.persistAndFlush(other);
        entityManager.clear();

        PageRequest single = PageRequest.of(0, 1);
        assertEquals(2, repository.search("筛选统计", null, false, single).getTotalElements());
        assertEquals(1, repository.search("第一条", null, false, single).getTotalElements());
        assertEquals(0, repository.search("不存在", null, false, single).getTotalElements());
    }

    /** 专栏目录：只返回当前专栏、未软删除的文章，按发布时间正序且带标题。 */
    @Test
    void columnTocReturnsVisibleArticlesInSourceOrder() {
        ZsxqTopic later = new ZsxqTopic();
        later.setId("toc-later");
        later.setTopicId("toc-t2");
        later.setColumnId("column-a");
        later.setArticleTitle("第二篇");
        later.setSourceCreateTime("2025-02-01T08:00:00+0800");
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
        assertEquals("toc-later", toc.get(1).id());
        assertEquals("第二篇", toc.get(1).title());
        assertEquals("2025-02-01T08:00:00+0800", toc.get(1).sourceCreateTime());
    }

    /** 首页轻量投影：跳过专栏文章与软删除，按评论时间 / 发布时间倒序取前 N 条。 */
    @Test
    void findLatestMainTopicsFiltersAndOrdersLightProjection() {
        ZsxqTopic older = new ZsxqTopic();
        older.setId("home-older");
        older.setTopicId("home-t1");
        older.setGroupId("g1");
        older.setDigest("较早的话题");
        older.setLastCommentTime("2026-01-01T08:00:00+0800");
        older.setSourceCreateTime("2025-12-01T08:00:00+0800");
        entityManager.persistAndFlush(older);

        ZsxqTopic newer = new ZsxqTopic();
        newer.setId("home-newer");
        newer.setTopicId("home-t2");
        newer.setGroupId("g1");
        newer.setDigest("较新的话题");
        newer.setArticleContent("<p>" + "x".repeat(20_000) + "</p>");
        newer.setLastCommentTime("2026-02-01T08:00:00+0800");
        newer.setSourceCreateTime("2025-12-02T08:00:00+0800");
        entityManager.persistAndFlush(newer);

        ZsxqTopic column = new ZsxqTopic();
        column.setId("home-column");
        column.setTopicId("home-t3");
        column.setGroupId("g1");
        column.setColumnId("column-a");
        column.setDigest("专栏文章");
        column.setLastCommentTime("2026-03-01T08:00:00+0800");
        entityManager.persistAndFlush(column);

        ZsxqTopic hidden = new ZsxqTopic();
        hidden.setId("home-hidden");
        hidden.setTopicId("home-t4");
        hidden.setGroupId("g1");
        hidden.setDigest("已删除");
        hidden.setVisible(false);
        hidden.setLastCommentTime("2026-04-01T08:00:00+0800");
        entityManager.persistAndFlush(hidden);
        entityManager.clear();

        List<ZsxqLatestTopic> latest = repository.findLatestMainTopics(PageRequest.of(0, 3));

        assertEquals(2, latest.size());
        assertEquals("home-newer", latest.get(0).id());
        assertEquals("较新的话题", latest.get(0).digest());
        assertEquals("2026-02-01T08:00:00+0800", latest.get(0).lastCommentTime());
        assertEquals("home-older", latest.get(1).id());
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

        Page<ZsxqTopic> result = repository.search(null, null, false, PageRequest.of(0, 10));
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

    /** 只看星主：星主发帖或评论区含星主发言（hasOwnerComment）的话题都命中。 */
    @Test
    void searchOwnerOnlyIncludesOwnerTopicsAndTopicsWithOwnerComments() {
        ZsxqGroup group = new ZsxqGroup();
        group.setId("g-owner");
        group.setOwnerId("owner-id");
        group.setOwner("星主");
        entityManager.persistAndFlush(group);

        ZsxqTopic ownerTopic = new ZsxqTopic();
        ownerTopic.setId("owner-post");
        ownerTopic.setTopicId("t-owner");
        ownerTopic.setGroupId("g-owner");
        ownerTopic.setAuthor("星主");
        ownerTopic.setAuthorId("owner-id");
        ownerTopic.setHasOwnerComment(false);
        entityManager.persistAndFlush(ownerTopic);

        ZsxqTopic ownerCommentTopic = new ZsxqTopic();
        ownerCommentTopic.setId("owner-comment");
        ownerCommentTopic.setTopicId("t-comment");
        ownerCommentTopic.setGroupId("g-owner");
        ownerCommentTopic.setAuthor("成员");
        ownerCommentTopic.setHasOwnerComment(true);
        entityManager.persistAndFlush(ownerCommentTopic);

        ZsxqTopic plain = new ZsxqTopic();
        plain.setId("plain");
        plain.setTopicId("t-plain");
        plain.setGroupId("g-owner");
        plain.setAuthor("成员");
        entityManager.persistAndFlush(plain);
        entityManager.clear();

        Page<ZsxqTopic> result = repository.search(null, null, true, PageRequest.of(0, 10));

        assertEquals(2, result.getTotalElements());
        assertEquals(java.util.Set.of("owner-post", "owner-comment"),
                java.util.Set.copyOf(result.getContent().stream().map(ZsxqTopic::getId).toList()));
    }

    /** 问答帖新增列：实体映射 round-trip。 */    @Test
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
