package com.jt.workbench.modules.book.controller;

import com.jt.workbench.modules.book.entity.Book;
import com.jt.workbench.modules.book.repo.BookRepository;
import com.jt.workbench.modules.book.service.BookContentProvider;
import com.jt.workbench.modules.book.service.BookContentProviders;
import com.jt.workbench.modules.book.service.BookEpubCacheService;
import com.jt.workbench.modules.book.service.BookEpubService;
import com.jt.workbench.modules.book.service.BookMediaTypes;
import com.jt.workbench.modules.book.service.BookResource;
import com.jt.workbench.modules.book.service.BookXmlSanitizer;
import com.jt.workbench.modules.book.service.DoubanBookService;
import io.github.jiangood.openadmin.framework.perm.HasPermission;
import io.github.jiangood.openadmin.framework.spi.FileOperator;
import io.github.jiangood.openadmin.util.dto.AjaxResult;
import jakarta.servlet.http.HttpServletRequest;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;
import org.springframework.data.web.PageableDefault;
import org.springframework.util.StreamUtils;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.servlet.HandlerMapping;
import org.springframework.web.servlet.mvc.method.annotation.StreamingResponseBody;
import org.springframework.web.util.UriUtils;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;

/**
 * 书架：列表（阅读状态 / 分组 / 关键字过滤）、增删改、EPUB 文件上传、下载与在线阅读。
 * 阅读器（epub.js）经 file/{id} 取整本文件，进度 / 阅读位置按需回写。
 */
@Slf4j
@RestController
@RequestMapping("admin/book")
public class BookController {

    @Autowired
    private BookRepository bookRepository;

    @Autowired
    private BookEpubService bookEpubService;

    @Autowired
    private BookEpubCacheService bookEpubCacheService;

    @Autowired
    private BookContentProviders bookContentProviders;

    @Autowired
    private FileOperator fileOperator;

    @Autowired
    private DoubanBookService doubanBookService;

    private static final HttpClient COVER_PROXY_CLIENT = HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NORMAL)
            .connectTimeout(Duration.ofSeconds(8))
            .build();

    @HasPermission("book:read")
    @PostMapping("page")
    public AjaxResult page(@PageableDefault(sort = "updateTime", direction = Sort.Direction.DESC, size = 24) Pageable pageable,
                           @RequestParam(required = false) String status,
                           @RequestParam(required = false) String category,
                           @RequestParam(required = false) String keyword,
                           @RequestParam(required = false) String order) {
        Sort sort = shelfSort(order);
        Pageable target = sort == null ? pageable
                : org.springframework.data.domain.PageRequest.of(
                        pageable.getPageNumber(), pageable.getPageSize(), sort);
        Page<Book> page = bookRepository.search(blankToNull(keyword), blankToNull(status),
                blankToNull(category), target);
        return new AjaxResult().ok().data(page);
    }

    /** 书架统计：总数与各阅读状态数量，供筛选栏角标展示 */
    @HasPermission("book:read")
    @GetMapping("stats")
    public AjaxResult stats() {
        Map<String, Object> data = new java.util.LinkedHashMap<>();
        data.put("total", bookRepository.count());
        data.put("unread", bookRepository.countByStatus("unread") + bookRepository.countByStatusIsNull());
        data.put("reading", bookRepository.countByStatus("reading"));
        data.put("read", bookRepository.countByStatus("read"));
        return new AjaxResult().ok().data(data);
    }

    @HasPermission("book:read")
    @GetMapping("info/{id}")
    public AjaxResult info(@PathVariable String id) {
        Book item = bookRepository.findById(id).orElse(null);
        return item != null ? new AjaxResult().ok().data(item) : new AjaxResult();
    }

    @HasPermission("book:edit")
    @PostMapping("create")
    public AjaxResult create(@RequestBody Book input) {
        return new AjaxResult().ok().data(bookRepository.save(input));
    }

    @HasPermission("book:edit")
    @PostMapping("update")
    public AjaxResult update(@RequestBody Book input) {
        Book old = bookRepository.findById(input.getId()).orElse(null);
        if (old != null) {
            if (input.getTitle() != null) old.setTitle(input.getTitle());
            if (input.getAuthor() != null) old.setAuthor(input.getAuthor());
            if (input.getIsbn() != null) old.setIsbn(input.getIsbn());
            if (input.getPublisher() != null) old.setPublisher(input.getPublisher());
            if (input.getPubYear() != null) old.setPubYear(input.getPubYear());
            if (input.getCoverUrl() != null) old.setCoverUrl(input.getCoverUrl());
            if (input.getSummary() != null) old.setSummary(input.getSummary());
            if (input.getDoubanId() != null) old.setDoubanId(input.getDoubanId());
            if (input.getDoubanUrl() != null) old.setDoubanUrl(input.getDoubanUrl());
            if (input.getFormat() != null) old.setFormat(input.getFormat());
            if (input.getCategory() != null) old.setCategory(input.getCategory());
            if (input.getRating() != null) old.setRating(input.getRating());
            if (input.getStatus() != null) old.setStatus(input.getStatus());
            if (input.getReadMinutes() != null) old.setReadMinutes(input.getReadMinutes());
            if (input.getProgress() != null) old.setProgress(input.getProgress());
            bookRepository.save(old);
        }
        return new AjaxResult();
    }

    @HasPermission("book:edit")
    @PostMapping("delete")
    public AjaxResult delete(@RequestBody io.github.jiangood.openadmin.util.dto.IdReq req) {
        Book book = bookRepository.findById(req.getId()).orElse(null);
        bookRepository.deleteById(req.getId());
        if (book != null) {
            try {
                bookEpubCacheService.purgeBook(book.getId());
            } catch (Exception ignored) {
            }
            if (book.getR2Key() != null && !book.getR2Key().isBlank()) {
                try {
                    fileOperator.delete(book.getR2Key());
                } catch (Exception ignored) {
                    // 对象删不掉不阻塞书目删除，后续可人工清理
                }
            }
        }
        return new AjaxResult();
    }

    /** 分组（分类）下拉候选 */
    @HasPermission("book:read")
    @GetMapping("categories")
    public AjaxResult categories() {
        return new AjaxResult().ok().data(bookRepository.findCategories());
    }

    /** 同步豆瓣信息（预览）：按书籍 ISBN / 书名从豆瓣检索元数据，返回待确认字段 */
    @HasPermission("book:edit")
    @GetMapping("douban/preview/{id}")
    public AjaxResult doubanPreview(@PathVariable String id) {
        Book book = bookRepository.findById(id).orElse(null);
        if (book == null) return AjaxResult.err("书籍不存在");
        try {
            Map<String, Object> data = doubanBookService.lookup(book);
            // 将豆瓣封面转为本服务代理地址，避免浏览器直连豆瓣图片的防盗链/跨域问题
            Object cover = data.get("coverUrl");
            if (cover instanceof String coverUrl && isAllowedDoubanCoverUrl(coverUrl)) {
                data.put("coverUrl", proxiedCoverUrl(coverUrl));
                data.put("originalCoverUrl", coverUrl);
            }
            return new AjaxResult().ok().data(data);
        } catch (IllegalArgumentException | IllegalStateException e) {
            return AjaxResult.err(e.getMessage());
        } catch (Exception e) {
            return AjaxResult.err("同步豆瓣信息失败：" + (e.getMessage() == null ? "请稍后重试" : e.getMessage()));
        }
    }

    /** 豆瓣封面代理（仅允许 douban 图片域名），用于书架封面展示 */
    @HasPermission("book:read")
    @GetMapping("cover/proxy")
    public ResponseEntity<byte[]> coverProxy(@RequestParam String url) {
        if (!isAllowedDoubanCoverUrl(url)) {
            return ResponseEntity.badRequest().build();
        }
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(12))
                    .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36")
                    .header("Referer", "https://book.douban.com/")
                    .GET()
                    .build();
            HttpResponse<byte[]> resp = COVER_PROXY_CLIENT.send(req, HttpResponse.BodyHandlers.ofByteArray());
            if (resp.statusCode() < 200 || resp.statusCode() >= 300 || resp.body() == null) {
                return ResponseEntity.status(resp.statusCode()).build();
            }
            String ct = resp.headers().firstValue("Content-Type").orElse("image/jpeg");
            return ResponseEntity.ok()
                    .contentType(MediaType.parseMediaType(ct.startsWith("image/") ? ct : "image/jpeg"))
                    .header(HttpHeaders.CACHE_CONTROL, "public, max-age=86400")
                    .body(resp.body());
        } catch (Exception e) {
            return ResponseEntity.status(502).build();
        }
    }

    // ---------- EPUB 文件：上传 / 在线阅读 ----------

    /**
     * EPUB 上传 / 更换文件：直接写对象存储（不建 sys_file 行，避免临时文件清理误删），key 沿用旧约定 book/{uuid}/{filename}。
     * 不传 bookId 时为「直接上传」，自动创建书目并从 EPUB 元数据补全书名/作者等信息。
     */
    @HasPermission("book:edit")
    @PostMapping("upload")
    public AjaxResult upload(@RequestParam(value = "file", required = false) MultipartFile file,
                             @RequestParam(required = false) String bookId) {
        if (file == null || file.isEmpty()) return AjaxResult.err("请选择 EPUB 文件");
        String filename = file.getOriginalFilename() == null ? "book.epub" : file.getOriginalFilename().trim();
        if (!filename.toLowerCase().endsWith(".epub")) return AjaxResult.err("仅支持 EPUB 文件");

        Book book = null;
        if (bookId != null && !bookId.isBlank()) {
            book = bookRepository.findById(bookId).orElse(null);
            if (book == null) return AjaxResult.err("书籍不存在");
        }

        String key = "book/" + UUID.randomUUID() + "/" + URLEncoder.encode(filename, StandardCharsets.UTF_8);
        try (InputStream in = file.getInputStream()) {
            fileOperator.save(key, in);
        } catch (IOException e) {
            return AjaxResult.err("上传失败：" + e.getMessage());
        }

        String oldKey = book == null ? null : book.getR2Key();
        if (book == null) {
            book = new Book();
            book.setTitle(titleFromFilename(filename));
            // 直接上传（未指定书籍）：尝试从 EPUB 元数据读取书名/作者等信息，失败则保留文件名
            try (InputStream metaIn = file.getInputStream()) {
                bookEpubService.fillMetadataFromEpub(book, metaIn);
            } catch (IOException ignored) {
                // 元数据读取失败不阻塞上传
            }
            book.setStatus("unread");
            book.setProgress(0);
        }
        // 换文件后旧阅读位置失效（版本号取自 r2Key，前端据此忽略旧 CFI）
        book.setR2Key(key);
        book.setFilename(filename);
        book.setFmt("epub");
        book.setFormat("epub");
        book.setSize(file.getSize());
        book.setReadCfi(null);
        book.setReadCfiVersion(null);
        Book saved = bookRepository.save(book);

        // 文件版本已变更，旧缓存失效
        try {
            bookEpubCacheService.purgeBook(saved.getId());
        } catch (Exception ignored) {
        }
        // 上传的本地文件还在，顺手写入阅读缓存，首次打开免去再从对象存储下载整本
        try (InputStream cachedIn = file.getInputStream()) {
            bookEpubCacheService.primeFromStream(saved, cachedIn);
        } catch (Exception e) {
            log.warn("上传后预热 EPUB 缓存失败 bookId={}：{}", saved.getId(), e.getMessage());
        }
        if (oldKey != null && !oldKey.isBlank() && !oldKey.equals(key)) {
            try {
                fileOperator.delete(oldKey);
            } catch (Exception ignored) {
                // 旧对象删不掉不影响新文件阅读
            }
        }
        return new AjaxResult().ok("已上传").data(saved);
    }

    /** 阅读器取整本 EPUB（流式，按 size 下发 Content-Length 供前端显示下载进度） */
    @HasPermission("book:read")
    @GetMapping("file/{id}")
    public ResponseEntity<StreamingResponseBody> file(@PathVariable String id) {
        Book book = bookRepository.findById(id).orElse(null);
        if (book == null || book.getR2Key() == null || book.getR2Key().isBlank()) {
            return ResponseEntity.notFound().build();
        }
        String key = book.getR2Key();
        String filename = book.getFilename() == null || book.getFilename().isBlank()
                ? id + ".epub" : book.getFilename();
        MediaType type = filename.toLowerCase().endsWith(".epub")
                ? MediaType.parseMediaType("application/epub+zip")
                : MediaType.APPLICATION_OCTET_STREAM;

        ResponseEntity.BodyBuilder builder = ResponseEntity.ok()
                .contentType(type)
                .header(HttpHeaders.CONTENT_DISPOSITION,
                        ContentDisposition.inline().filename(filename, StandardCharsets.UTF_8).build().toString())
                .header(HttpHeaders.CACHE_CONTROL, "private, max-age=86400");
        if (book.getSize() != null && book.getSize() > 0) {
            builder.contentLength(book.getSize());
        }
        return builder.body(out -> {
            try (InputStream in = fileOperator.getFileStream(key)) {
                in.transferTo(out);
            }
        });
    }

    /**
     * 下载整本 EPUB（附件响应）：浏览器直接保存，App 端由 DownloadListener 接管。
     * 与阅读器的 {@code file/{id}} 分开，避免 inline 响应被当作文本打开。
     * 默认优先 302 到对象存储预签名直链（大文件不经应用转发，避免网关超时）；
     * {@code local=true} 或直链不可用时，回退到阅读时缓存的本地原始文件。
     */
    @HasPermission("book:read")
    @GetMapping("download/{id}")
    public ResponseEntity<StreamingResponseBody> download(@PathVariable String id,
                                                          @RequestParam(required = false) Boolean local) {
        Book book = bookRepository.findById(id).orElse(null);
        if (book == null || book.getR2Key() == null || book.getR2Key().isBlank()) {
            return ResponseEntity.notFound().build();
        }
        String key = book.getR2Key();
        String filename = downloadFilename(book);
        if (Boolean.TRUE.equals(local)) {
            ResponseEntity<StreamingResponseBody> cached = localSourceResponse(book, filename);
            if (cached != null) return cached;
        }
        try {
            if (fileOperator.supportsPresignedGet()) {
                String url = fileOperator.presignGetUrl(key, Duration.ofMinutes(10));
                if (url != null && !url.isBlank()) {
                    return ResponseEntity.status(HttpStatus.FOUND)
                            .header(HttpHeaders.CONTENT_DISPOSITION,
                                    ContentDisposition.attachment().filename(filename, StandardCharsets.UTF_8).build().toString())
                            .location(URI.create(url))
                            .build();
                }
            }
        } catch (Exception e) {
            log.warn("生成预签名下载地址失败，回退流式下载：{}", e.getMessage());
        }
        ResponseEntity<StreamingResponseBody> cached = localSourceResponse(book, filename);
        if (cached != null) return cached;
        ResponseEntity.BodyBuilder builder = ResponseEntity.ok()
                .contentType(MediaType.parseMediaType("application/epub+zip"))
                .header(HttpHeaders.CONTENT_DISPOSITION,
                        ContentDisposition.attachment()
                                .filename(filename, StandardCharsets.UTF_8)
                                .build().toString());
        if (book.getSize() != null && book.getSize() > 0) {
            builder.contentLength(book.getSize());
        }
        return builder.body(out -> {
            try (InputStream in = fileOperator.getFileStream(key)) {
                in.transferTo(out);
            }
        });
    }

    /** 阅读解包时缓存的原始 EPUB；不存在或不可读时返回 null，由调用方回退 */
    private ResponseEntity<StreamingResponseBody> localSourceResponse(Book book, String filename) {
        Path source = bookEpubCacheService.sourceFile(book);
        if (source == null) return null;
        try {
            if (!Files.isRegularFile(source)) return null;
            long size = Files.size(source);
            ResponseEntity.BodyBuilder builder = ResponseEntity.ok()
                    .contentType(MediaType.parseMediaType("application/epub+zip"))
                    .header(HttpHeaders.CONTENT_DISPOSITION,
                            ContentDisposition.attachment().filename(filename, StandardCharsets.UTF_8).build().toString());
            if (size > 0) builder.contentLength(size);
            Path localFile = source;
            return builder.body(out -> {
                try (InputStream in = Files.newInputStream(localFile)) {
                    in.transferTo(out);
                }
            });
        } catch (IOException e) {
            return null;
        }
    }

    // ---------- 在线阅读：解包缓存 + 按需取资源 ----------

    /**
     * 准备阅读：确保 EPUB 已解包到本地缓存，返回 OPF 相对路径与版本号。
     * 前端据此以 unpacked 方式按需加载章节/资源，避免整本下载。
     */
    @HasPermission("book:read")
    @GetMapping("open/{id}")
    public AjaxResult open(@PathVariable String id) {
        Book book = bookRepository.findById(id).orElse(null);
        if (book == null) return AjaxResult.err("书籍不存在");
        BookContentProvider provider = bookContentProviders.find(book).orElse(null);
        if (provider == null) {
            return AjaxResult.err("这本书还没有上传 EPUB 文件，回书架点「上传」后即可阅读。");
        }
        try {
            String version = provider.version(book);
            String opfPath = provider.opfPath(book, version);
            Map<String, Object> data = new java.util.LinkedHashMap<>();
            data.put("version", version);
            data.put("opfPath", opfPath);
            data.put("editable", provider.editable());
            return new AjaxResult().ok().data(data);
        } catch (IllegalArgumentException e) {
            return AjaxResult.err(e.getMessage());
        } catch (Exception e) {
            return AjaxResult.err("打开失败：" + (e.getMessage() == null ? "未知错误" : e.getMessage()));
        }
    }

    /** 读取解包缓存中的单个资源（章节/图片/CSS/字体等），按需下发 */
    @HasPermission("book:read")
    @GetMapping("resource/{id}/{version}/**")
    public ResponseEntity<?> resource(@PathVariable String id,
                                      @PathVariable String version,
                                      HttpServletRequest request) {
        String attr = (String) request.getAttribute(HandlerMapping.PATH_WITHIN_HANDLER_MAPPING_ATTRIBUTE);
        String marker = "/resource/" + id + "/" + version + "/";
        String rel = null;
        if (attr != null) {
            int idx = attr.indexOf(marker);
            if (idx >= 0) rel = attr.substring(idx + marker.length());
        }
        if (rel == null || rel.isBlank()) {
            return ResponseEntity.badRequest().build();
        }
        rel = UriUtils.decode(rel, StandardCharsets.UTF_8);

        Book book = bookRepository.findById(id).orElse(null);
        BookContentProvider provider = bookContentProviders.find(book).orElse(null);
        if (provider == null) {
            return ResponseEntity.notFound().build();
        }
        try {
            BookResource resource = provider.open(book, version, rel);
            ResponseEntity.BodyBuilder builder = ResponseEntity.ok()
                    .contentType(resource.mediaType())
                    .header(HttpHeaders.CACHE_CONTROL, resource.immutable()
                            ? "private, max-age=31536000, immutable"
                            : "private, max-age=60");
            // 章节等 XML 资源里若混入 0x00 等控制字符，浏览器按 XML 解析会整章报错，下发前清掉
            if (BookMediaTypes.isXmlMarkup(resource.mediaType())) {
                byte[] payload;
                try (InputStream in = resource.body().getInputStream()) {
                    payload = BookXmlSanitizer.sanitize(StreamUtils.copyToByteArray(in));
                }
                return builder.contentLength(payload.length).body(payload);
            }
            if (resource.length() >= 0) {
                builder.contentLength(resource.length());
            }
            return builder.body(resource.body());
        } catch (BookEpubCacheService.NoSuchFileExceptionSafe e) {
            return ResponseEntity.notFound().build();
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().build();
        } catch (Exception e) {
            return ResponseEntity.status(500).build();
        }
    }

    // ---------- 阅读状态回写（不打乱书架 updateTime 排序） ----------

    /** 打开阅读器：刷新最近阅读时间，待读 → 阅读中 */
    @HasPermission("book:read")
    @PostMapping("reading/{id}")
    public AjaxResult reading(@PathVariable String id) {
        bookRepository.markReading(id, System.currentTimeMillis());
        return new AjaxResult();
    }

    /** 阅读进度 0–100（翻页 / 滚动时前端节流上报） */
    @HasPermission("book:read")
    @PostMapping("progress/{id}")
    public AjaxResult progress(@PathVariable String id, @RequestBody Map<String, Object> body) {
        Integer pct = normalizeProgress(body == null ? null : body.get("progress"));
        if (pct == null) return AjaxResult.err("进度无效");
        bookRepository.updateProgress(id, pct, System.currentTimeMillis());
        return new AjaxResult();
    }

    /** EPUB 精确阅读位置（CFI）云端保存：可同时原子回写进度，version = 当前文件的版本号 */
    @HasPermission("book:read")
    @PostMapping("position/{id}")
    public AjaxResult position(@PathVariable String id, @RequestBody Map<String, Object> body) {
        String cfi = body == null || body.get("cfi") == null ? null : String.valueOf(body.get("cfi")).trim();
        if (cfi == null || cfi.isBlank()) return AjaxResult.err("阅读位置无效");
        if (cfi.length() > 4000) cfi = cfi.substring(0, 4000);
        String version = body.get("version") == null ? null : String.valueOf(body.get("version")).trim();
        String chapter = body.get("chapter") == null ? null : String.valueOf(body.get("chapter")).trim();
        if (chapter != null && chapter.length() > 1024) chapter = chapter.substring(0, 1024);
        Integer progress = normalizeProgress(body == null ? null : body.get("progress"));
        if (progress == null) return AjaxResult.err("进度无效");
        bookRepository.updateReadingPosition(id, cfi, version, chapter, progress, System.currentTimeMillis());
        return new AjaxResult();
    }

    /** 删除当前内容页（spine 文档），用于移除广告页；会修改 EPUB 并清空阅读位置/进度 */
    @HasPermission("book:edit")
    @PostMapping("removeSection/{id}")
    public AjaxResult removeSection(@PathVariable String id, @RequestBody(required = false) Map<String, Object> body) {
        Book book = bookRepository.findById(id).orElse(null);
        BookContentProvider provider = bookContentProviders.find(book).orElse(null);
        if (provider == null || !provider.editable()) {
            return AjaxResult.err("这本书不支持删除章节");
        }
        String href = body == null || body.get("href") == null ? null : String.valueOf(body.get("href")).trim();
        Integer index = parseInteger(body == null ? null : body.get("index"));
        try {
            Book saved = bookEpubService.removeSection(id, href, index);
            return new AjaxResult().ok("已删除当前页").data(saved);
        } catch (IllegalArgumentException e) {
            return AjaxResult.err(e.getMessage());
        } catch (Exception e) {
            return AjaxResult.err("删除失败：" + (e.getMessage() == null ? "未知错误" : e.getMessage()));
        }
    }

    private static String blankToNull(String v) {
        return v == null || v.isBlank() ? null : v.trim();
    }

    /** 书架排序白名单：recent 最近更新 / lastRead 最近阅读 / title 书名 / rating 评分 */
    private static Sort shelfSort(String order) {
        if (order == null || order.isBlank()) return null;
        return switch (order.trim()) {
            case "recent" -> Sort.by(Sort.Direction.DESC, "updateTime");
            case "lastRead" -> Sort.by(Sort.Direction.DESC, "lastReadAt");
            case "title" -> Sort.by(Sort.Direction.ASC, "title");
            case "rating" -> Sort.by(Sort.Direction.DESC, "rating");
            default -> null;
        };
    }

    /** 进度：0–100 的整数，非法值返回 null */
    private static Integer normalizeProgress(Object value) {
        if (value == null) return null;
        try {
            double n = Double.parseDouble(String.valueOf(value));
            if (Double.isNaN(n) || Double.isInfinite(n)) return null;
            return (int) Math.max(0, Math.min(100, Math.round(n)));
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static Integer parseInteger(Object value) {
        if (value == null) return null;
        try {
            return Integer.parseInt(String.valueOf(value));
        } catch (NumberFormatException e) {
            return null;
        }
    }

    /** 书名：文件名里的《书名》优先（下载来的文件常带站点前缀），否则去掉扩展名 */
    private static String titleFromFilename(String filename) {
        java.util.regex.Matcher inner = java.util.regex.Pattern.compile("《([^》]+)》").matcher(filename);
        if (inner.find() && !inner.group(1).isBlank()) return inner.group(1).trim();
        String base = filename.replaceFirst("\\.[^.]+$", "").trim();
        return base.isBlank() ? filename : base;
    }

    /** 下载文件名：原始文件名优先；缺失时用书名补 .epub，并去掉路径分隔符等非法字符 */
    static String downloadFilename(Book book) {
        String name = sanitizeFilename(book == null ? null : book.getFilename());
        if (!name.isBlank()) {
            return name.toLowerCase(java.util.Locale.ROOT).endsWith(".epub") ? name : name + ".epub";
        }
        String title = sanitizeFilename(book == null ? null : book.getTitle());
        if (title.isBlank() && book != null) title = sanitizeFilename(book.getId());
        return (title.isBlank() ? "book" : title) + ".epub";
    }

    /** 去掉路径分隔符与控制字符，避免下载头注入或 App 端保存失败 */
    private static String sanitizeFilename(String name) {
        if (name == null) return "";
        return name.replace('\\', '_').replace('/', '_')
                .replaceAll("[\\p{Cntrl}\"<>|:*?]", "_")
                .trim();
    }

    private static boolean isAllowedDoubanCoverUrl(String url) {
        if (url == null || url.isBlank()) return false;
        String u = url.trim().toLowerCase(java.util.Locale.ROOT);
        if (!(u.startsWith("http://") || u.startsWith("https://"))) return false;
        try {
            String host = URI.create(url).getHost();
            if (host == null) return false;
            String h = host.toLowerCase(java.util.Locale.ROOT);
            return h.equals("douban.com") || h.endsWith(".douban.com")
                    || h.equals("doubanio.com") || h.endsWith(".doubanio.com");
        } catch (Exception e) {
            return false;
        }
    }

    private static String proxiedCoverUrl(String coverUrl) {
        return "/admin/book/cover/proxy?url=" + URLEncoder.encode(coverUrl, StandardCharsets.UTF_8);
    }

}
