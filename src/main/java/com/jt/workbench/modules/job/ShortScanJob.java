package com.jt.workbench.modules.job;

import com.jt.workbench.modules.shortterm.service.ShortScanService;
import io.github.jiangood.openadmin.modules.job.BaseJob;
import io.github.jiangood.openadmin.modules.job.JobDescription;
import io.github.jiangood.openadmin.modules.job.JobResult;
import jakarta.annotation.Resource;
import org.quartz.JobDataMap;
import org.slf4j.Logger;
import org.springframework.stereotype.Component;

/**
 * 短线形态收盘扫描（工作日 15:40，兜底）。
 *
 * <p>主入口是短线页面加载时的自动执行；本任务只在前端当天没有跑过时兜底补齐。
 * 按「长期盘整 + 首根放量涨停突破」筛选全市场，结果直接写入观察池；
 * 非交易日（日 K 最新日期不是当天）自动跳过。</p>
 */
@Component
@JobDescription(
        key = "jt.shortScan",
        label = "短线形态扫描（兜底）",
        defaultCron = "0 40 15 ? * MON-FRI",
        defaultEnabled = true
)
public class ShortScanJob extends BaseJob {

    @Resource
    private ShortScanService scanService;

    @Override
    public JobResult execute(JobDataMap data, Logger logger) {
        ShortScanService.ScanState state = scanService.runNow();
        if (state.running()) return JobResult.skip("扫描已在进行中，跳过本轮");
        String message = state.message();
        if (message != null && message.startsWith("扫描失败")) {
            logger.warn(message);
            return JobResult.fail(message);
        }
        logger.info(message);
        return JobResult.ok(message);
    }
}
