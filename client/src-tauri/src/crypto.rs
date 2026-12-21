use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use pbkdf2::pbkdf2_hmac;
use sha2::Sha256;

const PREFIX: &str = "v1:";
const SALT_LEN: usize = 16;
const IV_LEN: usize = 12;
const ITERATIONS: u32 = 210_000;
const KEY_LEN: usize = 32;

fn derive_key(password: &str, salt: &[u8]) -> [u8; KEY_LEN] {
    let mut key = [0u8; KEY_LEN];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), salt, ITERATIONS, &mut key);
    key
}

fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    getrandom::getrandom(&mut buf).map_err(|e| format!("生成随机数失败：{e}"))?;
    Ok(buf)
}

pub fn encrypt(plain: &str, password: &str) -> Result<String, String> {
    if password.is_empty() {
        return Err("加密密码不能为空".into());
    }
    let salt = random_bytes(SALT_LEN)?;
    let iv = random_bytes(IV_LEN)?;
    let key = derive_key(password, &salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "初始化加密器失败".to_string())?;
    let cipher_text = cipher
        .encrypt(Nonce::from_slice(&iv), plain.as_bytes())
        .map_err(|_| "加密失败".to_string())?;
    let mut payload = Vec::with_capacity(SALT_LEN + IV_LEN + cipher_text.len());
    payload.extend_from_slice(&salt);
    payload.extend_from_slice(&iv);
    payload.extend_from_slice(&cipher_text);
    Ok(format!(
        "{PREFIX}{}",
        base64::engine::general_purpose::STANDARD.encode(payload)
    ))
}

pub fn decrypt(stored: &str, password: &str) -> Result<String, String> {
    let value = stored.trim();
    let rest = value
        .strip_prefix(PREFIX)
        .ok_or_else(|| "笔记加密数据格式不正确".to_string())?;
    let payload = base64::engine::general_purpose::STANDARD
        .decode(rest)
        .map_err(|_| "笔记加密数据格式不正确".to_string())?;
    if payload.len() <= SALT_LEN + IV_LEN {
        return Err("笔记加密数据格式不正确".into());
    }
    let salt = &payload[..SALT_LEN];
    let iv = &payload[SALT_LEN..SALT_LEN + IV_LEN];
    let cipher_text = &payload[SALT_LEN + IV_LEN..];
    let key = derive_key(password, salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "初始化解密器失败".to_string())?;
    let plain = cipher
        .decrypt(Nonce::from_slice(iv), cipher_text)
        .map_err(|_| "密码错误，无法解锁笔记".to_string())?;
    String::from_utf8(plain).map_err(|_| "笔记内容编码异常".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let encrypted = encrypt("你好，笔记", "secret").unwrap();
        assert!(encrypted.starts_with(PREFIX));
        assert_eq!(decrypt(&encrypted, "secret").unwrap(), "你好，笔记");
        assert!(decrypt(&encrypted, "wrong").is_err());
    }
}
