package com.jt.workbench.modules.job;

import io.github.jiangood.openadmin.modules.job.entity.SysJob;
import io.github.jiangood.openadmin.modules.job.repository.SysJobRepository;
import io.github.jiangood.openadmin.modules.job.service.SysJobService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.CommandLineRunner;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

import java.util.LinkedHashSet;
import java.util.Set;

/**
 * 知识星球历史回填任务已下线：删除 {@code sys_job} 中遗留的 {@code jt.zsxqBackfill} 记录。
 *
 * <p>框架启动自动注册只补建仍被扫描到的任务类；本类已移除，不会重新补建。
 * 旧记录的执行类已不存在，必须清理，否则 Quartz 会持续报错。删除同时清理执行记录与任务日志。
 * 手动同步（含手动触发历史回填）改由 {@code POST admin/zsxq/sync} 提供。</p>
 */
@Component
@Order(-1)
public class ZsxqBackfillJobCleanup implements CommandLineRunner {

    /** 历史回填任务的稳定 key。 */
    public static final String LEGACY_JOB_KEY = "jt.zsxqBackfill";
    /** 历史回填任务的执行类全限定名。 */
    public static final String LEGACY_JOB_CLASS = "com.jt.workbench.modules.job.ZsxqBackfillJob";

    private static final Logger log = LoggerFactory.getLogger(ZsxqBackfillJobCleanup.class);

    private final SysJobRepository jobRepository;
    private final SysJobService jobService;

    public ZsxqBackfillJobCleanup(SysJobRepository jobRepository, SysJobService jobService) {
        this.jobRepository = jobRepository;
        this.jobService = jobService;
    }

    @Override
    @Transactional
    public void run(String... args) {
        Set<SysJob> targets = new LinkedHashSet<>();
        SysJob byKey = jobRepository.findByJobKey(LEGACY_JOB_KEY);
        if (byKey != null) targets.add(byKey);
        targets.addAll(jobRepository.findByJobClass(LEGACY_JOB_CLASS));

        for (SysJob job : targets) {
            try {
                jobService.deleteJob(job.getId());
                log.info("知识星球历史回填任务已删除：{}（{}）", job.getName(), job.getId());
            } catch (Exception e) {
                log.warn("删除知识星球历史回填任务失败：{}（{}）error={}", job.getName(), job.getId(), e.getMessage());
            }
        }
    }
}
