package com.jt.workbench.modules.job;

import io.github.jiangood.openadmin.modules.config.service.SysConfigService;
import io.github.jiangood.openadmin.modules.job.BaseJob;
import io.github.jiangood.openadmin.modules.job.JobDescription;
import io.github.jiangood.openadmin.modules.job.JobResult;
import io.github.jiangood.openadmin.modules.mail.MailMessage;
import io.github.jiangood.openadmin.modules.mail.MailSendResult;
import io.github.jiangood.openadmin.modules.mail.service.MailService;
import jakarta.annotation.Resource;
import org.quartz.JobDataMap;
import org.slf4j.Logger;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 邮件通道自测：部署/重启后自动发送一封测试邮件。
 *
 * <p>每个进程只尝试一次，避免配置错误时每轮都去登录 SMTP、触发服务商的频率限制。
 * 任务日志会输出脱敏后的配置摘要（不含密码/授权码）以及失败分类与原始错误。</p>
 */
@Component
@JobDescription(
        key = "jt.mailSelfTest",
        label = "邮件通道自测",
        defaultCron = "0 0/10 * * * ?",
        defaultEnabled = true
)
public class MailSelfTestJob extends BaseJob {

    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    /** 本次启动是否已经尝试过；失败也不重试，避免被 SMTP 服务商限频。 */
    private final AtomicBoolean attempted = new AtomicBoolean(false);

    @Resource
    private MailService mailService;

    @Resource
    private SysConfigService configService;

    @Override
    public JobResult execute(JobDataMap data, Logger logger) {
        if (!attempted.compareAndSet(false, true)) {
            return JobResult.skip("本次启动已完成邮件自测");
        }

        String provider = configService.getString("email.provider");
        String username = configService.getString("email.username");
        String fromName = configService.getString("email.from.name");
        String proxy = configService.getString("email.proxy");
        String password = configService.getString("email.password");
        List<String> defaultTo = configService.getList("email.default-to");

        logger.info("邮件配置：provider={} username={} fromName={} defaultTo={} proxy={} passwordSet={}",
                provider, username, fromName, defaultTo, proxy == null || proxy.isBlank() ? "" : proxy,
                password != null && !password.isBlank());
        logger.info("授权码特征：{}", describeSecret(password));
        logger.info("服务器出口 IP：{}", egressInfo(logger));

        if (!mailService.isConfigured()) {
            logger.warn("邮件通道未配置：provider={} username={} passwordSet={}", provider, username,
                    password != null && !password.isBlank());
            return JobResult.fail("邮件通道未配置（provider/username/password 不完整）");
        }

        String now = LocalDateTime.now().format(TIME);
        MailMessage message = MailMessage.builder()
                .subject("【自测】邮件通道测试 " + now)
                .html("<p>这是一封来自个人工作台的邮件通道自测邮件。</p>"
                        + "<p style='color:#999;font-size:12px'>发送时间：" + now
                        + "，发件账号：" + safe(username) + "</p>")
                .build();

        try {
            MailSendResult result = mailService.trySend(message);
            if (!result.success()) {
                logger.warn("测试邮件发送失败：type={} elapsed={}ms error={}",
                        result.errorType(), result.elapsedMs(), result.error());
                return JobResult.fail("发送失败[" + result.errorType() + "]：" + result.error());
            }
            logger.info("测试邮件发送成功：provider={} from={} to={} elapsed={}ms",
                    provider, username, defaultTo, result.elapsedMs());
            return JobResult.ok("测试邮件发送成功（" + safe(provider) + " / " + safe(username)
                    + "，收件人 " + defaultTo + "，耗时 " + result.elapsedMs() + "ms）");
        } catch (Exception e) {
            logger.warn("测试邮件发送异常", e);
            return JobResult.fail("发送异常：" + e.getMessage());
        }
    }

    /** 只输出长度和字符类型，不输出授权码内容。 */
    private static String describeSecret(String value) {
        if (value == null || value.isEmpty()) return "absent";
        int len = value.length();
        boolean ascii = value.chars().allMatch(c -> c >= 32 && c < 127);
        boolean whitespace = value.chars().anyMatch(Character::isWhitespace);
        boolean upper = value.chars().anyMatch(Character::isUpperCase);
        long digits = value.chars().filter(Character::isDigit).count();
        long letters = value.chars().filter(Character::isLetter).count();
        long others = len - digits - letters;
        boolean qqAuthCode = value.matches("[a-z]{16}");
        return "len=" + len + " ascii=" + ascii + " whitespace=" + whitespace
                + " upper=" + upper + " digits=" + digits + " letters=" + letters + " others=" + others
                + " qqAuthCodePattern=" + qqAuthCode;
    }

    /** 出口 IP 用于判断是否被 SMTP 服务商按地区风控；失败不影响邮件发送。 */
    private static String egressInfo(Logger logger) {
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(4))
                .followRedirects(HttpClient.Redirect.NORMAL)
                .build();
        String[] urls = {"https://ipinfo.io/json", "https://api.ipify.org", "https://ifconfig.me/ip"};
        for (String url : urls) {
            try {
                HttpRequest request = HttpRequest.newBuilder(URI.create(url))
                        .timeout(Duration.ofSeconds(5))
                        .header("User-Agent", "curl/8")
                        .GET()
                        .build();
                HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() == 200) {
                    String body = response.body() == null ? "" : response.body().trim().replaceAll("\\s+", " ");
                    if (!body.isEmpty()) return body.length() > 300 ? body.substring(0, 300) + "…" : body;
                }
            } catch (Exception e) {
                logger.debug("获取出口 IP 失败 {}：{}", url, e.getMessage());
            }
        }
        return "unknown";
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }
}
