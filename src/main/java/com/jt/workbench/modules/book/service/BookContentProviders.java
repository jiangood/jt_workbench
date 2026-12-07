package com.jt.workbench.modules.book.service;

import com.jt.workbench.modules.book.entity.Book;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Optional;

/**
 * 按顺序选择能处理某本书的内容来源；实现通过 {@code @Order} 决定优先级。
 */
@Component
public class BookContentProviders {

    private final List<BookContentProvider> providers;

    public BookContentProviders(List<BookContentProvider> providers) {
        this.providers = providers;
    }

    public Optional<BookContentProvider> find(Book book) {
        if (book == null) return Optional.empty();
        return providers.stream().filter(provider -> provider.supports(book)).findFirst();
    }

    public BookContentProvider of(Book book) {
        return find(book).orElseThrow(() -> new IllegalStateException("这本书没有可用的内容来源"));
    }
}
