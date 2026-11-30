package com.jt.workbench.modules.note.dto;

/**
 * 加密笔记的敏感字段载荷：序列化为 JSON 后整体加密，存入 {@code note.encrypted_data}。
 *
 * <p>字段与 {@link com.jt.workbench.modules.note.entity.Note} 中对应的明文列一一对应；
 * 加密时明文列置空，解锁时再回填。</p>
 */
public record NoteSecret(String title,
                         String content,
                         String contentHtml,
                         String attachments,
                         String sourceUrl) {
}
