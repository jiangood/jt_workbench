package com.jt.workbench.modules.job;

import com.jt.workbench.modules.job.service.ZsxqSyncService;
import com.jt.workbench.modules.zsxq.service.ZsxqTopicHtmlService;
import com.jt.workbench.modules.zsxq.service.ZsxqVirtualBookService;
import io.github.jiangood.openadmin.modules.job.BaseJob;
import io.github.jiangood.openadmin.modules.job.JobDescription;
import io.github.jiangood.openadmin.modules.job.JobResult;
import jakarta.annotation.Resource;
import org.quartz.DisallowConcurrentExecution;
import org.quartz.JobDataMap;
import org.springframework.stereotype.Component;
import org.slf4j.Logger;

/**
 * 知识星球增量同步（每 30 分钟）。
 *
 * <p>只同步最新话题与到期专栏的增量。每次执行前先校验 Cookie，失效时本轮直接跳过。
 * 历史回填定时任务已移除；需要手动触发时（增量或历史回填）走 {@code POST admin/zsxq/sync}，
 * 与本任务共享进程内锁互斥。</p>
 */
@Component
@DisallowConcurrentExecution
@JobDescription(
        key = "jt.zsxqSync",
        label = "知识星球同步",
        defaultCron = "0 0/30 * * * ?",
        defaultEnabled = true
)
public class ZsxqSyncJob extends BaseJob {

    @Resource
    private ZsxqSyncService service;

    @Resource
    private ZsxqVirtualBookService virtualBookService;

    @Resource
    private ZsxqTopicHtmlService topicHtmlService;

    @Override
    public JobResult execute(JobDataMap data, Logger logger) {
        try {
            return service.syncAll(logger, this::progress);
        } finally {
            // 新增/隐藏的专栏与星球同步到书架；顺带归一化一批历史正文，失败不影响同步结果
            try {
                virtualBookService.reconcile();
            } catch (Exception e) {
                logger.warn("知识星球虚拟书籍同步失败：{}", e.getMessage());
            }
            try {
                topicHtmlService.backfill(200);
            } catch (Exception e) {
                logger.warn("知识星球正文归一化回填失败：{}", e.getMessage());
            }
        }
    }
    /** 兼容当前框架版本缺失 BaseJob#progress(String) 的情况。 */
    protected void progress(String msg) {
        // no-op
    }
}
