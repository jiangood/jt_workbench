from __future__ import annotations

import base64
import json
import os

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

from open_admin import BusinessException

PREFIX = "v1:"
SALT_LEN = 16
IV_LEN = 12
ITERATIONS = 210_000
KEY_LEN = 32


def _derive_key(password: str, salt: bytes) -> bytes:
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=KEY_LEN,
        salt=salt,
        iterations=ITERATIONS,
    )
    return kdf.derive(password.encode("utf-8"))


def encrypt(plain: str | None, password: str) -> str:
    if not password:
        raise BusinessException("加密密码不能为空")
    salt = os.urandom(SALT_LEN)
    iv = os.urandom(IV_LEN)
    key = _derive_key(password, salt)
    cipher_text = AESGCM(key).encrypt(iv, (plain or "").encode("utf-8"), None)
    return PREFIX + base64.b64encode(salt + iv + cipher_text).decode("ascii")


def decrypt(stored: str | None, password: str) -> str:
    value = (stored or "").strip()
    if not value.startswith(PREFIX):
        raise BusinessException("笔记加密数据格式不正确")
    try:
        payload = base64.b64decode(value[len(PREFIX):])
    except Exception as exc:
        raise BusinessException("笔记加密数据格式不正确") from exc
    if len(payload) <= SALT_LEN + IV_LEN:
        raise BusinessException("笔记加密数据格式不正确")
    salt = payload[:SALT_LEN]
    iv = payload[SALT_LEN:SALT_LEN + IV_LEN]
    cipher_text = payload[SALT_LEN + IV_LEN:]
    try:
        key = _derive_key(password, salt)
        plain = AESGCM(key).decrypt(iv, cipher_text, None)
        return plain.decode("utf-8")
    except Exception as exc:
        raise BusinessException("密码错误，无法解锁笔记") from exc


def encrypt_content(content: str | None, password: str) -> str:
    payload = json.dumps({"content": content}, ensure_ascii=False, separators=(",", ":"))
    return encrypt(payload, password)


def decrypt_content(stored: str | None, password: str) -> str | None:
    plain = decrypt(stored, password)
    try:
        data = json.loads(plain)
    except ValueError as exc:
        raise BusinessException("笔记加密数据损坏，无法解锁") from exc
    if not isinstance(data, dict):
        raise BusinessException("笔记加密数据损坏，无法解锁")
    content = data.get("content")
    return None if content is None else str(content)
