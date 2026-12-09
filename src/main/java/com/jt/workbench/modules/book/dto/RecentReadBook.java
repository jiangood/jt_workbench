package com.jt.workbench.modules.book.dto;

/**
 * 首页「最近在读」轻量投影：不加载 summary / readCfi 等大字段。
 */
public record RecentReadBook(String id,
                             String title,
                             String author,
                             String coverUrl,
                             Integer progress,
                             String status,
                             Long lastReadAt) {
}
