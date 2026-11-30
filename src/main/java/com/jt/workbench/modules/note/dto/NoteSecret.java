package com.jt.workbench.modules.note.dto;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

/**
 * 加密笔记的内容载荷：序列化为 JSON 后加密，存入 {@code note.encrypted_data}。
 *
 * <p>只加密正文相关的两个存储列，标题、附件清单与原文链接仍以明文保存，
 * 便于列表展示与按标题搜索；加密时这两列置空，解锁时再回填。</p>
 *
 * <ul>
 *   <li>{@code contentHtml}：富文本正文，用户唯一可编辑的正文形态；</li>
 *   <li>{@code content}：由 contentHtml 派生的纯文本索引（摘要 / 搜索用），并非独立正文，
 *       但内容等同于正文全文，因此必须一起加密。</li>
 * </ul>
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public record NoteSecret(String content, String contentHtml) {
}
