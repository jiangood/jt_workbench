package com.jt.workbench.modules.job.service;

import com.jt.workbench.modules.zsxq.client.ZsxqModels.Topic;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.PropertyNamingStrategies;
import tools.jackson.databind.json.JsonMapper;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** 问答帖（type=q&a）同步映射：摘要、作者、类型。 */
class ZsxqSyncServiceQaTest {

    private final ObjectMapper mapper = JsonMapper.builder()
            .propertyNamingStrategy(PropertyNamingStrategies.SNAKE_CASE)
            .build();

    private Topic parse(String json) {
        return mapper.treeToValue(mapper.readTree(json), Topic.class);
    }

    @Test
    void qaTopicDigestFallsBackToQuestionAndAnswer() {
        Topic topic = parse("""
                {"topic_id":1,"type":"q&a","answered":true,
                 "question":{"owner":{"user_id":2,"name":"提问人"},"text":"如何配置调度？"},
                 "answer":{"owner":{"user_id":3,"name":"星主"},"text":"在系统管理里配置。"}}
                """);

        String digest = ZsxqSyncService.topicDigest(topic);
        assertTrue(digest.contains("如何配置调度？"), digest);
        assertTrue(digest.contains("在系统管理里配置。"), digest);
    }

    @Test
    void qaTopicDigestWithoutAnswerUsesQuestionOnly() {
        Topic topic = parse("""
                {"topic_id":1,"type":"q&a","answered":false,
                 "question":{"owner":{"user_id":2,"name":"提问人"},"text":"等待回答的问题"}}
                """);

        assertEquals("等待回答的问题", ZsxqSyncService.topicDigest(topic));
    }

    @Test
    void qaTopicAuthorIsQuestionOwner() {
        Topic topic = parse("""
                {"topic_id":1,"type":"q&a",
                 "owner":{"user_id":99,"name":"话题层owner"},
                 "question":{"owner":{"user_id":2,"name":"提问人A"},"text":"q"},
                 "answer":{"owner":{"user_id":3,"name":"回答人B"},"text":"a"}}
                """);

        assertEquals("提问人A", ZsxqSyncService.topicAuthor(topic));
        assertEquals("2", ZsxqSyncService.topicAuthorId(topic));
    }

    @Test
    void qaTopicAuthorFallsBackWhenQuestionOwnerMissing() {
        Topic topic = parse("""
                {"topic_id":1,"type":"q&a",
                 "owner":{"user_id":99,"name":"话题层owner"},
                 "question":{"text":"匿名提问"}}
                """);

        assertEquals("话题层owner", ZsxqSyncService.topicAuthor(topic));
        assertEquals("99", ZsxqSyncService.topicAuthorId(topic));
    }

    @Test
    void talkTopicBehaviorUnchanged() {
        Topic topic = parse("""
                {"topic_id":1,"type":"talk","talk":{"owner":{"user_id":7,"name":"作者"},"text":"普通帖"}}
                """);

        assertFalse(ZsxqSyncService.isQa(topic));
        assertEquals("作者", ZsxqSyncService.topicAuthor(topic));
        assertEquals("普通帖", ZsxqSyncService.topicDigest(topic));
    }

    @Test
    void isQaMatchesTypeIgnoringCase() {
        assertTrue(ZsxqSyncService.isQa(parse("{\"topic_id\":1,\"type\":\"q&a\"}")));
        assertTrue(ZsxqSyncService.isQa(parse("{\"topic_id\":1,\"type\":\"Q&A\"}")));
        assertFalse(ZsxqSyncService.isQa(parse("{\"topic_id\":1,\"type\":\"talk\"}")));
        assertFalse(ZsxqSyncService.isQa(parse("{\"topic_id\":1}")));
    }
}
