package com.jt.workbench.modules.zsxq.dto;

/**
 * 首页「知识星球」轻量投影：只取摘要与时间，避免把 articleContent / images 等 CLOB 一起查出来。
 */
public record ZsxqLatestTopic(String id,
                              String digest,
                              String lastCommentTime,
                              String sourceCreateTime) {
}
