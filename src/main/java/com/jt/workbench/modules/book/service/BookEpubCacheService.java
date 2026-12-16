package com.jt.workbench.modules.book.service;

import com.jt.workbench.modules.book.entity.Book;
import io.github.jiangood.openadmin.framework.spi.FileOperator;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.AbstractResource;
import org.springframework.stereotype.Service;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

import javax.xml.parsers.DocumentBuilderFactory;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.*;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipException;

/**
 * EPUB 本地缓存：按 书籍ID+文件版本 在本地磁盘保留原始 EPUB 文件，
 * 阅读器按需从 zip 中直接读取 OPF/章节/图片/CSS 等资源，避免每次打开都从对象存储下载整本，
 * 也避免首次打开时等待整本解压。
 * <p>
 * 缓存目录：${DATA_DIR}/book_cache/{bookId}/{version}/
 * 未设置 DATA_DIR 环境变量时使用 open-admin 的 {@code sys.data-dir}（默认 /data）。
 * version 与前端 fileVersion/book.readCfiVersion 保持一致（优先取 r2Key 中的 uuid）。
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class BookEpubCacheService {

    private static final Pattern VERSION_UUID = Pattern.compile(
            "book/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/");

    private static final String READY_MARKER = ".ready";
    private static final String SOURCE_FILE = "source.epub";

    private final FileOperator fileOperator;

    private final ConcurrentHashMap<String, ReentrantLock> locks = new ConcurrentHashMap<>();

    @Value("${sys.data-dir:}")
    private String dataDir;

    /** 计算文件版本号（与前端 fileVersion 保持一致） */
    public String versionOf(Book book) {
        if (book == null) return "unknown";
        String key = book.getR2Key() == null ? "" : book.getR2Key();
        Matcher m = VERSION_UUID.matcher(key);
        if (m.find()) return m.group(1);
        if (!key.isBlank()) return key;
        return "book-" + (book.getId() == null ? "" : book.getId()) + "-" + (book.getSize() == null ? 0 : book.getSize());
    }

    public Path cacheRoot() {
        String raw = System.getenv("DATA_DIR");
        if (raw == null || raw.isBlank()) raw = dataDir;
        String base = (raw == null || raw.isBlank()) ? "data" : raw.trim();
        return Path.of(base, "book_cache").toAbsolutePath().normalize();
    }

    public Path versionDir(String bookId, String version) {
        return cacheRoot().resolve(safeSegment(bookId)).resolve(safeSegment(version));
    }

    /** 原始 EPUB 缓存文件：阅读时保留，整本下载与资源读取都直接使用 */
    public Path sourceFile(Book book) {
        if (book == null || book.getId() == null || book.getR2Key() == null || book.getR2Key().isBlank()) {
            return null;
        }
        return versionDir(book.getId(), versionOf(book)).resolve(SOURCE_FILE);
    }

    public boolean isPrepared(Path dir) {
        return dir != null
                && Files.isRegularFile(dir.resolve(READY_MARKER))
                && Files.isRegularFile(dir.resolve(SOURCE_FILE));
    }

    /**
     * 确保指定版本的 EPUB 已缓存到本地，返回缓存目录。
     * 首次会从对象存储下载整本；同版本并发请求只下载一次。
     */
    public Path ensurePrepared(Book book) {
        String bookId = book.getId();
        String version = versionOf(book);
        if (book.getR2Key() == null || book.getR2Key().isBlank()) {
            throw new IllegalArgumentException("这本书还没有 EPUB 文件");
        }

        Path dir = versionDir(bookId, version);
        if (isPrepared(dir)) {
            return dir;
        }

        String lockKey = bookId + "\n" + version;
        ReentrantLock lock = locks.computeIfAbsent(lockKey, k -> new ReentrantLock());
        lock.lock();
        try {
            if (isPrepared(dir)) {
                return dir;
            }
            try (InputStream in = fileOperator.getFileStream(book.getR2Key())) {
                prepareFromStream(book, dir, in, false);
            }
            return dir;
        } catch (IllegalArgumentException | IllegalStateException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("准备 EPUB 阅读缓存失败：" + rootMessage(e), e);
        } finally {
            lock.unlock();
            locks.remove(lockKey, lock);
        }
    }

    /**
     * 用本地上传的文件流直接预热缓存（上传时文件已在本地，不必等首次阅读再从对象存储下载）。
     * 不关闭传入的流，由调用方负责关闭；失败时抛出 IllegalStateException。
     */
    public void primeFromStream(Book book, InputStream in) {
        if (book == null || in == null || book.getId() == null
                || book.getR2Key() == null || book.getR2Key().isBlank()) {
            return;
        }
        String version = versionOf(book);
        Path dir = versionDir(book.getId(), version);
        if (isPrepared(dir)) {
            return;
        }
        String lockKey = book.getId() + "\n" + version;
        ReentrantLock lock = locks.computeIfAbsent(lockKey, k -> new ReentrantLock());
        lock.lock();
        try {
            if (isPrepared(dir)) {
                return;
            }
            prepareFromStream(book, dir, in, true);
        } catch (IllegalArgumentException | IllegalStateException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("预热 EPUB 阅读缓存失败：" + rootMessage(e), e);
        } finally {
            lock.unlock();
            locks.remove(lockKey, lock);
        }
    }

    /** 解析 container.xml，返回 OPF 在 EPUB 内的相对路径 */
    public String resolveOpfPath(Path versionDir) {
        Path zipFile = versionDir.resolve(SOURCE_FILE);
        if (!Files.isRegularFile(zipFile)) {
            throw new IllegalStateException("EPUB 缓存缺少源文件");
        }
        try (ZipFile zip = new ZipFile(zipFile.toFile())) {
            ZipEntry container = findEntry(zip, "META-INF/container.xml");
            if (container == null) {
                throw new IllegalStateException("EPUB 缺少 META-INF/container.xml");
            }
            Document doc;
            try (InputStream in = zip.getInputStream(container)) {
                doc = parseXml(in);
            }
            NodeList roots = doc.getElementsByTagName("rootfile");
            if (roots.getLength() == 0) {
                roots = doc.getElementsByTagNameNS("*", "rootfile");
            }
            for (int i = 0; i < roots.getLength(); i++) {
                Element el = (Element) roots.item(i);
                String fullPath = el.getAttribute("full-path");
                if (fullPath != null && !fullPath.isBlank()) {
                    String normalized = normalizeZipPath(fullPath);
                    if (normalized != null && findEntry(zip, normalized) != null) {
                        return normalized;
                    }
                }
            }
        } catch (IllegalArgumentException | IllegalStateException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("解析 container.xml 失败：" + rootMessage(e), e);
        }
        throw new IllegalStateException("EPUB 未声明有效的 OPF 路径");
    }

    /** 从缓存 EPUB 中读取单个资源（不落盘解压），不存在时抛出 {@link NoSuchFileExceptionSafe} */
    public BookResource openResource(Path versionDir, String relativePath) throws IOException {
        Path zipFile = versionDir.resolve(SOURCE_FILE);
        if (!Files.isRegularFile(zipFile)) {
            throw new NoSuchFileExceptionSafe(relativePath);
        }
        try (ZipFile zip = new ZipFile(zipFile.toFile())) {
            ZipEntry entry = findEntry(zip, relativePath);
            if (entry == null) {
                throw new NoSuchFileExceptionSafe(relativePath);
            }
            String name = entry.getName();
            long size = entry.getSize();
            return new BookResource(new ZipEntryResource(zipFile, name, size),
                    BookMediaTypes.detect(name), size, true);
        } catch (ZipException e) {
            throw new IOException("EPUB 缓存损坏：" + rootMessage(e), e);
        }
    }

    /** 删除某本书的全部缓存（所有版本） */
    public void purgeBook(String bookId) {
        if (bookId == null || bookId.isBlank()) return;
        deleteRecursively(cacheRoot().resolve(safeSegment(bookId)));
    }

    /** 删除某本书指定版本的缓存 */
    public void purgeVersion(String bookId, String version) {
        if (bookId == null || version == null) return;
        deleteRecursively(versionDir(bookId, version));
    }

    private void prepareFromStream(Book book, Path dir, InputStream in, boolean fromUpload) throws IOException {
        log.info("{} EPUB 缓存 bookId={} version={} key={}",
                fromUpload ? "预热" : "下载", book.getId(), versionOf(book), book.getR2Key());
        Path tmpDir = null;
        try {
            Files.createDirectories(dir.getParent());
            tmpDir = dir.getParent().resolve(dir.getFileName().toString() + ".tmp-" + System.nanoTime());
            Files.createDirectories(tmpDir);
            Path tmpZip = tmpDir.resolve(SOURCE_FILE);
            Files.copy(in, tmpZip, StandardCopyOption.REPLACE_EXISTING);
            // 提前校验 container.xml / OPF，避免把损坏文件标记为可用
            resolveOpfPath(tmpDir);
            Files.writeString(tmpDir.resolve(READY_MARKER), "1",
                    StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);

            // 清理可能的残留半成品目录，再原子就位
            if (Files.exists(dir)) {
                deleteRecursively(dir);
            }
            try {
                Files.move(tmpDir, dir, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmpDir, dir);
            }
            log.info("EPUB 缓存就绪 bookId={} version={} dir={}", book.getId(), versionOf(book), dir);
        } catch (Exception e) {
            if (tmpDir != null) deleteRecursively(tmpDir);
            if (e instanceof IOException io) throw io;
            if (e instanceof IllegalArgumentException iae) throw iae;
            if (e instanceof IllegalStateException ise) throw ise;
            throw new IOException(rootMessage(e), e);
        }
    }

    private static Document parseXml(InputStream in) throws Exception {
        DocumentBuilderFactory f = DocumentBuilderFactory.newInstance();
        // 禁用外部实体，避免 XXE
        f.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
        f.setFeature("http://xml.org/sax/features/external-general-entities", false);
        f.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
        f.setExpandEntityReferences(false);
        return f.newDocumentBuilder().parse(in);
    }

    /** 在 zip 中定位条目：兼容路径分隔符、前导斜杠与 ./ 前缀 */
    private static ZipEntry findEntry(ZipFile zip, String relativePath) {
        String normalized = normalizeZipPath(relativePath);
        if (normalized == null) return null;
        ZipEntry direct = zip.getEntry(normalized);
        if (direct != null && !direct.isDirectory()) return direct;
        Enumeration<? extends ZipEntry> entries = zip.entries();
        while (entries.hasMoreElements()) {
            ZipEntry entry = entries.nextElement();
            if (entry.isDirectory()) continue;
            if (normalized.equals(normalizeZipPath(entry.getName()))) return entry;
        }
        return null;
    }

    private static String normalizeZipPath(String path) {
        if (path == null) return null;
        String p = path.replace('\\', '/').trim();
        while (p.startsWith("/")) p = p.substring(1);
        if (p.isEmpty()) return null;
        StringBuilder out = new StringBuilder(p.length());
        for (String part : p.split("/")) {
            if (part.isEmpty() || ".".equals(part)) continue;
            if ("..".equals(part)) return null;
            if (out.length() > 0) out.append('/');
            out.append(part);
        }
        return out.length() == 0 ? null : out.toString();
    }

    private static String safeSegment(String s) {
        if (s == null || s.isBlank()) return "_";
        // 版本/bookId 只应包含安全字符；做一次防御性过滤避免路径穿越
        if (s.contains("..") || s.contains("/") || s.contains("\\")) {
            return Integer.toHexString(s.hashCode());
        }
        return s;
    }

    private static String rootMessage(Throwable e) {
        Throwable t = e;
        while (t.getCause() != null && t.getCause() != t) t = t.getCause();
        String msg = t.getMessage();
        return (msg == null || msg.isBlank()) ? e.getClass().getSimpleName() : msg;
    }

    private static void deleteRecursively(Path path) {
        if (path == null || !Files.exists(path)) return;
        try (Stream<Path> walk = Files.walk(path)) {
            walk.sorted(Comparator.reverseOrder()).forEach(p -> {
                try {
                    Files.deleteIfExists(p);
                } catch (Exception ignored) {
                }
            });
        } catch (Exception ignored) {
        }
    }

    /** 直接读取 zip 条目，关闭流时一并关闭 ZipFile */
    private static final class ZipEntryResource extends AbstractResource {

        private final Path zipFile;
        private final String entryName;
        private final long size;

        private ZipEntryResource(Path zipFile, String entryName, long size) {
            this.zipFile = zipFile;
            this.entryName = entryName;
            this.size = size;
        }

        @Override
        public InputStream getInputStream() throws IOException {
            ZipFile zip = new ZipFile(zipFile.toFile());
            try {
                ZipEntry entry = zip.getEntry(entryName);
                if (entry == null) throw new NoSuchFileExceptionSafe(entryName);
                InputStream in = zip.getInputStream(entry);
                return new FilterInputStream(in) {
                    private boolean closed;

                    @Override
                    public void close() throws IOException {
                        if (closed) return;
                        closed = true;
                        try {
                            super.close();
                        } finally {
                            zip.close();
                        }
                    }
                };
            } catch (IOException | RuntimeException e) {
                zip.close();
                throw e;
            }
        }

        @Override
        public long contentLength() {
            return size;
        }

        @Override
        public boolean exists() {
            return Files.isRegularFile(zipFile);
        }

        @Override
        public String getDescription() {
            return "EPUB zip entry [" + entryName + "] in " + zipFile;
        }
    }

    /** 资源不存在时抛出，便于 controller 映射 404 */
    public static class NoSuchFileExceptionSafe extends RuntimeException {
        public NoSuchFileExceptionSafe(String path) {
            super(path);
        }
    }
}
