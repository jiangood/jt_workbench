package com.jt.workbench.modules.book.service;

import com.jt.workbench.modules.book.entity.Book;
import org.springframework.core.annotation.Order;
import org.springframework.core.io.FileSystemResource;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * 已上传 EPUB 文件：从对象存储下载并解包到本地缓存，再按需下发章节与资源。
 * 这是当前唯一的内容来源，行为与原 {@code BookEpubCacheService} 直连时保持一致。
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
        return cacheService.resolveOpfPath(cacheService.ensureExtracted(book));
    }

    @Override
    public BookResource open(Book book, String version, String path) throws IOException {
        Path dir = cacheService.versionDir(book.getId(), version);
        if (!Files.isDirectory(dir)) {
            // 缓存可能被清理：按当前文件重新解包，避免阅读中途失效
            dir = cacheService.ensureExtracted(book);
        }
        Path file = cacheService.resolveResource(dir, path);
        return new BookResource(new FileSystemResource(file), BookMediaTypes.detect(file), Files.size(file), true);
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
