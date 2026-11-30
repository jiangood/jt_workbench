package com.jt.workbench.modules.note.dto;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

/**
 * 加密笔记的内容载荷：序列化为 JSON 后加密，存入 {@code note.encrypted_data}。
 *
 * <p>只加密正文相关的两个字段（纯文本正文与富文本正文），标题、附件清单与原文链接
 * 仍以明文保存，便于列表展示与按标题搜索；加密时这两个明文字段置空，解锁时再回填。</p>
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public record NoteSecret(String content, String contentHtml) {
}
