package com.jt.workbench.modules.job.service;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

/** 话题插入 SQL 的列清单与 SELECT 值清单必须一一对应（曾因移除收藏字段多留一个占位符导致线上采集中断）。 */
class ZsxqSyncServiceTopicInsertSqlTest {

    @Test
    void topicInsertColumnsMatchSelectValues() {
        String sql = ZsxqSyncService.TOPIC_INSERT_SQL;
        String columns = sql.substring(sql.indexOf('(') + 1, sql.indexOf(')'));
        String select = sql.substring(sql.indexOf("SELECT") + "SELECT".length(), sql.indexOf("WHERE NOT EXISTS"));

        assertEquals(columns.split(",").length, select.split(",").length);
    }
}
