from __future__ import annotations

from open_admin import BusinessException
from jt_workbench.services.note_crypto import decrypt_content, encrypt_content


def test_note_crypto_roundtrip():
    stored = encrypt_content("# 标题\n正文", "secret")
    assert stored.startswith("v1:")
    assert decrypt_content(stored, "secret") == "# 标题\n正文"


def test_note_crypto_wrong_password():
    stored = encrypt_content("hello", "secret")
    try:
        decrypt_content(stored, "wrong")
    except BusinessException as exc:
        assert exc.message == "密码错误，无法解锁笔记"
    else:
        raise AssertionError("expected decrypt failure")
