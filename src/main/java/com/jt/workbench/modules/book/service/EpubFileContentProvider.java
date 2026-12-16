package com.jt.workbench.modules.book.service;

import com.jt.workbench.modules.book.entity.Book;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Path;

/**
 * 已上传 EPUB 文件：从对象存储缓存原始 EPUB 到本地，再按需直接从 zip 下发章节与资源。
 * 这是当前唯一的内容来源。
 */
@Component
@Order(0)
public class EpubFileContentProvider implements BookContentProvider {

    private final BookEpubCacheService cacheService;

    public EpubFileContentProvider(BookEpubCacheService cacheService) {
        this.cacheService = cacheService;
    }

    @Override
    public String name() {
        return "epub";
    }

    @Override
    public boolean supports(Book book) {
        return book != null && book.getR2Key() != null && !book.getR2Key().isBlank();
    }

    @Override
    public String version(Book book) {
        return cacheService.versionOf(book);
    }

    @Override
    public String opfPath(Book book, String version) {
        return cacheService.resolveOpfPath(cacheService.ensurePrepared(book));
    }

    @Override
    public BookResource open(Book book, String version, String path) throws IOException {
        Path dir = cacheService.versionDir(book.getId(), version);
        if (!cacheService.isPrepared(dir)) {
            // 缓存可能被清理：按当前文件重新下载，避免阅读中途失效
            dir = cacheService.ensurePrepared(book);
        }
        return cacheService.openResource(dir, path);
    }

    @Override
    public boolean editable() {
        return true;
    }

    @Override
    public boolean downloadable() {
        return true;
    }

    @Override
    public void purge(Book book) {
        cacheService.purgeBook(book.getId());
    }
}
