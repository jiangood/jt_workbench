package com.jt.workbench.modules.job.service;

import io.github.jiangood.openadmin.framework.config.SystemProperties;
import io.github.jiangood.openadmin.framework.spi.FileOperator;
import io.github.jiangood.openadmin.modules.config.service.SysConfigService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.Logger;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** 数据库备份保留策略：只保留最近 N 份，且忽略非备份文件。 */
class DbBackupServiceRetentionTest {

    private final JdbcTemplate jdbc = mock(JdbcTemplate.class);
    private final FileOperator fileOperator = mock(FileOperator.class);
    private final SysConfigService configService = mock(SysConfigService.class);
    private final Logger logger = mock(Logger.class);
    private final SystemProperties systemProperties = new SystemProperties();

    @TempDir
    Path uploadPath;

    @Test
    void deletesOldestBackupsBeyondKeepCount() throws Exception {
        systemProperties.getFile().setUploadPath(uploadPath.toString());
        Path dir = Files.createDirectories(uploadPath.resolve("private/db-backup"));
        for (String name : new String[]{
                "jt-workbench-20260101-030000.zip",
                "jt-workbench-20260102-030000.zip",
                "jt-workbench-20260103-030000.zip",
                "jt-workbench-20260104-030000.zip",
                "jt-workbench-20260105-030000.zip"}) {
            Files.createFile(dir.resolve(name));
        }
        Files.createFile(dir.resolve("notes.txt"));
        Files.createFile(dir.resolve("jt-workbench-latest.zip"));
        Files.createFile(uploadPath.resolve("private/db-backup-other.zip"));
        when(configService.getInt("backup.keep-count")).thenReturn(3);

        int removed = service().cleanupExpired(logger);

        assertEquals(2, removed);
        verify(fileOperator).delete("private/db-backup/jt-workbench-20260101-030000.zip");
        verify(fileOperator).delete("private/db-backup/jt-workbench-20260102-030000.zip");
        verify(fileOperator, never()).delete("private/db-backup/jt-workbench-20260103-030000.zip");
    }

    @Test
    void keepsEverythingWhenKeepCountIsZero() throws Exception {
        systemProperties.getFile().setUploadPath(uploadPath.toString());
        Path dir = Files.createDirectories(uploadPath.resolve("private/db-backup"));
        Files.createFile(dir.resolve("jt-workbench-20260101-030000.zip"));
        Files.createFile(dir.resolve("jt-workbench-20260102-030000.zip"));
        when(configService.getInt("backup.keep-count")).thenReturn(0);

        assertEquals(0, service().cleanupExpired(logger));
        verify(fileOperator, never()).delete(anyString());
    }

    @Test
    void missingDirectoryIsNotAnError() throws Exception {
        systemProperties.getFile().setUploadPath(uploadPath.resolve("not-exists").toString());
        when(configService.getInt("backup.keep-count")).thenReturn(1);

        assertEquals(0, service().cleanupExpired(logger));
        verify(fileOperator, never()).delete(anyString());
    }

    @Test
    void keepsAllWhenNoMoreThanKeepCount() throws Exception {
        systemProperties.getFile().setUploadPath(uploadPath.toString());
        Path dir = Files.createDirectories(uploadPath.resolve("private/db-backup"));
        Files.createFile(dir.resolve("jt-workbench-20260101-030000.zip"));
        when(configService.getInt("backup.keep-count")).thenReturn(1);

        assertEquals(0, service().cleanupExpired(logger));
        verify(fileOperator, times(0)).delete(anyString());
    }

    private DbBackupService service() {
        return new DbBackupService(jdbc, fileOperator, systemProperties, configService);
    }
}
