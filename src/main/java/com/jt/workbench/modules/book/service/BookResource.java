package com.jt.workbench.modules.book.service;

import org.springframework.core.io.Resource;
import org.springframework.http.MediaType;

/**
 * 阅读器请求的单个资源：章节、样式、图片或 OPF。
 *
 * @param body      资源内容（文件或内存/流）
 * @param mediaType 内容类型
 * @param length    字节数，供 Content-Length 使用
 * @param immutable 内容是否随版本固定；固定时允许长期缓存
 */
public record BookResource(Resource body, MediaType mediaType, long length, boolean immutable) {
}
