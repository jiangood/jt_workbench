package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.zsxq.client.ZsxqModels.Image;
import com.jt.workbench.modules.zsxq.client.ZsxqModels.ImageSize;
import com.jt.workbench.modules.zsxq.client.ZsxqModels.QaAnswer;
import com.jt.workbench.modules.zsxq.client.ZsxqModels.QaQuestion;
import com.jt.workbench.modules.zsxq.client.ZsxqModels.TalkContent;
import com.jt.workbench.modules.zsxq.client.ZsxqModels.Topic;
import io.github.jiangood.openadmin.framework.spi.FileOperator;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.ObjectMapper;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** 问答帖：提问/回答图片也要计入并入库，不能丢失。 */
class ZsxqImageServiceQaTest {

    private static Image image(String url) {
        Image image = new Image();
        ImageSize original = new ImageSize();
        original.url = url;
        image.original = original;
        return image;
    }

    private ZsxqImageService serviceWithExistingObjects() {
        FileOperator fileOperator = mock(FileOperator.class);
        // 对象已存在时直接复用 key，不触发下载
        when(fileOperator.exist(anyString())).thenReturn(true);
        return new ZsxqImageService(fileOperator, mock(ObjectMapper.class));
    }

    @Test
    void sourceImageCountIncludesTalkQuestionAndAnswerImages() {
        Topic topic = new Topic();
        TalkContent talk = new TalkContent();
        talk.images = List.of(image("https://images.zsxq.com/talk.jpg"));
        topic.talk = talk;
        QaQuestion question = new QaQuestion();
        question.images = List.of(image("https://images.zsxq.com/question.jpg"));
        topic.question = question;
        QaAnswer answer = new QaAnswer();
        answer.images = List.of(image("https://images.zsxq.com/answer.jpg"));
        topic.answer = answer;

        ZsxqImageService service = serviceWithExistingObjects();
        assertEquals(3, service.sourceImageCount(topic));
        // 仅 talk 的旧行为不变
        assertEquals(1, service.sourceImageCount(talk));
    }

    @Test
    void storeAllCollectsQuestionAndAnswerImages() {
        Topic topic = new Topic();
        QaQuestion question = new QaQuestion();
        question.images = List.of(image("https://images.zsxq.com/question.jpg"));
        topic.question = question;
        QaAnswer answer = new QaAnswer();
        answer.images = List.of(image("https://images.zsxq.com/answer.jpg"));
        topic.answer = answer;
        topic.type = "q&a";

        ZsxqImageService service = serviceWithExistingObjects();
        List<String> keys = service.storeAll("topic-1", topic);

        assertEquals(2, keys.size());
        assertEquals(2, service.sourceImageCount(topic));
    }

    @Test
    void nonOfficialImageHostsAreSkipped() {
        Topic topic = new Topic();
        QaQuestion question = new QaQuestion();
        question.images = List.of(image("https://evil.example.com/x.jpg"));
        topic.question = question;

        ZsxqImageService service = serviceWithExistingObjects();
        assertEquals(0, service.sourceImageCount(topic));
    }
}
