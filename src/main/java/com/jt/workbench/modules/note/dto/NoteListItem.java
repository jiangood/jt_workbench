package com.jt.workbench.modules.note.dto;

import java.time.LocalDateTime;

/**
 * 笔记列表行（不返回正文，只返回截断后的内容摘要，避免分页接口传输大量文本）。
 *
 * <p>加密笔记只隐藏内容摘要，标题等元数据照常返回，以 encrypted 标记提示需要密码解锁正文。</p>
 *
 * <p>updateTimeText 是 updateTime 的友好文案（刚刚 / 5分钟前 / 1小时前…），供列表直接展示；
 * 需要精确时间时仍使用 updateTime。</p>
 */
public record NoteListItem(String id,
                           String title,
                           String folderId,
                           String contentSummary,
                           Integer readState,
                           Integer category,
                           LocalDateTime updateTime,
                           String updateTimeText,
                           int attachmentCount,
                           String sourceUrl,
                           boolean encrypted) {
}
