package com.jt.workbench.modules.book.service;

import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;

class BookXmlSanitizerTest {

    private static byte[] utf8(String text) {
        return text.getBytes(StandardCharsets.UTF_8);
    }

    @Test
    void removesNulInsideChapterText() {
        byte[] input = utf8("<p>是不是啊 \u0000 我以后总要去华尔街看看的</p>");
        assertArrayEquals(utf8("<p>是不是啊  我以后总要去华尔街看看的</p>"), BookXmlSanitizer.sanitize(input));
    }

    @Test
    void keepsValidXmlUntouched() {
        byte[] input = utf8("<?xml version=\"1.0\" encoding=\"utf-8\"?>\r\n<p>中文 😀\t正常</p>");
        assertSame(input, BookXmlSanitizer.sanitize(input));
    }

    @Test
    void dropsIllegalControlCharsButKeepsWhitespace() {
        byte[] input = utf8("a\tb\nc\rd\u0001e\u000bf\u001fg");
        assertArrayEquals(utf8("a\tb\nc\rdefg"), BookXmlSanitizer.sanitize(input));
    }

    @Test
    void dropsNonCharacters() {
        byte[] input = utf8("x\uFFFEy\uFFFFz");
        assertArrayEquals(utf8("xyz"), BookXmlSanitizer.sanitize(input));
    }

    @Test
    void replacesMalformedUtf8SoXmlStaysParsable() {
        byte[] input = new byte[]{'a', (byte) 0xC3, 'b'};
        byte[] cleaned = BookXmlSanitizer.sanitize(input);
        assertArrayEquals(utf8("a\uFFFDb"), cleaned);
    }

    @Test
    void handlesUtf16Chapters() {
        byte[] input = "\uFEFFa\u0000b".getBytes(StandardCharsets.UTF_16LE);
        assertArrayEquals("\uFEFFab".getBytes(StandardCharsets.UTF_16LE), BookXmlSanitizer.sanitize(input));
    }

    @Test
    void handlesEmptyInput() {
        assertArrayEquals(new byte[0], BookXmlSanitizer.sanitize(new byte[0]));
        assertNull(BookXmlSanitizer.sanitize(null));
    }
}
