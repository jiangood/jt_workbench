package com.jt.workbench.modules.note.dto;

/** 解锁加密笔记的请求体：密码只用于本次解密，不落库。 */
public record NoteUnlockReq(String id, String password) {
}
