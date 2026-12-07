package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.book.entity.Book;
import com.jt.workbench.modules.book.repo.BookRepository;
import com.jt.workbench.modules.book.service.BookContentProviders;
import com.jt.workbench.modules.zsxq.entity.ZsxqColumn;
import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
import com.jt.workbench.modules.zsxq.repo.ZsxqColumnRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqGroupRepository;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;

import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

/**
 * 把知识星球专栏映射成书架上的「虚拟书籍」：不生成 EPUB 文件，
 * 由 {@link com.jt.workbench.modules.book.service.BookContentProvider} 在阅读时按需组装内容。
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class ZsxqVirtualBookService {

    public static final String SOURCE_COLUMN = "zsxq_column";

    private final BookRepository bookRepository;
    private final ZsxqColumnRepository columnRepository;
    private final ZsxqGroupRepository groupRepository;
    private final BookContentProviders bookContentProviders;

    /** 启动时补齐存量专栏，部署后无需等下一轮同步即可在书架看到 */
    @EventListener(ApplicationReadyEvent.class)
    public void onReady() {
        try {
            reconcileColumns();
        } catch (Exception e) {
            log.warn("知识星球专栏虚拟书籍初始化失败：{}", e.getMessage());
        }
    }

    /** 按当前可见专栏增删书架条目；同步任务与专栏删除后调用 */
    public void reconcileColumns() {
        List<ZsxqColumn> columns = columnRepository.findByVisibleTrueOrderByGroupIdAscNameAsc();
        Set<String> seen = new HashSet<>();
        for (ZsxqColumn column : columns) {
            if (column.getColumnId() == null || column.getColumnId().isBlank()) continue;
            upsertColumnBook(column);
            seen.add(column.getColumnId());
        }
        for (Book book : bookRepository.findBySourceType(SOURCE_COLUMN)) {
            if (!seen.contains(book.getSourceRef())) removeBook(book);
        }
    }

    public Book upsertColumnBook(ZsxqColumn column) {
        Book book = bookRepository.findBySourceTypeAndSourceRef(SOURCE_COLUMN, column.getColumnId())
                .orElseGet(Book::new);
        String title = column.getName() == null || column.getName().isBlank()
                ? column.getColumnId() : column.getName();
        String author = column.getGroupId() == null ? null : groupRepository.findById(column.getGroupId())
                .map(ZsxqGroup::getName).orElse(null);

        // 内容没变就不落库，避免每轮同步/每次启动刷新 updateTime、打乱书架「最近更新」排序
        boolean changed = book.getId() == null
                || !Objects.equals(book.getSourceType(), SOURCE_COLUMN)
                || !Objects.equals(book.getSourceRef(), column.getColumnId())
                || !Objects.equals(book.getTitle(), title)
                || !Objects.equals(book.getSummary(), column.getDescription())
                || !Objects.equals(book.getCoverUrl(), column.getCoverUrl())
                || !Objects.equals(book.getAuthor(), author);
        if (!changed) return book;

        book.setSourceType(SOURCE_COLUMN);
        book.setSourceRef(column.getColumnId());
        book.setTitle(title);
        book.setSummary(column.getDescription());
        book.setCoverUrl(column.getCoverUrl());
        book.setAuthor(author);
        if (book.getStatus() == null) book.setStatus("unread");
        if (book.getProgress() == null) book.setProgress(0);
        return bookRepository.save(book);
    }

    public void removeColumnBook(String columnId) {
        if (columnId == null || columnId.isBlank()) return;
        bookRepository.findBySourceTypeAndSourceRef(SOURCE_COLUMN, columnId).ifPresent(this::removeBook);
    }

    private void removeBook(Book book) {
        try {
            bookContentProviders.find(book).ifPresent(provider -> provider.purge(book));
        } catch (Exception e) {
            log.debug("清理虚拟书籍缓存跳过 bookId={} error={}", book.getId(), e.getMessage());
        }
        bookRepository.delete(book);
    }
}
