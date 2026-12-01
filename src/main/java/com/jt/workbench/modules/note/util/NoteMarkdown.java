package com.jt.workbench.modules.note.util;

import java.util.regex.Pattern;

/**
 * 笔记 Markdown 正文的纯文本摘要工具。
 *
 * <p>正文只保存一份 Markdown 源文本（{@code note.content}），列表摘要与首页预览
 * 只做展示级的语法剥离，不承担 Markdown 渲染，展示端仍由前端 marked + DOMPurify 处理。</p>
 */
public final class NoteMarkdown {

    private static final Pattern IMAGE = Pattern.compile("!\\[([^\\]]*)]\\([^)]*\\)");
    private static final Pattern LINK = Pattern.compile("\\[([^\\]]*)]\\([^)]*\\)");
    private static final Pattern FENCE = Pattern.compile("(?m)^\\s{0,3}(?:```|~~~).*$");
    private static final Pattern HEADING = Pattern.compile("(?m)^\\s{0,3}#{1,6}\\s+");
    private static final Pattern BLOCKQUOTE = Pattern.compile("(?m)^\\s{0,3}>\\s?");
    private static final Pattern LIST = Pattern.compile(
            "(?m)^\\s{0,3}(?:[-*+]|\\d+[.)])\\s+(?:\\[[ xX]]\\s+)?");
    private static final Pattern TABLE_SEPARATOR = Pattern.compile(
            "(?m)^\\s*\\|?\\s*:?-{3,}:?\\s*(?:\\|\\s*:?-{3,}:?\\s*)+\\|?\\s*$");
    private static final Pattern INLINE_CODE = Pattern.compile("`+([^`]*)`+");
    private static final Pattern STRONG = Pattern.compile("(\\*\\*|__|~~)(.+?)\\1");
    private static final Pattern EMPHASIS = Pattern.compile("(?<!\\w)([*_])(?!\\s)(.+?)(?<!\\s)\\1(?!\\w)");
    private static final Pattern HTML_TAG = Pattern.compile("(?s)<[^>]*>");
    private static final Pattern WHITESPACE = Pattern.compile("\\s+");

    private NoteMarkdown() {
    }

    /**
     * 列表摘要：剥离常见 Markdown 标记后折叠为单行并截断，避免分页接口传输整篇正文。
     *
     * @param markdown Markdown 源文本
     * @param max      摘要最大字符数（超出部分以省略号结尾）
     */
    public static String summary(String markdown, int max) {
        if (markdown == null || markdown.isBlank() || max <= 0) return "";
        String text = markdown.replace("\r\n", "\n").replace('\r', '\n');
        text = FENCE.matcher(text).replaceAll("");
        text = IMAGE.matcher(text).replaceAll("$1");
        text = LINK.matcher(text).replaceAll("$1");
        text = HTML_TAG.matcher(text).replaceAll(" ");
        text = TABLE_SEPARATOR.matcher(text).replaceAll("");
        text = HEADING.matcher(text).replaceAll("");
        text = BLOCKQUOTE.matcher(text).replaceAll("");
        text = LIST.matcher(text).replaceAll("");
        text = INLINE_CODE.matcher(text).replaceAll("$1");
        text = STRONG.matcher(text).replaceAll("$2");
        text = EMPHASIS.matcher(text).replaceAll("$2");
        text = text.replace('|', ' ');
        text = WHITESPACE.matcher(text).replaceAll(" ").trim();
        if (text.length() <= max) return text;
        return text.substring(0, max) + "…";
    }
}
