package com.jt.workbench.modules.migration;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.core.annotation.Order;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

/**
 * 虚拟书籍功能已下线（2.0.142）：启动时清理知识星球同步生成的书架条目。
 *
 * <p>这些书籍没有 EPUB 文件，只靠 {@code source_type/source_ref} 关联星球数据，
 * 删除后书架不再出现无法阅读的条目。列不存在（全新库）时直接跳过，可安全重复执行。</p>
 */
@Slf4j
@Component
@Order(90)
@RequiredArgsConstructor
public class VirtualBookCleanup implements ApplicationRunner {

    private final JdbcTemplate jdbc;

    @Override
    public void run(ApplicationArguments args) {
        try {
            int removed = jdbc.update("DELETE FROM book WHERE source_type IS NOT NULL AND source_type <> ''");
            if (removed > 0) {
                log.info("已清理 {} 条知识星球虚拟书籍", removed);
            }
        } catch (Exception e) {
            log.debug("book.source_type 不存在，跳过虚拟书籍清理");
        }
    }
}
