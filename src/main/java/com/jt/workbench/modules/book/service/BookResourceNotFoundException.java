package com.jt.workbench.modules.book.service;

/** 阅读器请求的资源不存在（虚拟书籍按路径生成内容时使用）。 */
public class BookResourceNotFoundException extends RuntimeException {

    public BookResourceNotFoundException(String path) {
        super("资源不存在：" + path);
    }
}
