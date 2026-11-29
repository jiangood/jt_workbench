package com.jt.workbench.modules.job.service;

import com.jt.workbench.modules.zsxq.client.ZsxqModels.Topic;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;

/** 精华标识（digested）同步：显式 true/false 以星球为准；来源缺省不覆盖。 */
class ZsxqSyncServiceDigestedTest {

    private ZsxqSyncService service(JdbcTemplate jdbc) {
        return new ZsxqSyncService(null, null, null, null, null, jdbc);
    }

    @Test
    void syncDigestedWritesTrueWhenSourceMarksDigested() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        Topic topic = new Topic();
        topic.digested = true;

        service(jdbc).syncDigested("topic-1", topic);

        verify(jdbc).update(anyString(), eq(true), any(), eq("topic-1"));
    }

    @Test
    void syncDigestedWritesFalseWhenSourceClearsDigested() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        Topic topic = new Topic();
        topic.digested = false;

        service(jdbc).syncDigested("topic-1", topic);

        verify(jdbc).update(anyString(), eq(false), any(), eq("topic-1"));
    }

    @Test
    void syncDigestedSkipsWhenSourceOmitsField() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        Topic topic = new Topic();

        service(jdbc).syncDigested("topic-1", topic);

        verifyNoInteractions(jdbc);
    }

    @Test
    void syncDigestedSkipsNullTopicOrBlankId() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        Topic topic = new Topic();
        topic.digested = true;

        service(jdbc).syncDigested("topic-1", null);
        service(jdbc).syncDigested("", topic);
        service(jdbc).syncDigested(null, topic);

        verifyNoInteractions(jdbc);
    }
}
