package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import com.jt.workbench.modules.zsxq.repo.ZsxqTopicRepository;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** 话题正文归一化：问答、主信息流富文本与专栏正文。 */
class ZsxqTopicHtmlServiceTest {

    private final ZsxqTopicRepository topicRepository = mock(ZsxqTopicRepository.class);
    private final ZsxqImageService imageService = mock(ZsxqImageService.class);
    private final ZsxqTopicHtmlService service = new ZsxqTopicHtmlService(topicRepository, imageService);

    @Test
    void rendersQaWithQuestionAnswerAndImages() {
        ZsxqTopic topic = new ZsxqTopic();
        topic.setType("q&a");
        topic.setQuestionText("这是提问");
        topic.setAnswerText("这是回答");
        when(imageService.parseKeys(any())).thenReturn(List.of("zsxq-img/a.jpg"));

        String html = service.render(topic);
        assertTrue(html.contains("zsxq-qa-question"));
        assertTrue(html.contains("这是提问"));
        assertTrue(html.contains("zsxq-qa-answer"));
        assertTrue(html.contains("这是回答"));
        assertTrue(html.contains("/admin/zsxq/image?key=zsxq-img%2Fa.jpg"));
    }

    @Test
    void convertsRichTagsFromDigest() {
        ZsxqTopic topic = new ZsxqTopic();
        topic.setType("talk");
        topic.setDigest("<e type=\"web\" href=\"https://example.com\">示例</e>");

        String html = service.render(topic);
        assertTrue(html.contains("example.com"));
        assertTrue(html.contains("示例"));
        assertFalse(html.contains("<e "));
    }

    @Test
    void articleContentIsCanonicalAndImagesAreNotDuplicated() {
        ZsxqTopic topic = new ZsxqTopic();
        topic.setArticleContent("<p>专栏正文</p>");
        topic.setImages("[\"zsxq-img/a.jpg\"]");

        String html = service.render(topic);
        assertEquals("<p>专栏正文</p>", html);
        verify(imageService, never()).parseKeys(any());
    }

    @Test
    void ensureWritesBackVersion() {
        ZsxqTopic topic = new ZsxqTopic();
        topic.setDigest("正文");
        topic.setContentHtmlVersion(0);
        when(topicRepository.save(any())).thenAnswer(invocation -> invocation.getArgument(0));

        String html = service.ensure(topic);
        assertNotNull(html);
        assertEquals(ZsxqTopicHtmlService.CURRENT_VERSION, topic.getContentHtmlVersion());
        assertNotNull(topic.getContentHtml());
    }
}
