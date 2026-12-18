package com.jt.workbench.data

import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.Base64

class PasswordCodecTest {
    @Test
    fun encodesAsciiLikeBackend() {
        val encoder = { data: ByteArray -> Base64.getEncoder().encodeToString(data) }
        assertEquals("Y2Vn", PasswordCodec.encode("abc", encoder))
        assertEquals("", PasswordCodec.encode("", encoder))
    }
}
