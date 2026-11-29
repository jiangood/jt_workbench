package com.jt.workbench.modules.job;

import io.github.jiangood.openadmin.modules.job.entity.SysJob;
import io.github.jiangood.openadmin.modules.job.repository.SysJobRepository;
import io.github.jiangood.openadmin.modules.job.service.SysJobService;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** 历史回填定时任务已下线：删除遗留 sys_job 记录，不影响其他任务。 */
class ZsxqBackfillJobCleanupTest {

    private final SysJobRepository repository = mock(SysJobRepository.class);
    private final SysJobService jobService = mock(SysJobService.class);
    private final ZsxqBackfillJobCleanup cleanup = new ZsxqBackfillJobCleanup(repository, jobService);

    @Test
    void deletesLegacyBackfillJobByKey() throws Exception {
        SysJob job = job("backfill", ZsxqBackfillJobCleanup.LEGACY_JOB_KEY, ZsxqBackfillJobCleanup.LEGACY_JOB_CLASS);
        when(repository.findByJobKey(ZsxqBackfillJobCleanup.LEGACY_JOB_KEY)).thenReturn(job);

        cleanup.run();

        verify(jobService).deleteJob("backfill");
    }

    @Test
    void deletesLegacyBackfillJobByClassWhenKeyMissing() throws Exception {
        SysJob job = job("legacy", null, ZsxqBackfillJobCleanup.LEGACY_JOB_CLASS);
        when(repository.findByJobClass(ZsxqBackfillJobCleanup.LEGACY_JOB_CLASS)).thenReturn(List.of(job));

        cleanup.run();

        verify(jobService).deleteJob("legacy");
    }

    @Test
    void deletesOnlyOnceWhenKeyAndClassBothMatch() throws Exception {
        SysJob job = job("backfill", ZsxqBackfillJobCleanup.LEGACY_JOB_KEY, ZsxqBackfillJobCleanup.LEGACY_JOB_CLASS);
        when(repository.findByJobKey(ZsxqBackfillJobCleanup.LEGACY_JOB_KEY)).thenReturn(job);
        when(repository.findByJobClass(ZsxqBackfillJobCleanup.LEGACY_JOB_CLASS)).thenReturn(List.of(job));

        cleanup.run();

        verify(jobService).deleteJob("backfill");
    }

    @Test
    void keepsUnrelatedJobs() throws Exception {
        when(repository.findByJobKey(ZsxqBackfillJobCleanup.LEGACY_JOB_KEY)).thenReturn(null);
        when(repository.findByJobClass(ZsxqBackfillJobCleanup.LEGACY_JOB_CLASS)).thenReturn(List.of());

        cleanup.run();

        verify(jobService, never()).deleteJob(org.mockito.ArgumentMatchers.anyString());
    }

    private static SysJob job(String id, String key, String jobClass) {
        SysJob job = new SysJob();
        job.setId(id);
        job.setName("知识星球历史回填");
        job.setJobKey(key);
        job.setJobClass(jobClass);
        return job;
    }
}
