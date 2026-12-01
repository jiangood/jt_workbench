package com.jt.workbench.modules.note.dto;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

/**
 * 加密笔记的内容载荷：序列化为 JSON 后加密，存入 {@code note.encrypted_data}。
 *
 * <p>只加密正文列，标题、附件清单与原文链接仍以明文保存，便于列表展示与按标题搜索；
 * 加密时正文列置空，解锁时再回填。</p>
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public record NoteSecret(String content) {
}
