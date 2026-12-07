package com.jt.workbench.modules.zsxq.service;

import com.jt.workbench.modules.book.entity.Book;
import com.jt.workbench.modules.book.service.BookContentProvider;
import com.jt.workbench.modules.book.service.BookResource;
import com.jt.workbench.modules.book.service.BookResourceNotFoundException;
import com.jt.workbench.modules.zsxq.dto.ZsxqTocItem;
import com.jt.workbench.modules.zsxq.entity.ZsxqColumn;
import com.jt.workbench.modules.zsxq.entity.ZsxqGroup;
import com.jt.workbench.modules.zsxq.entity.ZsxqTopic;
import com.jt.workbench.modules.zsxq.repo.ZsxqColumnRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqGroupRepository;
import com.jt.workbench.modules.zsxq.repo.ZsxqTopicRepository;
import lombok.RequiredArgsConstructor;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import org.jsoup.nodes.Entities;
import org.jsoup.safety.Cleaner;
import org.jsoup.safety.Safelist;
import org.springframework.core.annotation.Order;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.List;

/**
 * 知识星球专栏的虚拟 EPUB：不生成真实文件，阅读器按标准 EPUB 结构请求时现组装 OPF、目录与章节。
 *
 * <p>章节文件名使用本地 {@code zsxq_topic.id}，内容变化只影响对应章节；版本号由篇数与最近更新时间决定，
 * 因此可以放心使用长期缓存。正文经过 jsoup 白名单清洗，图片改写为站内代理的相对路径。</p>
 */
@Component
@Order(10)
@RequiredArgsConstructor
public class ZsxqColumnContentProvider implements BookContentProvider {

    private static final String OPF_PATH = "OEBPS/content.opf";
    private static final String CONTAINER_PATH = "META-INF/container.xml";
    private static final String NAV_PATH = "OEBPS/nav.xhtml";
    private static final String CSS_PATH = "OEBPS/style.css";
    private static final String CHAPTER_PREFIX = "OEBPS/ch-";
    private static final String CHAPTER_SUFFIX = ".xhtml";
    private static final String EMPTY_CHAPTER_PATH = "OEBPS/ch-empty.xhtml";

    /** 从 OEBPS/ch-x.xhtml 回到 /admin 的相对路径（保留上下文路径） */
    private static final String IMAGE_REL = "../../../../../admin/zsxq/image";

    private static final MediaType XHTML = MediaType.parseMediaType("application/xhtml+xml");
    private static final MediaType OPF = MediaType.parseMediaType("application/oebps-package+xml");
    private static final MediaType XML = MediaType.parseMediaType("application/xml");
    private static final MediaType CSS = MediaType.parseMediaType("text/css");

    private static final Safelist SAFELIST = Safelist.relaxed()
            .addTags("figure", "figcaption", "hr", "s", "del", "ins")
            .addAttributes("a", "target", "rel")
            .addAttributes("img", "alt", "width", "height");

    private final ZsxqColumnRepository columnRepository;
    private final ZsxqGroupRepository groupRepository;
    private final ZsxqTopicRepository topicRepository;

    @Override
    public String name() {
        return "zsxq-column";
    }

    @Override
    public boolean supports(Book book) {
        return book != null
                && ZsxqVirtualBookService.SOURCE_COLUMN.equals(book.getSourceType())
                && book.getSourceRef() != null
                && !book.getSourceRef().isBlank();
    }

    @Override
    public String version(Book book) {
        String columnId = book.getSourceRef();
        long count = topicRepository.countColumnTopics(columnId);
        LocalDateTime max = topicRepository.maxColumnUpdateTime(columnId);
        long stamp = max == null ? 0 : max.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
        return "c" + count + "-" + stamp;
    }

    @Override
    public String opfPath(Book book, String version) {
        return OPF_PATH;
    }

    @Override
    public boolean positionVersionBound() {
        return false;
    }

    @Override
    public BookResource open(Book book, String version, String path) {
        String clean = normalize(path);
        ZsxqColumn column = columnRepository.findByColumnId(book.getSourceRef()).orElse(null);
        if (column == null || Boolean.FALSE.equals(column.getVisible())) {
            throw new BookResourceNotFoundException(clean);
        }

        if (CONTAINER_PATH.equals(clean)) return resource(containerXml(), XML);
        if (OPF_PATH.equals(clean)) return resource(buildOpf(column), OPF);
        if (NAV_PATH.equals(clean)) return resource(buildNav(column), XHTML);
        if (CSS_PATH.equals(clean)) return resource(styleCss(), CSS);
        if (EMPTY_CHAPTER_PATH.equals(clean)) return resource(buildEmptyChapter(), XHTML);

        if (clean.startsWith(CHAPTER_PREFIX) && clean.endsWith(CHAPTER_SUFFIX)) {
            String topicId = clean.substring(CHAPTER_PREFIX.length(), clean.length() - CHAPTER_SUFFIX.length());
            if (topicId.isBlank() || topicId.contains("/") || topicId.contains("..")) {
                throw new BookResourceNotFoundException(clean);
            }
            ZsxqTopic topic = topicRepository.findById(topicId).orElse(null);
            if (topic == null || Boolean.FALSE.equals(topic.getVisible())
                    || !column.getColumnId().equals(topic.getColumnId())) {
                throw new BookResourceNotFoundException(clean);
            }
            return resource(buildChapter(topic), XHTML);
        }
        throw new BookResourceNotFoundException(clean);
    }

    // ---------- 组装 EPUB 结构 ----------

    private String buildOpf(ZsxqColumn column) {
        List<ZsxqTocItem> toc = topicRepository.findColumnToc(column.getColumnId());
        String groupName = column.getGroupId() == null ? "" : groupRepository.findById(column.getGroupId())
                .map(ZsxqGroup::getName).orElse("");

        StringBuilder manifest = new StringBuilder();
        StringBuilder spine = new StringBuilder();
        for (ZsxqTocItem item : toc) {
            String id = chapterId(item);
            manifest.append("    <item id=\"").append(id).append("\" href=\"").append(id)
                    .append(CHAPTER_SUFFIX).append("\" media-type=\"application/xhtml+xml\"/>\n");
            spine.append("    <itemref idref=\"").append(id).append("\"/>\n");
        }
        if (toc.isEmpty()) {
            // 空专栏也给一个占位章节，避免生成没有 spine 的无效 EPUB
            manifest.append("    <item id=\"ch-empty\" href=\"ch-empty.xhtml\" "
                    + "media-type=\"application/xhtml+xml\"/>\n");
            spine.append("    <itemref idref=\"ch-empty\"/>\n");
        }

        return "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
                + "<package xmlns=\"http://www.idpf.org/2007/opf\" version=\"3.0\" unique-identifier=\"bookid\" xml:lang=\"zh-CN\">\n"
                + "  <metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\n"
                + "    <dc:identifier id=\"bookid\">urn:zsxq:column:" + esc(column.getColumnId()) + "</dc:identifier>\n"
                + "    <dc:title>" + esc(column.getName() == null ? column.getColumnId() : column.getName()) + "</dc:title>\n"
                + "    <dc:language>zh-CN</dc:language>\n"
                + (groupName.isBlank() ? "" : "    <dc:creator>" + esc(groupName) + "</dc:creator>\n")
                + "    <meta property=\"dcterms:modified\">"
                + DateTimeFormatter.ISO_INSTANT.format(Instant.now()) + "</meta>\n"
                + "  </metadata>\n"
                + "  <manifest>\n"
                + "    <item id=\"nav\" href=\"nav.xhtml\" media-type=\"application/xhtml+xml\" properties=\"nav\"/>\n"
                + "    <item id=\"css\" href=\"style.css\" media-type=\"text/css\"/>\n"
                + manifest
                + "  </manifest>\n"
                + "  <spine>\n"
                + spine
                + "  </spine>\n"
                + "</package>\n";
    }

    private String buildNav(ZsxqColumn column) {
        List<ZsxqTocItem> toc = topicRepository.findColumnToc(column.getColumnId());
        StringBuilder items = new StringBuilder();
        int index = 1;
        for (ZsxqTocItem item : toc) {
            items.append("      <li><a href=\"").append(chapterId(item)).append(CHAPTER_SUFFIX).append("\">")
                    .append(esc(titleOf(item, index))).append("</a></li>\n");
            index++;
        }
        if (toc.isEmpty()) {
            items.append("      <li><a href=\"ch-empty.xhtml\">暂无文章</a></li>\n");
        }
        return "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
                + "<!DOCTYPE html>\n"
                + "<html xmlns=\"http://www.w3.org/1999/xhtml\" xmlns:epub=\"http://www.idpf.org/2007/ops\" "
                + "xml:lang=\"zh-CN\" lang=\"zh-CN\">\n"
                + "<head>\n<meta charset=\"utf-8\"/>\n<title>目录</title>\n"
                + "<link rel=\"stylesheet\" type=\"text/css\" href=\"style.css\"/>\n</head>\n"
                + "<body>\n"
                + "  <nav epub:type=\"toc\" id=\"toc\">\n"
                + "    <h1>目录</h1>\n"
                + "    <ol>\n" + items + "    </ol>\n"
                + "  </nav>\n"
                + "</body>\n</html>\n";
    }

    private String buildChapter(ZsxqTopic topic) {
        String title = titleOf(topic);
        String body = cleanBody(topic.getArticleContent(), title);
        if (body.isBlank()) body = plainTextBody(topic.getDigest());
        String date = formatDate(topic.getSourceCreateTime());

        return "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
                + "<!DOCTYPE html>\n"
                + "<html xmlns=\"http://www.w3.org/1999/xhtml\" xml:lang=\"zh-CN\" lang=\"zh-CN\">\n"
                + "<head>\n<meta charset=\"utf-8\"/>\n<title>" + esc(title) + "</title>\n"
                + "<link rel=\"stylesheet\" type=\"text/css\" href=\"style.css\"/>\n</head>\n"
                + "<body>\n"
                + "  <h1 class=\"chapter-title\">" + esc(title) + "</h1>\n"
                + (date.isBlank() ? "" : "  <div class=\"chapter-meta\">" + esc(date) + "</div>\n")
                + "  <div class=\"chapter-body\">"
                + (body.isBlank() ? "<p class=\"chapter-empty\">（正文待同步）</p>" : body)
                + "</div>\n"
                + "</body>\n</html>\n";
    }

    private String buildEmptyChapter() {
        return "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
                + "<!DOCTYPE html>\n"
                + "<html xmlns=\"http://www.w3.org/1999/xhtml\" xml:lang=\"zh-CN\" lang=\"zh-CN\">\n"
                + "<head>\n<meta charset=\"utf-8\"/>\n<title>暂无文章</title>\n"
                + "<link rel=\"stylesheet\" type=\"text/css\" href=\"style.css\"/>\n</head>\n"
                + "<body>\n"
                + "  <h1 class=\"chapter-title\">暂无文章</h1>\n"
                + "  <div class=\"chapter-body\"><p class=\"chapter-empty\">该专栏还没有同步到文章，稍后再来看看。</p></div>\n"
                + "</body>\n</html>\n";
    }

    private String containerXml() {
        return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<container version=\"1.0\" xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\">\n"
                + "  <rootfiles>\n"
                + "    <rootfile full-path=\"" + OPF_PATH + "\" media-type=\"application/oebps-package+xml\"/>\n"
                + "  </rootfiles>\n"
                + "</container>\n";
    }

    private String styleCss() {
        return "html, body { margin: 0; padding: 0; }\n"
                + "body { max-width: 42em; margin: 0 auto; padding: 1.6em 1.2em 3em; "
                + "line-height: 1.85; color: #222; font-family: -apple-system, \"PingFang SC\", \"Microsoft YaHei\", sans-serif; }\n"
                + ".chapter-title { font-size: 1.45em; line-height: 1.45; margin: 0 0 .5em; }\n"
                + ".chapter-meta { color: #8a8a8a; font-size: .85em; margin-bottom: 1.6em; }\n"
                + ".chapter-body p { margin: 0 0 1em; }\n"
                + ".chapter-body img { max-width: 100%; height: auto; }\n"
                + ".chapter-body blockquote { margin: 1em 0; padding: .2em 1em; border-left: 3px solid #ddd; color: #555; }\n"
                + ".chapter-body pre { overflow-x: auto; padding: .8em; background: #f6f6f6; border-radius: 4px; }\n"
                + ".chapter-body table { border-collapse: collapse; max-width: 100%; }\n"
                + ".chapter-body td, .chapter-body th { border: 1px solid #ddd; padding: .3em .6em; }\n"
                + ".chapter-empty { color: #999; }\n";
    }

    // ---------- 正文清洗 ----------

    private String cleanBody(String raw, String title) {
        if (raw == null || raw.isBlank()) return "";
        Document dirty = Jsoup.parseBodyFragment(raw);
        Document clean = new Cleaner(SAFELIST).clean(dirty);
        clean.outputSettings()
                .syntax(Document.OutputSettings.Syntax.xml)
                .escapeMode(Entities.EscapeMode.xhtml)
                .charset(StandardCharsets.UTF_8)
                .prettyPrint(false);
        // 正文页可能自带标题；与章节标题重复时去掉
        String expected = title == null ? "" : title.replaceAll("\\s+", " ").trim();
        if (!expected.isEmpty()) {
            for (Element heading : clean.select("h1, h2")) {
                if (heading.text().replaceAll("\\s+", " ").trim().equals(expected)) {
                    heading.remove();
                    break;
                }
            }
        }
        for (Element img : clean.select("img")) rewriteImage(img);
        for (Element link : clean.select("a[href]")) {
            String href = link.attr("href").trim();
            if (href.startsWith("http://") || href.startsWith("https://")) {
                link.attr("target", "_blank");
                link.attr("rel", "noreferrer noopener");
            }
        }
        return clean.body().html();
    }

    /** 星球图片改走站内代理；相对路径基于章节 URL（epub.js 会注入 base），因此不依赖域名与上下文路径。 */
    private void rewriteImage(Element img) {
        String src = img.attr("src").trim();
        if (src.startsWith("//")) src = "https:" + src;
        img.removeAttr("srcset");
        img.removeAttr("style");
        if (src.startsWith("https://images.zsxq.com/")) {
            img.attr("src", IMAGE_REL + "?u=" + urlEncode(src));
            return;
        }
        if (src.startsWith("/admin/zsxq/image")) {
            int query = src.indexOf('?');
            if (query >= 0) {
                img.attr("src", IMAGE_REL + src.substring(query));
                return;
            }
        }
        if (src.startsWith("zsxq-img/")) {
            img.attr("src", IMAGE_REL + "?key=" + urlEncode(src));
            return;
        }
        if (!src.startsWith("https://")) img.remove();
    }

    private String plainTextBody(String text) {
        if (text == null || text.isBlank()) return "";
        return "<p>" + esc(text.trim()).replace("\r\n", "\n").replace("\r", "\n").replace("\n", "<br/>") + "</p>";
    }

    // ---------- 小工具 ----------

    private static String normalize(String path) {
        String clean = path == null ? "" : path.replace('\\', '/');
        while (clean.startsWith("/")) clean = clean.substring(1);
        if (clean.contains("..")) throw new BookResourceNotFoundException(path);
        return clean;
    }

    private static BookResource resource(String content, MediaType type) {
        byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
        return new BookResource(new ByteArrayResource(bytes), type, bytes.length, true);
    }

    private static String chapterId(ZsxqTocItem item) {
        return "ch-" + item.id();
    }

    private static String titleOf(ZsxqTocItem item, int index) {
        String title = item.title();
        return title == null || title.isBlank() ? "第 " + index + " 篇" : title.trim();
    }

    private static String titleOf(ZsxqTopic topic) {
        String title = topic.getArticleTitle();
        if (title != null && !title.isBlank()) return title.trim();
        String digest = topic.getDigest();
        if (digest != null && !digest.isBlank()) {
            int newline = digest.indexOf('\n');
            String first = (newline < 0 ? digest : digest.substring(0, newline)).trim();
            if (!first.isEmpty() && first.length() <= 60) return first;
        }
        return "未命名文章";
    }

    private static String formatDate(String raw) {
        if (raw == null) return "";
        String value = raw.trim();
        if (value.length() >= 10 && value.charAt(4) == '-' && value.charAt(7) == '-') {
            return value.substring(0, 10);
        }
        return value;
    }

    private static String urlEncode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String esc(String value) {
        if (value == null) return "";
        StringBuilder out = new StringBuilder(value.length() + 16);
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '&' -> out.append("&amp;");
                case '<' -> out.append("&lt;");
                case '>' -> out.append("&gt;");
                case '"' -> out.append("&quot;");
                case '\'' -> out.append("&#39;");
                default -> out.append(c);
            }
        }
        return out.toString();
    }
}
