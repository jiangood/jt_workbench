package com.jt.workbench.modules.job;

import io.github.jiangood.openadmin.modules.job.entity.SysJob;
import io.github.jiangood.openadmin.modules.job.repository.SysJobRepository;
import io.github.jiangood.openadmin.modules.job.service.SysJobService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.CommandLineRunner;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

/**
 * 短线扫描任务已改为兜底：把仍在使用旧默认时间（15:10）的记录迁移到 15:40。
 *
 * <p>框架启动只补建缺失任务、不覆盖已有配置，因此需要在代码里迁移一次；
 * 手工改过 cron 的记录保持不动。</p>
 */
@Component
@Order(0)
public class ShortScanJobCronMigration implements CommandLineRunner {

    private static final Logger log = LoggerFactory.getLogger(ShortScanJobCronMigration.class);

    private static final String JOB_KEY = "jt.shortScan";
    private static final String OLD_CRON = "0 10 15 ? * MON-FRI";
    private static final String NEW_CRON = "0 40 15 ? * MON-FRI";

    private final SysJobRepository jobRepository;
    private final SysJobService jobService;

    public ShortScanJobCronMigration(SysJobRepository jobRepository, SysJobService jobService) {
        this.jobRepository = jobRepository;
        this.jobService = jobService;
    }

    @Override
    public void run(String... args) {
        SysJob job = jobRepository.findByJobKey(JOB_KEY);
        if (job == null || !OLD_CRON.equals(job.getCron())) return;
        try {
            job.setName("短线形态扫描（兜底）");
            job.setCron(NEW_CRON);
            jobService.save(job, java.util.List.of("name", "cron"));
            log.info("短线扫描任务已改为兜底时间：{} → {}", OLD_CRON, NEW_CRON);
        } catch (Exception e) {
            log.warn("迁移短线扫描任务时间失败：{}", e.getMessage());
        }
    }
}
