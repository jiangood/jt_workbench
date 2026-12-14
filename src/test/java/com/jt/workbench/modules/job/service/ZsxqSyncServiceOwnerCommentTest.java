package com.jt.workbench.modules.job.service;

import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;

import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/** 话题「评论区是否含星主发言」：评论抓取成功后按星主昵称匹配重算。 */
class ZsxqSyncServiceOwnerCommentTest {

    private ZsxqSyncService service(JdbcTemplate jdbc) {
        return new ZsxqSyncService(null, null, null, null, null, jdbc);
    }

    @Test
    void marksTopicWhenOwnerReplied() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        when(jdbc.queryForObject(anyString(), eq(Integer.class), eq("topic-1"))).thenReturn(2);

        service(jdbc).refreshHasOwnerComment("topic-1");

        verify(jdbc).update(anyString(), eq(true), eq("topic-1"));
    }

    @Test
    void clearsFlagWhenNoOwnerReply() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        when(jdbc.queryForObject(anyString(), eq(Integer.class), eq("topic-1"))).thenReturn(0);

        service(jdbc).refreshHasOwnerComment("topic-1");

        verify(jdbc).update(anyString(), eq(false), eq("topic-1"));
    }

    @Test
    void ignoresBlankTopicId() {
        JdbcTemplate jdbc = mock(JdbcTemplate.class);

        service(jdbc).refreshHasOwnerComment("");
        service(jdbc).refreshHasOwnerComment(null);

        verifyNoInteractions(jdbc);
    }
}
