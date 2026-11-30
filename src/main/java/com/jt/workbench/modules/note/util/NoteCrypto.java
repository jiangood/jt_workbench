package com.jt.workbench.modules.note.util;

import io.github.jiangood.openadmin.util.BusinessException;

import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;

/**
 * 笔记敏感内容加密：用户密码经 PBKDF2 派生 256 位密钥，AES/GCM 认证加密。
 *
 * <p>密文格式为 {@code v1:Base64(salt + iv + ciphertext)}，盐与 IV 随机生成并随密文保存，
 * 密码本身不落库。GCM 认证标签同时校验密码，密码错误时解密失败而不会返回乱码。</p>
 */
public final class NoteCrypto {

    private static final String PREFIX = "v1:";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String KEY_ALGORITHM = "AES";
    private static final String KDF_ALGORITHM = "PBKDF2WithHmacSHA256";

    private static final int SALT_LENGTH = 16;
    private static final int IV_LENGTH = 12;
    private static final int TAG_LENGTH_BITS = 128;
    private static final int KEY_LENGTH_BITS = 256;
    private static final int ITERATIONS = 210_000;

    private static final SecureRandom RANDOM = new SecureRandom();

    private NoteCrypto() {
    }

    /** 加密明文，返回可直接写入数据库的密文串 */
    public static String encrypt(String plain, String password) {
        // 防止 null 被 String.valueOf 静默转成字面量 "null" 当作密码
        if (password == null || password.isEmpty()) {
            throw new BusinessException("加密密码不能为空");
        }
        try {
            byte[] salt = randomBytes(SALT_LENGTH);
            byte[] iv = randomBytes(IV_LENGTH);
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, deriveKey(password, salt), new GCMParameterSpec(TAG_LENGTH_BITS, iv));
            byte[] cipherText = cipher.doFinal(String.valueOf(plain).getBytes(StandardCharsets.UTF_8));

            ByteBuffer buffer = ByteBuffer.allocate(salt.length + iv.length + cipherText.length);
            buffer.put(salt).put(iv).put(cipherText);
            return PREFIX + Base64.getEncoder().encodeToString(buffer.array());
        } catch (GeneralSecurityException e) {
            throw new BusinessException("笔记加密失败");
        }
    }

    /**
     * 解密数据库中保存的密文。
     *
     * @throws BusinessException 密码错误或密文损坏
     */
    public static String decrypt(String stored, String password) {
        String value = stored == null ? "" : stored.trim();
        if (!value.startsWith(PREFIX)) {
            throw new BusinessException("笔记加密数据格式不正确");
        }
        byte[] payload;
        try {
            payload = Base64.getDecoder().decode(value.substring(PREFIX.length()));
        } catch (IllegalArgumentException e) {
            throw new BusinessException("笔记加密数据格式不正确");
        }
        if (payload.length <= SALT_LENGTH + IV_LENGTH) {
            throw new BusinessException("笔记加密数据格式不正确");
        }

        byte[] salt = Arrays.copyOfRange(payload, 0, SALT_LENGTH);
        byte[] iv = Arrays.copyOfRange(payload, SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
        byte[] cipherText = Arrays.copyOfRange(payload, SALT_LENGTH + IV_LENGTH, payload.length);
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, deriveKey(password, salt), new GCMParameterSpec(TAG_LENGTH_BITS, iv));
            return new String(cipher.doFinal(cipherText), StandardCharsets.UTF_8);
        } catch (GeneralSecurityException e) {
            // GCM 认证失败同时覆盖密码错误与密文被篡改两种情况
            throw new BusinessException("密码错误，无法解锁笔记");
        }
    }

    private static SecretKey deriveKey(String password, byte[] salt) throws GeneralSecurityException {
        PBEKeySpec spec = new PBEKeySpec(String.valueOf(password).toCharArray(), salt, ITERATIONS, KEY_LENGTH_BITS);
        try {
            byte[] key = SecretKeyFactory.getInstance(KDF_ALGORITHM).generateSecret(spec).getEncoded();
            return new SecretKeySpec(key, KEY_ALGORITHM);
        } finally {
            spec.clearPassword();
        }
    }

    private static byte[] randomBytes(int length) {
        byte[] bytes = new byte[length];
        RANDOM.nextBytes(bytes);
        return bytes;
    }
}
