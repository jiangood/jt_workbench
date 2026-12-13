package com.jt.workbench.modules.book.controller;

import com.jt.workbench.modules.book.entity.Book;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class BookControllerDownloadFilenameTest {

    private static Book book(String filename, String title) {
        Book book = new Book();
        book.setId("book-1");
        book.setFilename(filename);
        book.setTitle(title);
        return book;
    }

    @Test
    void keepsOriginalFilename() {
        assertEquals("三体.epub", BookController.downloadFilename(book("三体.epub", "三体")));
    }

    @Test
    void appendsMissingExtension() {
        assertEquals("三体.epub", BookController.downloadFilename(book("三体", "三体")));
    }

    @Test
    void fallsBackToTitle() {
        assertEquals("三体.epub", BookController.downloadFilename(book("  ", "三体")));
        assertEquals("三体.epub", BookController.downloadFilename(book(null, "三体")));
    }

    @Test
    void stripsPathSeparatorsAndControlChars() {
        assertEquals("a_b_c.epub", BookController.downloadFilename(book("a/b\\c.epub", null)));
        assertEquals("书_名.epub", BookController.downloadFilename(book("书\u0000名", null)));
        assertEquals("书__名.epub", BookController.downloadFilename(book("书\r\n名", null)));
    }

    @Test
    void fallsBackToIdThenDefault() {
        assertEquals("book-1.epub", BookController.downloadFilename(book(null, " ")));
        assertEquals("book-1.epub", BookController.downloadFilename(book(null, null)));
        Book noId = book(null, null);
        noId.setId(null);
        assertEquals("book.epub", BookController.downloadFilename(noId));
    }
}
