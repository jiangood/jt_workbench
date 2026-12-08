package com.jt.workbench.modules.book.service;

import com.jt.workbench.modules.book.entity.Book;

import java.io.IOException;

/**
 * 书籍内容来源：阅读器只认「OPF + 资源」这套协议，由实现决定字节从哪里来。
 *
 * <p>目前只有 EPUB 文件实现；新增来源时只需实现本接口并交给 {@link BookContentProviders} 路由，
 * 前端阅读器无需改动。</p>
 */
public interface BookContentProvider {

    /** 实现名，仅用于日志与排查 */
    String name();

    /** 能否处理这本书；同一本书只应命中一个实现 */
    boolean supports(Book book);

    /** 内容版本：同一版本下资源树与阅读位置（CFI）应保持有效 */
    String version(Book book);

    /** 入口 OPF 在资源树中的相对路径 */
    String opfPath(Book book, String version);

    /**
     * 读取资源；不存在时抛出 {@link BookEpubCacheService.NoSuchFileExceptionSafe}。
     *
     * @param path 相对资源路径，调用方已从 URL 中解码
     */
    BookResource open(Book book, String version, String path) throws IOException;

    /** 是否支持在阅读器里「删除当前页」等编辑操作 */
    default boolean editable() {
        return false;
    }

    /** 是否支持整本下载 */
    default boolean downloadable() {
        return false;
    }

    /** 删除书籍时清理实现自己的缓存 */
    default void purge(Book book) {
    }
}
