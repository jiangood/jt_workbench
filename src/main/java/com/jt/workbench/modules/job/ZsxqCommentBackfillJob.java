package com.jt.workbench.modules.job;

import com.jt.workbench.modules.job.service.ZsxqSyncService;
import io.github.jiangood.openadmin.modules.job.BaseJob;
import io.github.jiangood.openadmin.modules.job.JobDescription;
import io.github.jiangood.openadmin.modules.job.JobResult;
import jakarta.annotation.Resource;
import org.quartz.DisallowConcurrentExecution;
import org.quartz.JobDataMap;
import org.slf4j.Logger;
import org.springframework.stereotype.Component;

/**
 * 知识星球历史评论回填（独立任务，非增量同步的一部分）。
 *
 * <p>升级前入库的帖子只保存了顶层评论；本任务按发帖时间从新到旧，每轮为若干历史帖子
 * 补抓楼中楼回复与评论图片（条数由 {@code zsxq.comment-backfill-batch} 控制）。
 * 与增量同步、手动同步共享进程内锁与风控冷却，抢不到锁时本轮跳过，不会并发抓取。</p>
 */
@Component
@DisallowConcurrentExecution
@JobDescription(
        key = "jt.zsxqCommentBackfill",
        label = "知识星球评论回填",
        defaultCron = "0 10,40 * * * ?",
        defaultEnabled = true
)
public class ZsxqCommentBackfillJob extends BaseJob {

    @Resource
    private ZsxqSyncService service;

    @Override
    public JobResult execute(JobDataMap data, Logger logger) {
        return service.backfillComments(logger, this::progress);
    }

    /** 兼容当前框架版本缺失 BaseJob#progress(String) 的情况。 */
    protected void progress(String msg) {
        // no-op
    }
}
