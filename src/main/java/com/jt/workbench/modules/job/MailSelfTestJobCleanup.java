package com.jt.workbench.modules.job;

import io.github.jiangood.openadmin.modules.job.entity.SysJob;
import io.github.jiangood.openadmin.modules.job.repository.SysJobRepository;
import io.github.jiangood.openadmin.modules.job.service.SysJobService;
import jakarta.annotation.Resource;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.stereotype.Component;

/**
 * 一次性清理：删除已下线的「邮件通道自测」任务记录。
 *
 * <p>该任务类已移除；框架不会自动删除数据库中仍然存在的 sys_job 记录，
 * 这里在启动时按 jobKey 清理，同时移除 Quartz 触发器和历史执行日志。</p>
 */
@Slf4j
@Component
public class MailSelfTestJobCleanup implements ApplicationRunner {

    private static final String JOB_KEY = "jt.mailSelfTest";

    @Resource
    private SysJobRepository repository;

    @Resource
    private SysJobService jobService;

    @Override
    public void run(ApplicationArguments args) throws Exception {
        SysJob job = repository.findByJobKey(JOB_KEY);
        if (job == null) return;
        jobService.deleteJob(job.getId());
        log.info("已清理历史邮件自测任务 id={}", job.getId());
    }
}
