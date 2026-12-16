package com.jt.workbench.modules.book.service;

import com.jt.workbench.modules.book.entity.Book;
import io.github.jiangood.openadmin.framework.spi.FileOperator;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.test.util.ReflectionTestUtils;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** EPUB 阅读缓存：本地保留原始 zip，资源直接从 zip 按需读取，不再整本解压。 */
class BookEpubCacheServiceTest {

    @TempDir
    Path tempDir;

    @Test
    void readsOpfAndResourcesDirectlyFromZip() throws Exception {
        byte[] epub = sampleEpub();
        FileOperator fileOperator = mock(FileOperator.class);
        when(fileOperator.getFileStream(anyString()))
                .thenAnswer(inv -> new ByteArrayInputStream(epub));
        BookEpubCacheService service = new BookEpubCacheService(fileOperator);
        ReflectionTestUtils.setField(service, "dataDir", tempDir.toString());

        Book book = new Book();
        book.setId("book-1");
        book.setR2Key("book/11111111-2222-3333-4444-555555555555/demo.epub");

        Path dir = service.ensurePrepared(book);
        assertTrue(service.isPrepared(dir));
        assertTrue(Files.isRegularFile(dir.resolve("source.epub")));
        assertFalse(Files.exists(dir.resolve("OEBPS/chapter1.xhtml")), "不应解压整本");

        assertEquals("OEBPS/content.opf", service.resolveOpfPath(dir));

        BookResource chapter = service.openResource(dir, "OEBPS/chapter1.xhtml");
        assertTrue(chapter.mediaType().toString().startsWith("application/xhtml+xml"));
        try (InputStream in = chapter.body().getInputStream()) {
            assertEquals("<html><body>正文</body></html>", new String(in.readAllBytes(), StandardCharsets.UTF_8));
        }
        assertEquals(chapter.length(), chapter.body().contentLength());
    }

    @Test
    void primeFromStreamWritesCacheWithoutObjectStorage() throws Exception {
        FileOperator fileOperator = mock(FileOperator.class);
        BookEpubCacheService service = new BookEpubCacheService(fileOperator);
        ReflectionTestUtils.setField(service, "dataDir", tempDir.toString());

        Book book = new Book();
        book.setId("book-2");
        book.setR2Key("book/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/demo.epub");
        service.primeFromStream(book, new ByteArrayInputStream(sampleEpub()));

        Path dir = service.versionDir(book.getId(), service.versionOf(book));
        assertTrue(service.isPrepared(dir));
        assertEquals("OEBPS/content.opf", service.resolveOpfPath(dir));
    }

    private static byte[] sampleEpub() throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(out)) {
            put(zip, "mimetype", "application/epub+zip");
            put(zip, "META-INF/container.xml", """
                    <?xml version="1.0" encoding="UTF-8"?>
                    <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
                      <rootfiles>
                        <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
                      </rootfiles>
                    </container>
                    """);
            put(zip, "OEBPS/content.opf", """
                    <?xml version="1.0" encoding="UTF-8"?>
                    <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
                      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
                        <dc:title>示例</dc:title>
                      </metadata>
                      <manifest>
                        <item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
                      </manifest>
                      <spine><itemref idref="c1"/></spine>
                    </package>
                    """);
            put(zip, "OEBPS/chapter1.xhtml", "<html><body>正文</body></html>");
        }
        return out.toByteArray();
    }

    private static void put(ZipOutputStream zip, String name, String content) throws Exception {
        zip.putNextEntry(new ZipEntry(name));
        zip.write(content.getBytes(StandardCharsets.UTF_8));
        zip.closeEntry();
    }
}
