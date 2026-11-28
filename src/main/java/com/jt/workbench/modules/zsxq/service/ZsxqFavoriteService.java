package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.zsxq.client.ZsxqApiClient;
import com.jt.workbench.modules.zsxq.client.ZsxqApiException;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import io.github.jiangood.openadmin.modules.config.service.SysConfigService;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * 知识星球收藏：调用官方网页端真实收藏接口。
 *
 * <p>官方接口（从微信网页端打包代码确认）：</p>
 * <ul>
 *     <li>收藏：{@code POST /v2/favorites}，body {@code {"req_data":{"topic_id":"..."}}}</li>
 *     <li>取消收藏：{@code DELETE /v2/favorites/{topic_id}}</li>
 * </ul>
 *
 * <p>{@code topic_id} 优先取 {@code topic_uid}，与官方网页的
 * {@code topic.topic_uid || topic.topic_id} 保持一致；旧数据没有 UID 时回退本地 topicId。</p>
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class ZsxqFavoriteService {

    private static final int RISK_RETRY_DEFAULT = 3;
    private static final int RISK_RETRY_PAUSE_DEFAULT_SECONDS = 3;

    private final SysConfigService configService;

    /**
     * 收藏或取消收藏。
     *
     * @throws ZsxqApiException 未配置 Cookie、鉴权失败、风控、话题已删除或网络异常
     */
    public void setFavorite(ZsxqTopic topic, boolean favorite) {
        if (topic == null) throw new ZsxqApiException(0, "帖子不存在");
        String topicKey = firstNonBlank(topic.getTopicUid(), topic.getTopicId());
        if (topicKey.isEmpty()) throw new ZsxqApiException(0, "帖子缺少知识星球话题 ID，无法收藏");

        String cookie = configService == null ? "" : safe(configService.getString("zsxq.cookie")).trim();
        if (cookie.isEmpty()) {
            throw new ZsxqApiException(401, "未配置知识星球 Cookie，请先在系统参数 zsxq.cookie 中填写");
        }

        ZsxqApiClient client = buildClient(cookie);
        if (favorite) {
            Map<String, Object> reqData = new LinkedHashMap<>();
            reqData.put("topic_id", topicKey);
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("req_data", reqData);
            client.post("/v2/favorites", body, Object.class);
        } else {
            client.delete("/v2/favorites/" + URLEncoder.encode(topicKey, StandardCharsets.UTF_8), Object.class);
        }
    }

    private ZsxqApiClient buildClient(String cookie) {
        int retry = configService.getInt("zsxq.risk-retry-count");
        if (retry < 1 || retry > 6) retry = RISK_RETRY_DEFAULT;
        int pauseSeconds = configService.getInt("zsxq.risk-retry-pause-seconds");
        if (pauseSeconds < 1 || pauseSeconds > 60) pauseSeconds = RISK_RETRY_PAUSE_DEFAULT_SECONDS;
        return new ZsxqApiClient(cookie, retry, pauseSeconds * 1000L)
                .onRetry(message -> log.info("[知识星球] {}", message));
    }

    private static String firstNonBlank(String... values) {
        if (values == null) return "";
        for (String value : values) {
            String v = safe(value).trim();
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }
}
