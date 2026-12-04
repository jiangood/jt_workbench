package com.jt.workbench.modules.migration;

import io.github.jiangood.openadmin.framework.spi.FileOperator;
import io.github.jiangood.openadmin.modules.system.entity.SysFile;
import io.github.jiangood.openadmin.modules.system.repository.SysFileRepository;
import io.github.jiangood.openadmin.modules.system.service.SysFileService;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.core.annotation.Order;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * 音乐功能已下线（2.0.115）：启动时一次性清理遗留的 {@code music} 表与关联文件。
 *
 * <p>先删除 {@code sys_file} 中归属音乐业务记录的文件，再按 {@code music.file_path}
 * 兜底删除对象存储/本地存储中的音频；全部成功后 {@code DROP TABLE music}。
 * 任一文件删除失败则保留表，等下次启动重试，避免路径丢失后文件永远无法定位。</p>
 *
 * <p>表不存在时直接跳过，可安全重复执行。</p>
 */
@Slf4j
@Component
@Order(100)
@RequiredArgsConstructor
public class MusicDataCleanup implements ApplicationRunner {

    private final JdbcTemplate jdbc;
    private final FileOperator fileOperator;
    private final SysFileService sysFileService;
    private final SysFileRepository sysFileRepository;

    @Override
    public void run(ApplicationArguments args) {
        List<String> filePaths;
        try {
            filePaths = jdbc.queryForList("select file_path from music", String.class);
        } catch (Exception e) {
            log.debug("music 表已不存在，跳过清理");
            return;
        }

        Set<String> handled = new LinkedHashSet<>();
        int failed = 0;

        for (String sysFileId : musicSysFileIds()) {
            SysFile file = sysFileRepository.findById(sysFileId).orElse(null);
            if (file == null) continue;
            String objectName = file.getObjectName();
            if (deleteSysFile(file)) {
                if (objectName != null && !objectName.isBlank()) {
                    handled.add(objectName.trim());
                }
            } else {
                failed++;
            }
        }

        for (String rawPath : filePaths) {
            if (rawPath == null || rawPath.isBlank()) continue;
            String path = rawPath.trim();
            if (!handled.add(path)) continue;
            if (!deleteObject(path)) failed++;
        }

        if (failed > 0) {
            log.warn("音乐数据清理未完成：{} 个文件删除失败，music 表暂保留，下次启动重试", failed);
            return;
        }

        try {
            jdbc.execute("DROP TABLE IF EXISTS music");
            log.info("音乐数据清理完成：已移除 music 表及 {} 个关联文件", handled.size());
        } catch (Exception e) {
            log.warn("删除 music 表失败：{}", e.getMessage());
        }
    }

    /** 归属音乐业务记录的文件 id（sys_file.join_table 与实体 @Table(name) 一致）。 */
    private List<String> musicSysFileIds() {
        try {
            return jdbc.queryForList(
                    "select id from sys_file where join_table = ?", String.class, "music");
        } catch (Exception e) {
            log.debug("查询音乐关联文件失败，跳过：{}", e.getMessage());
            return List.of();
        }
    }

    private boolean deleteSysFile(SysFile file) {
        String objectName = file.getObjectName();
        try {
            if (objectName != null && !objectName.isBlank() && !fileOperator.exist(objectName)) {
                sysFileRepository.deleteById(file.getId());
                return true;
            }
            return sysFileService.deleteFileInternal(file);
        } catch (Exception e) {
            log.warn("删除音乐关联文件失败：{} error={}", objectName, e.getMessage());
            return false;
        }
    }

    private boolean deleteObject(String path) {
        try {
            if (!fileOperator.exist(path)) {
                log.debug("音乐文件已不存在，跳过：{}", path);
                return true;
            }
            fileOperator.delete(path);
            return true;
        } catch (Exception e) {
            log.warn("删除音乐文件失败：{} error={}", path, e.getMessage());
            return false;
        }
    }
}
