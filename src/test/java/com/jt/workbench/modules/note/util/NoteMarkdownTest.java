package com.jt.workbench.modules.note.util;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class NoteMarkdownTest {

    @Test
    void summaryStripsCommonMarkdownSyntax() {
        String markdown = """
                # 标题
                **粗体** 与 *斜体*，~~删除线~~，`代码`

                > 引用
                - 列表项一
                - [x] 已完成
                1. 有序项

                [链接](https://example.com) 和 ![图片](/file/private/a.png)

                | 列一 | 列二 |
                | --- | --- |
                | A | B |
                """;
        assertEquals("标题 粗体 与 斜体，删除线，代码 引用 列表项一 已完成 有序项 "
                + "链接 和 图片 列一 列二 A B", NoteMarkdown.summary(markdown, 200));
    }

    @Test
    void summaryDropsCodeFencesAndHtmlTags() {
        assertEquals("正文 代码块", NoteMarkdown.summary("<p>正文</p>\n```\n代码块\n```", 80));
    }

    @Test
    void summaryCollapsesWhitespaceAndTruncates() {
        assertEquals("第一段 第二段", NoteMarkdown.summary("第一段\n\n  第二段", 80));
        assertEquals("一二三…", NoteMarkdown.summary("一二三\n四五六", 3));
        assertEquals("", NoteMarkdown.summary(null, 80));
        assertEquals("", NoteMarkdown.summary("   ", 80));
    }
}
