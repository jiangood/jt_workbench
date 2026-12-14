package com.jt.workbench.modules.zsxq;

import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.List;

/**
 * 启动时将已存在的 zsxq 表列按实体声明的长度对齐。
 *
 * <p>{@code ddl-auto: update} 只新增缺失表/列，不会改动已存在列；实体上声明的
 * {@code length} 对老库（表已建好、列长仍为默认 255）不生效，这里补齐。
 * H2 / MySQL 两套语法逐个尝试，失败只记录不中断启动。</p>
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class ZsxqColumnLengthMigration implements ApplicationRunner {

    private final JdbcTemplate jdbc;

    @Override
    public void run(ApplicationArguments args) {
        try {
            ensureLength("zsxq_topic", "digest", ZsxqTopic.DIGEST_MAX_LENGTH);
            ensureLength("zsxq_topic", "cover", 2048);
            ensureLength("zsxq_topic", "attach", 4096);
            ensureLength("zsxq_group", "name", 1024);
            ensureLength("zsxq_group", "introduction", 2048);
            ensureLength("zsxq_group", "logo", 1024);
            ensureLength("zsxq_column", "name", 512);
            ensureLength("zsxq_column", "description", 2048);
            ensureLength("zsxq_column", "cover_url", 2048);
            ensureCommentColumns();
            backfillHasOwnerComment();
            resetQaImageBackfillOnce();
            log.info("zsxq 表字段长度对齐完成");
        } catch (Exception e) {
            log.warn("zsxq 表字段长度对齐跳过：{}", e.getMessage());
        }
    }

    /**
     * 评论表新增列：楼中楼父评论、被回复人、评论图片。
     * 评论表由 {@code ZsxqSyncService#ensureTables} 以原生命令建表，已存在的库不会自动补列，这里补齐。
     */
    private void ensureCommentColumns() {
        ensureColumn("zsxq_comment", "parent_comment_id", "VARCHAR(64)");
        ensureColumn("zsxq_comment", "reply_to", "VARCHAR(200)");
        ensureColumn("zsxq_comment", "images", "CLOB", "MEDIUMTEXT");
    }

    /** 补列：H2 用 IF NOT EXISTS，MySQL 不支持时直接尝试 ADD COLUMN；已存在则忽略。 */
    private void ensureColumn(String table, String column, String h2Type) {
        ensureColumn(table, column, h2Type, h2Type);
    }

    private void ensureColumn(String table, String column, String h2Type, String mysqlType) {
        List<String> sqls = List.of(
                "ALTER TABLE " + table + " ADD COLUMN IF NOT EXISTS " + column + " " + h2Type,
                "ALTER TABLE " + table + " ADD COLUMN " + column + " " + mysqlType);
        for (String sql : sqls) {
            try {
                jdbc.execute(sql);
                return;
            } catch (Exception e) {
                log.debug("跳过失败补列语句 {}（err={}）", sql, e.getMessage());
            }
        }
        // 已存在（两条语句都会失败）属于正常情况，不打断启动
    }

    /**
     * 回填话题「评论区是否含星主发言」。只处理尚未计算（列值为 null）的存量数据；
     * 之后由同步在评论抓取成功后维护。评论表不存在（尚未同步过）时跳过，下次启动重试。
     */
    private void backfillHasOwnerComment() {
        try {
            jdbc.update("UPDATE zsxq_topic t SET t.has_owner_comment = CASE WHEN EXISTS ("
                    + "SELECT 1 FROM zsxq_comment c JOIN zsxq_group g ON g.id = c.group_id "
                    + "WHERE c.topic_id = t.topic_id AND g.owner IS NOT NULL AND g.owner <> '' AND c.author = g.owner"
                    + ") THEN TRUE ELSE FALSE END WHERE t.has_owner_comment IS NULL");
        } catch (Exception e) {
            log.warn("话题评论星主标记回填跳过：{}", e.getMessage());
        }
    }

    /**
     * 问答帖（type=q&a）旧版本未采集提问/回答图片。升级后对已入库帖子重置一次图片回填标记，
     * 让图片回填任务重新收集问答图片；历史图片对象按 key 幂等复用，不会重复下载/存储。
     * 用 {@code zsxq_job_state} 记标志位，只执行一次；任何失败只记录不中断启动。
     */
    private void resetQaImageBackfillOnce() {
        String flagKey = "qa_image_backfill_reset";
        try {
            List<Long> done = jdbc.query(
                    "SELECT long_value FROM zsxq_job_state WHERE state_key = ?",
                    (rs, rowNum) -> rs.getLong(1), flagKey);
            if (!done.isEmpty()) return;
            jdbc.update("UPDATE zsxq_topic SET image_synced_at = NULL, image_fail_count = 0 WHERE image_synced_at IS NOT NULL");
            jdbc.update("MERGE INTO zsxq_job_state (state_key, long_value) KEY(state_key) VALUES (?, 1)", flagKey);
            log.info("已重置图片回填标记，问答帖提问/回答图片将重新回填");
        } catch (Exception e) {
            log.warn("问答帖图片回填重置跳过：{}", e.getMessage());
        }
    }

    /** H2 语法 → MySQL 语法，逐个尝试。 */
    private void ensureLength(String table, String column, int length) {
        List<String> sqls = List.of(
                "ALTER TABLE " + table + " ALTER COLUMN " + column + " SET DATA TYPE VARCHAR(" + length + ")",
                "ALTER TABLE " + table + " MODIFY COLUMN " + column + " VARCHAR(" + length + ")");
        for (String sql : sqls) {
            try {
                jdbc.execute(sql);
                return;
            } catch (Exception e) {
                log.debug("跳过失败语句 {}（err={}）", sql, e.getMessage());
            }
        }
        log.warn("无法对齐 {}.{} 到长度 {}", table, column, length);
    }
}
