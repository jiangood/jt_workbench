package com.jt.workbench.modules.book.service;

import org.springframework.http.MediaType;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;

/**
 * 阅读器资源的内容类型：EPUB 解包后的章节、样式、字体、音视频等。
 */
public final class BookMediaTypes {

    private BookMediaTypes() {
    }

    /** 是否按 XML/HTML 解析的内容（章节、OPF、NCX、SVG 等），下发前需要清理非法字符 */
    public static boolean isXmlMarkup(MediaType type) {
        if (type == null) return false;
        String subtype = type.getSubtype();
        return "html".equalsIgnoreCase(subtype)
                || "xml".equalsIgnoreCase(subtype)
                || (subtype != null && subtype.toLowerCase(Locale.ROOT).endsWith("+xml"));
    }

    public static MediaType detect(Path file) {
        return detect(file == null || file.getFileName() == null ? null : file.getFileName().toString());
    }

    public static MediaType detect(String filename) {
        String name = filename == null ? "" : filename.toLowerCase(Locale.ROOT);
        String type = null;
        if (name.endsWith(".xhtml") || name.endsWith(".xht") || name.endsWith(".html") || name.endsWith(".htm")) {
            type = "application/xhtml+xml";
        } else if (name.endsWith(".opf")) {
            type = "application/oebps-package+xml";
        } else if (name.endsWith(".ncx")) {
            type = "application/x-dtbncx+xml";
        } else if (name.endsWith(".xml")) {
            type = "application/xml";
        } else if (name.endsWith(".css")) {
            type = "text/css";
        } else if (name.endsWith(".js")) {
            type = "application/javascript";
        } else if (name.endsWith(".svg")) {
            type = "image/svg+xml";
        } else if (name.endsWith(".jpg") || name.endsWith(".jpeg")) {
            type = "image/jpeg";
        } else if (name.endsWith(".png")) {
            type = "image/png";
        } else if (name.endsWith(".gif")) {
            type = "image/gif";
        } else if (name.endsWith(".webp")) {
            type = "image/webp";
        } else if (name.endsWith(".avif")) {
            type = "image/avif";
        } else if (name.endsWith(".bmp")) {
            type = "image/bmp";
        } else if (name.endsWith(".ttf")) {
            type = "font/ttf";
        } else if (name.endsWith(".otf")) {
            type = "font/otf";
        } else if (name.endsWith(".woff")) {
            type = "font/woff";
        } else if (name.endsWith(".woff2")) {
            type = "font/woff2";
        } else if (name.endsWith(".mp3")) {
            type = "audio/mpeg";
        } else if (name.endsWith(".mp4")) {
            type = "video/mp4";
        } else if (name.endsWith(".smil")) {
            type = "application/smil+xml";
        } else if (name.endsWith(".pls")) {
            type = "application/pls+xml";
        } else if (filename != null) {
            try {
                type = Files.probeContentType(Path.of(filename));
            } catch (Exception ignored) {
            }
        }
        if (type == null || type.isBlank()) type = "application/octet-stream";
        try {
            return MediaType.parseMediaType(type);
        } catch (Exception e) {
            return MediaType.APPLICATION_OCTET_STREAM;
        }
    }
}
