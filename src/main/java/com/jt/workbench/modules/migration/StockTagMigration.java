package com.jt.workbench.modules.migration;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.core.annotation.Order;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 鱼池分组字段迁移：旧 {@code group_name} 单分组 → 新 {@code tag} 多标签。
 *
 * <p>先把旧分组值复制到 tag，再删除旧列；一次性把历史上被单分组覆盖的双分组恢复。</p>
 */
@Slf4j
@Component
@Order(95)
@RequiredArgsConstructor
public class StockTagMigration implements ApplicationRunner {

    private final JdbcTemplate jdbc;

    @Override
    public void run(ApplicationArguments args) {
        if (!hasColumn("group_name")) {
            return;
        }
        try {
            int copied = jdbc.update(
                    "UPDATE stock_watch SET tag = group_name "
                            + "WHERE (tag IS NULL OR tag = '') AND group_name IS NOT NULL AND group_name <> ''");
            if (copied > 0) {
                log.info("鱼池分组已迁移到标签：{} 条", copied);
            }
            restoreDoubleTags();
            dropColumn("group_name");
        } catch (Exception e) {
            log.warn("鱼池分组迁移到 tag 失败：{}", e.getMessage());
        }
    }

    /**
     * 旧版单分组时，以下 6 只股票从“2年翻倍（26年3月）”被改到“挣钱辛苦（剔除）”；
     * 引入多标签后恢复为双标签，只在该组合原样存在时执行，避免覆盖用户后续手工修改。
     */
    private void restoreDoubleTags() {
        Map<String, String> codes = new LinkedHashMap<>();
        codes.put("sh600500", "中化国际");
        codes.put("sh601618", "中国中冶");
        codes.put("sh688707", "振华新材");
        codes.put("sz000928", "中钢国际");
        codes.put("sz002100", "天康生物");
        codes.put("sz300034", "钢研高纳");
        String unpleasant = "挣钱辛苦（剔除）";
        String doubleTag = "2年翻倍（26年3月）," + unpleasant;
        int restored = 0;
        for (Map.Entry<String, String> e : codes.entrySet()) {
            restored += jdbc.update(
                    "UPDATE stock_watch SET tag = ? WHERE code = ? AND tag = ?",
                    doubleTag, e.getKey(), unpleasant);
        }
        if (restored > 0) {
            log.info("已恢复 {} 只股票的双标签（2年翻倍 + 挣钱辛苦）", restored);
        }
    }

    private boolean hasColumn(String column) {
        try {
            jdbc.queryForList("SELECT " + column + " FROM stock_watch WHERE 1 = 0");
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** H2 支持 IF EXISTS；MySQL 不支持时退回普通 DROP COLUMN。 */
    private void dropColumn(String column) {
        String[] sqls = {
                "ALTER TABLE stock_watch DROP COLUMN IF EXISTS " + column,
                "ALTER TABLE stock_watch DROP COLUMN " + column
        };
        for (String sql : sqls) {
            try {
                jdbc.execute(sql);
                log.info("已删除鱼池旧分组列 group_name");
                return;
            } catch (Exception e) {
                log.debug("删除旧分组列失败：{}（{}）", sql, e.getMessage());
            }
        }
        log.warn("无法删除鱼池旧分组列 group_name");
    }
}
