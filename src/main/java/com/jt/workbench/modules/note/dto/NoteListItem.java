package com.jt.workbench.modules.note.dto;

import java.time.LocalDateTime;

/**
 * 笔记列表行（不返回富文本正文，只返回截断后的内容摘要，避免分页接口传输大量文本）。
 *
 * <p>加密笔记只隐藏内容摘要，标题等元数据照常返回，以 encrypted 标记提示需要密码解锁正文。</p>
 */
public record NoteListItem(String id,
                           String title,
                           String folderId,
                           String contentSummary,
                           Integer readState,
                           Integer category,
                           LocalDateTime updateTime,
                           int attachmentCount,
                           String sourceUrl,
                           boolean encrypted) {
}
