package com.jt.workbench.modules.book.service;

import com.jt.workbench.modules.book.entity.Book;

import java.io.IOException;

/**
 * 书籍内容来源：阅读器只认「OPF + 资源」这套协议，由实现决定字节从哪里来。
 *
 * <p>目前只有 EPUB 文件实现；后续接入知识星球专栏、星主信息流等虚拟书籍时，
 * 只需新增实现并交给 {@link BookContentProviders} 路由，前端阅读器无需改动。</p>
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

    /** 阅读位置是否与版本绑定；虚拟书籍内容会更新，可返回 false 以按章节恢复 */
    default boolean positionVersionBound() {
        return true;
    }

    /** 删除书籍时清理实现自己的缓存 */
    default void purge(Book book) {
    }
}
