package com.jt.workbench.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 长期登录令牌存储：JSESSIONID 用 Android Keystore 的 AES/GCM 加密后保存，
 * 应用重启/升级后仍然有效，只有退出登录或 401 失效才会清除。
 */
class TokenStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("jt_auth", Context.MODE_PRIVATE)

    @Volatile
    private var cached: String? = null
    @Volatile
    private var loaded = false

    fun get(): String? {
        if (loaded) return cached
        synchronized(this) {
            if (loaded) return cached
            cached = runCatching {
                val stored = prefs.getString(KEY_TOKEN, null) ?: return@runCatching null
                decrypt(stored)
            }.getOrNull()
            loaded = true
            return cached
        }
    }

    fun save(token: String) {
        synchronized(this) {
            prefs.edit().putString(KEY_TOKEN, encrypt(token)).apply()
            cached = token
            loaded = true
        }
    }

    fun clear() {
        synchronized(this) {
            prefs.edit().remove(KEY_TOKEN).apply()
            cached = null
            loaded = true
        }
    }

    private fun key(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = (keyStore.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build()
        )
        return generator.generateKey()
    }

    private fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val iv = cipher.iv
        val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        val ivText = Base64.encodeToString(iv, Base64.NO_WRAP)
        val cipherText = Base64.encodeToString(encrypted, Base64.NO_WRAP)
        return "$ivText.$cipherText"
    }

    private fun decrypt(stored: String): String? {
        val parts = stored.split('.', limit = 2)
        if (parts.size != 2) return null
        val iv = Base64.decode(parts[0], Base64.NO_WRAP)
        val data = Base64.decode(parts[1], Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(data), Charsets.UTF_8)
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "jt_workbench_session_key"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val KEY_TOKEN = "session_token"
    }
}
