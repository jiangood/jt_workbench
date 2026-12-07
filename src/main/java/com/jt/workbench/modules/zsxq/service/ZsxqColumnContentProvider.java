package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.book.entity.Book;
import com.jt.workbench.modules.zsxq.dto.ZsxqTocItem;
import com.jt.workbench.modules.zsxq.entity.ZsxqColumn;
import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import com.jt.workbench.modules.zsxq.repo.ZsxqColumnRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqGroupRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqTopicRepository;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.List;

/**
 * 知识星球专栏的虚拟 EPUB：章节来自专栏文章，按发布时间正序。
 */
@Component
@Order(10)
public class ZsxqColumnContentProvider extends AbstractZsxqContentProvider {

    private final ZsxqColumnRepository columnRepository;
    private final ZsxqGroupRepository groupRepository;

    public ZsxqColumnContentProvider(ZsxqTopicRepository topicRepository,
                                     ZsxqTopicHtmlService htmlService,
                                     ZsxqColumnRepository columnRepository,
                                     ZsxqGroupRepository groupRepository) {
        super(topicRepository, htmlService);
        this.columnRepository = columnRepository;
        this.groupRepository = groupRepository;
    }

    @Override
    public String name() {
        return "zsxq-column";
    }

    @Override
    public boolean supports(Book book) {
        return book != null
                && ZsxqVirtualBookService.SOURCE_COLUMN.equals(book.getSourceType())
                && book.getSourceRef() != null
                && !book.getSourceRef().isBlank();
    }

    @Override
    protected boolean bookAvailable(Book book) {
        ZsxqColumn column = columnRepository.findByColumnId(book.getSourceRef()).orElse(null);
        return column != null && !Boolean.FALSE.equals(column.getVisible());
    }

    @Override
    protected List<ZsxqTocItem> sections(Book book) {
        return topicRepository.findColumnToc(book.getSourceRef());
    }

    @Override
    protected String bookTitle(Book book) {
        ZsxqColumn column = columnRepository.findByColumnId(book.getSourceRef()).orElse(null);
        if (column == null || column.getName() == null || column.getName().isBlank()) {
            return book.getSourceRef();
        }
        return column.getName();
    }

    @Override
    protected String bookAuthor(Book book) {
        ZsxqColumn column = columnRepository.findByColumnId(book.getSourceRef()).orElse(null);
        if (column == null || column.getGroupId() == null) return "";
        return groupRepository.findById(column.getGroupId()).map(ZsxqGroup::getName).orElse("");
    }

    @Override
    protected String bookIdentifier(Book book) {
        return "urn:zsxq:column:" + book.getSourceRef();
    }

    @Override
    protected ZsxqTopic chapterTopic(Book book, String topicId) {
        ZsxqTopic topic = topicRepository.findById(topicId).orElse(null);
        if (topic == null || Boolean.FALSE.equals(topic.getVisible())) return null;
        return book.getSourceRef().equals(topic.getColumnId()) ? topic : null;
    }

    @Override
    protected String contentVersion(Book book) {
        String columnId = book.getSourceRef();
        long count = topicRepository.countColumnTopics(columnId);
        LocalDateTime max = topicRepository.maxColumnUpdateTime(columnId);
        long stamp = max == null ? 0 : max.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
        return "c" + count + "-" + stamp;
    }
}
