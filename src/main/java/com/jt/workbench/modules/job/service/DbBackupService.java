package com.jt.workbench.modules.job.service;

import io.github.jiangood.openadmin.framework.config.SystemProperties;
import io.github.jiangood.openadmin.framework.config.SystemProperties.FileStorage;
import io.github.jiangood.openadmin.framework.config.SystemProperties.FileStorage.StoreType;
import io.github.jiangood.openadmin.framework.spi.FileOperator;
import io.github.jiangood.openadmin.modules.config.service.SysConfigService;
import io.github.jiangood.openadmin.modules.job.JobResult;
import lombok.RequiredArgsConstructor;
import org.slf4j.Logger;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.ListObjectsV2Request;
import software.amazon.awssdk.services.s3.model.S3Object;

import javax.sql.DataSource;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * 数据库备份：将数据库导出为文件并保存到对象存储（FileOperator / SysFile 存储后端，如 S3）。
 *
 * <p>当前支持 H2 文件库：通过 {@code BACKUP TO} 生成一致性备份 zip 后上传。
 * 非 H2 数据源暂不支持自动备份。</p>
 *
 * <p>每次备份成功后按系统参数 {@code backup.keep-count} 保留最近若干份，其余自动删除
 * （≤0 表示不清理）。本地存储与 S3 均支持；清理失败只记录日志，不影响本次备份结果。</p>
 */
@Service
@RequiredArgsConstructor
public class DbBackupService {

    private static final DateTimeFormatter TS = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss");
    private static final String BACKUP_DIR = "private/db-backup";
    private static final String BACKUP_PREFIX = BACKUP_DIR + "/";
    private static final Pattern BACKUP_FILE = Pattern.compile("^jt-workbench-\\d{8}-\\d{6}\\.zip$");
    private static final String KEEP_COUNT_KEY = "backup.keep-count";

    private final JdbcTemplate jdbc;
    private final FileOperator fileOperator;
    private final SystemProperties systemProperties;
    private final SysConfigService configService;

    public JobResult backup(Logger logger, Consumer<String> progress) {
        progress.accept("检查数据源");
        String url = jdbcUrl();
        if (url == null || !url.startsWith("jdbc:h2:")) {
            String msg = "当前数据源不是 H2（" + (url == null ? "unknown" : url) + "），暂不支持自动备份";
            logger.warn(msg);
            return JobResult.skip(msg);
        }

        String ts = LocalDateTime.now().format(TS);
        String key = BACKUP_PREFIX + "jt-workbench-" + ts + ".zip";
        Path temp = null;
        try {
            progress.accept("创建临时文件");
            temp = Files.createTempFile("jt-db-backup-", ".zip");
            Files.deleteIfExists(temp); // H2 BACKUP TO 要求目标文件不存在

            progress.accept("导出数据库");
            String escaped = temp.toAbsolutePath().toString().replace("'", "''");
            jdbc.execute("BACKUP TO '" + escaped + "'");

            long size = Files.size(temp);
            progress.accept("上传备份文件");
            try (InputStream in = Files.newInputStream(temp)) {
                fileOperator.save(key, in);
            }

            int removed = cleanupExpired(logger);

            String sizeText = formatSize(size);
            logger.info("数据库备份完成：{} ({})，清理旧备份 {} 份", key, sizeText, removed);
            String message = "备份完成：" + key + "（" + sizeText + "）";
            if (removed > 0) {
                message += "，已清理 " + removed + " 份旧备份";
            }
            return JobResult.ok(message);
        } catch (Exception e) {
            logger.error("数据库备份失败", e);
            throw new RuntimeException("数据库备份失败：" + e.getMessage(), e);
        } finally {
            if (temp != null) {
                try {
                    Files.deleteIfExists(temp);
                } catch (Exception ignored) {
                    // 临时文件清理失败不影响备份结果
                }
            }
        }
    }

    /** 删除超出保留份数的旧备份，返回实际删除数量。失败只告警，不抛出。 */
    int cleanupExpired(Logger logger) {
        int keepCount = keepCount();
        if (keepCount <= 0) {
            return 0;
        }
        try {
            List<String> keys = listBackupKeys();
            if (keys.size() <= keepCount) {
                return 0;
            }

            // 文件名固定长度、零填充，字典序即时间序
            keys.sort(Comparator.reverseOrder());
            int removed = 0;
            for (String oldKey : keys.subList(keepCount, keys.size())) {
                try {
                    fileOperator.delete(oldKey);
                    removed++;
                    logger.info("已清理旧备份：{}", oldKey);
                } catch (Exception e) {
                    logger.warn("清理旧备份失败：{} - {}", oldKey, e.getMessage());
                }
            }
            return removed;
        } catch (Exception e) {
            logger.warn("列出旧备份失败，本轮跳过清理：{}", e.getMessage());
            return 0;
        }
    }

    private int keepCount() {
        int value = configService.getInt(KEEP_COUNT_KEY);
        return Math.max(value, 0);
    }

    private List<String> listBackupKeys() throws Exception {
        FileStorage storage = systemProperties.getFile();
        if (storage != null && storage.getStoreType() == StoreType.S3) {
            return listS3Keys(storage);
        }
        return listLocalKeys(storage);
    }

    private List<String> listLocalKeys(FileStorage storage) throws Exception {
        List<String> keys = new ArrayList<>();
        String uploadPath = storage == null ? null : storage.getUploadPath();
        if (uploadPath == null || uploadPath.isBlank()) {
            return keys;
        }
        Path dir = Path.of(uploadPath).resolve("private").resolve("db-backup");
        if (!Files.isDirectory(dir)) {
            return keys;
        }
        try (Stream<Path> files = Files.list(dir)) {
            files.filter(Files::isRegularFile)
                    .map(path -> path.getFileName().toString())
                    .filter(name -> BACKUP_FILE.matcher(name).matches())
                    .forEach(name -> keys.add(BACKUP_PREFIX + name));
        }
        return keys;
    }

    private List<String> listS3Keys(FileStorage storage) {
        List<String> keys = new ArrayList<>();
        if (!(fileOperator.getClient() instanceof S3Client s3)) {
            return keys;
        }
        String bucket = storage.getS3() == null ? null : storage.getS3().getBucketName();
        if (bucket == null || bucket.isBlank()) {
            return keys;
        }
        ListObjectsV2Request request = ListObjectsV2Request.builder()
                .bucket(bucket)
                .prefix(BACKUP_PREFIX)
                .build();
        for (S3Object object : s3.listObjectsV2Paginator(request).contents()) {
            String name = object.key().substring(BACKUP_PREFIX.length());
            if (BACKUP_FILE.matcher(name).matches()) {
                keys.add(object.key());
            }
        }
        return keys;
    }

    private String jdbcUrl() {
        try {
            DataSource ds = jdbc.getDataSource();
            if (ds == null) return null;
            try (Connection c = ds.getConnection()) {
                return c.getMetaData().getURL();
            }
        } catch (Exception e) {
            return null;
        }
    }

    private static String formatSize(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return String.format("%.1f KB", bytes / 1024.0);
        return String.format("%.1f MB", bytes / (1024.0 * 1024.0));
    }
}
