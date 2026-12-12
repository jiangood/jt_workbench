package com.jt.workbench.modules.book.service;

import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * 清理 EPUB 中 XML/XHTML 资源里的非法字符（典型是正文混入的 0x00）。
 *
 * <p>EPUB 章节按 {@code application/xhtml+xml} 下发，浏览器会用 XML 解析器处理；
 * 一旦正文里出现 XML 1.0 不允许的控制字符，整章就会显示 “Invalid character: Char 0x0 out of allowed range”
 * 而不是正文内容。这里在响应前删掉这些字符，合法内容按原编码原样返回。</p>
 */
public final class BookXmlSanitizer {

    private BookXmlSanitizer() {
    }

    /**
     * 删除 XML 1.0 不允许的字符；无需改动时直接返回原字节数组。
     */
    public static byte[] sanitize(byte[] data) {
        if (data == null || data.length == 0) {
            return data;
        }
        // 非法编码（如截断的 UTF-8）统一替换为 U+FFFD，保证重新编码后一定能被 XML 解析
        Charset charset = charsetOf(data);
        String text = new String(data, charset);
        byte[] roundTrip = text.getBytes(charset);
        boolean malformed = !Arrays.equals(roundTrip, data);

        StringBuilder cleaned = null;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (isValidXmlChar(c)) {
                if (cleaned != null) {
                    cleaned.append(c);
                }
                continue;
            }
            if (cleaned == null) {
                cleaned = new StringBuilder(text.length());
                cleaned.append(text, 0, i);
            }
        }
        if (cleaned != null) {
            return cleaned.toString().getBytes(charset);
        }
        return malformed ? roundTrip : data;
    }

    /** EPUB 规定章节为 UTF-8 / UTF-16，按 BOM 判断；默认 UTF-8。 */
    private static Charset charsetOf(byte[] data) {
        if (data.length >= 2) {
            if (data[0] == (byte) 0xFF && data[1] == (byte) 0xFE) {
                return StandardCharsets.UTF_16LE;
            }
            if (data[0] == (byte) 0xFE && data[1] == (byte) 0xFF) {
                return StandardCharsets.UTF_16BE;
            }
        }
        return StandardCharsets.UTF_8;
    }

    /** XML 1.0 允许的字符：Tab / LF / CR 与 0x20 以上，除 0xFFFE、0xFFFF 外（代理对成对出现，无需单独判断）。 */
    private static boolean isValidXmlChar(char c) {
        if (c == '\t' || c == '\n' || c == '\r') {
            return true;
        }
        if (c < 0x20) {
            return false;
        }
        return c != 0xFFFE && c != 0xFFFF;
    }
}
