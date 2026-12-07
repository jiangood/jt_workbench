package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.zsxq.client.ZsxqRichText;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import com.jt.workbench.modules.zsxq.repo.ZsxqTopicRepository;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.stereotype.Service;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Objects;

/**
 * 话题正文归一化：把专栏正文、问答内容、主信息流 {@code <e>} 标记统一成一份 HTML，
 * 虚拟书籍与后续统一渲染都读这份结果，避免前端/后端各维护一套解析规则。
 *
 * <p>渲染规则变化时递增 {@link #CURRENT_VERSION}，按需读取与批量回填会自动重新生成。</p>
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class ZsxqTopicHtmlService {

    public static final int CURRENT_VERSION = 1;

    private final ZsxqTopicRepository topicRepository;
    private final ZsxqImageService imageService;

    /** 取归一化正文；缺失或版本过旧时生成并落库（写穿透，保证首次阅读就有内容） */
    public String ensure(ZsxqTopic topic) {
        if (topic == null) return "";
        if (topic.getContentHtml() != null
                && Objects.equals(topic.getContentHtmlVersion(), CURRENT_VERSION)) {
            return topic.getContentHtml();
        }
        String html = render(topic);
        topic.setContentHtml(html);
        topic.setContentHtmlVersion(CURRENT_VERSION);
        topicRepository.save(topic);
        return html;
    }

    /** 纯渲染，不落库；供同步回填与测试使用 */
    public String render(ZsxqTopic topic) {
        if (topic == null) return "";
        StringBuilder html = new StringBuilder();
        String article = topic.getArticleContent();
        boolean hasArticle = article != null && !article.isBlank();
        if (hasArticle) {
            html.append(article);
        } else {
            String qa = qaHtml(topic);
            if (!qa.isBlank()) html.append(qa);
            else html.append(ZsxqRichText.toHtml(topic.getDigest()));
        }
        if (!hasArticle) appendImages(html, topic);
        return html.toString();
    }

    /** 批量补齐历史话题；每轮同步后调用，单轮上限由调用方控制 */
    public int backfill(int limit) {
        if (limit <= 0) return 0;
        Page<ZsxqTopic> page = topicRepository.findNeedingContentHtml(
                CURRENT_VERSION, PageRequest.of(0, limit));
        int done = 0;
        for (ZsxqTopic topic : page.getContent()) {
            try {
                ensure(topic);
                done++;
            } catch (Exception e) {
                log.warn("话题正文归一化失败 topicId={} error={}", topic.getTopicId(), e.getMessage());
            }
        }
        return done;
    }

    private String qaHtml(ZsxqTopic topic) {
        if (!"q&a".equalsIgnoreCase(topic.getType())) return "";
        String question = ZsxqRichText.toHtml(topic.getQuestionText());
        String answer = ZsxqRichText.toHtml(topic.getAnswerText());
        if (question.isBlank() && answer.isBlank()) return "";
        StringBuilder html = new StringBuilder("<div class=\"zsxq-qa\">");
        if (!question.isBlank()) {
            html.append("<div class=\"zsxq-qa-question\"><p class=\"zsxq-qa-label\">提问</p>")
                    .append(question).append("</div>");
        }
        if (!answer.isBlank()) {
            html.append("<div class=\"zsxq-qa-answer\"><p class=\"zsxq-qa-label\">回答</p>")
                    .append(answer).append("</div>");
        }
        return html.append("</div>").toString();
    }

    private void appendImages(StringBuilder html, ZsxqTopic topic) {
        List<String> keys = imageService.parseKeys(topic.getImages());
        for (String key : keys) {
            String src;
            if (key.startsWith("http://") || key.startsWith("https://")) {
                src = "/admin/zsxq/image?u=" + urlEncode(key);
            } else {
                src = "/admin/zsxq/image?key=" + urlEncode(key);
            }
            html.append("<p><img src=\"").append(escape(src)).append("\" alt=\"\"/></p>");
        }
    }

    private static String urlEncode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String escape(String value) {
        return value.replace("&", "&amp;")
                .replace("\"", "&quot;")
                .replace("<", "&lt;")
                .replace(">", "&gt;");
    }
}
