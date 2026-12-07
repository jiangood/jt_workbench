package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.book.entity.Book;
import com.jt.workbench.modules.zsxq.dto.ZsxqTocItem;
import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import com.jt.workbench.modules.zsxq.repo.ZsxqGroupRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqTopicRepository;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.List;

/**
 * 知识星球「只看星主」的虚拟 EPUB：章节来自某个星球主信息流里的星主帖，按发布时间正序。
 */
@Component
@Order(11)
public class ZsxqOwnerContentProvider extends AbstractZsxqContentProvider {

    private final ZsxqGroupRepository groupRepository;

    public ZsxqOwnerContentProvider(ZsxqTopicRepository topicRepository,
                                    ZsxqTopicHtmlService htmlService,
                                    ZsxqGroupRepository groupRepository) {
        super(topicRepository, htmlService);
        this.groupRepository = groupRepository;
    }

    @Override
    public String name() {
        return "zsxq-owner";
    }

    @Override
    public boolean supports(Book book) {
        return book != null
                && ZsxqVirtualBookService.SOURCE_OWNER.equals(book.getSourceType())
                && book.getSourceRef() != null
                && !book.getSourceRef().isBlank();
    }

    @Override
    protected boolean bookAvailable(Book book) {
        return groupRepository.findById(book.getSourceRef()).isPresent();
    }

    @Override
    protected List<ZsxqTocItem> sections(Book book) {
        return topicRepository.findOwnerToc(book.getSourceRef());
    }

    @Override
    protected String bookTitle(Book book) {
        return groupRepository.findById(book.getSourceRef())
                .map(group -> (group.getName() == null || group.getName().isBlank() ? book.getSourceRef() : group.getName()) + " · 星主")
                .orElse(book.getSourceRef());
    }

    @Override
    protected String bookAuthor(Book book) {
        return groupRepository.findById(book.getSourceRef())
                .map(ZsxqGroup::getOwner).orElse("");
    }

    @Override
    protected String bookIdentifier(Book book) {
        return "urn:zsxq:owner:" + book.getSourceRef();
    }

    @Override
    protected ZsxqTopic chapterTopic(Book book, String topicId) {
        ZsxqTopic topic = topicRepository.findById(topicId).orElse(null);
        if (topic == null || Boolean.FALSE.equals(topic.getVisible())) return null;
        if (!book.getSourceRef().equals(topic.getGroupId())) return null;
        if (topic.getColumnId() != null && !topic.getColumnId().isBlank()) return null;
        ZsxqGroup group = groupRepository.findById(book.getSourceRef()).orElse(null);
        if (group == null) return null;
        boolean owner = (notBlank(group.getOwnerId()) && group.getOwnerId().equals(topic.getAuthorId()))
                || (notBlank(group.getOwner()) && group.getOwner().equals(topic.getAuthor()));
        return owner ? topic : null;
    }

    @Override
    protected String contentVersion(Book book) {
        String groupId = book.getSourceRef();
        long count = topicRepository.countOwnerTopics(groupId);
        LocalDateTime max = topicRepository.maxOwnerUpdateTime(groupId);
        long stamp = max == null ? 0 : max.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
        return "o" + count + "-" + stamp;
    }

    private static boolean notBlank(String value) {
        return value != null && !value.isBlank();
    }
}
