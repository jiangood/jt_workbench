package com.jt.workbench.modules.note.util;

import io.github.jiangood.openadmin.util.BusinessException;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class NoteCryptoTest {

    private static final String PASSWORD = "secret-123";
    private static final String PLAIN = "{\"title\":\"敏感标题\",\"contentHtml\":\"<p>正文</p>\"}";

    @Test
    void encryptThenDecryptRestoresPlainText() {
        String stored = NoteCrypto.encrypt(PLAIN, PASSWORD);
        assertFalse(stored.contains("敏感标题"));
        assertEquals(PLAIN, NoteCrypto.decrypt(stored, PASSWORD));
    }

    @Test
    void samePlainTextUsesRandomSaltAndIv() {
        assertNotEquals(NoteCrypto.encrypt(PLAIN, PASSWORD), NoteCrypto.encrypt(PLAIN, PASSWORD));
    }

    @Test
    void wrongPasswordCannotDecrypt() {
        String stored = NoteCrypto.encrypt(PLAIN, PASSWORD);
        BusinessException error = assertThrows(BusinessException.class,
                () -> NoteCrypto.decrypt(stored, "wrong-password"));
        assertEquals("密码错误，无法解锁笔记", error.getMessage());
    }

    @Test
    void emptyPasswordIsRejected() {
        assertThrows(BusinessException.class, () -> NoteCrypto.encrypt(PLAIN, null));
        assertThrows(BusinessException.class, () -> NoteCrypto.encrypt(PLAIN, ""));
    }

    @Test
    void tamperedOrMalformedCiphertextIsRejected() {
        String stored = NoteCrypto.encrypt(PLAIN, PASSWORD);
        String tampered = stored.substring(0, stored.length() - 2) + "AA";
        assertThrows(BusinessException.class, () -> NoteCrypto.decrypt(tampered, PASSWORD));
        assertThrows(BusinessException.class, () -> NoteCrypto.decrypt("not-a-cipher", PASSWORD));
        assertThrows(BusinessException.class, () -> NoteCrypto.decrypt(null, PASSWORD));
    }
}
