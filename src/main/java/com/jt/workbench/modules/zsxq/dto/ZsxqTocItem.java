package com.jt.workbench.modules.zsxq.dto;

/**
 * 专栏目录项：只取目录需要的轻量字段，避免把正文 CLOB 一起查出来。
 */
public record ZsxqTocItem(String id, String title, String sourceCreateTime, Boolean read) {
}
