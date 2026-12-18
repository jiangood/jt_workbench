from __future__ import annotations

import pytest

from open_admin import BusinessException
from jt_workbench.services import music as music_service


def test_music_filename_helpers_and_lrc_decode():
    assert music_service.safe_extension("周杰伦 - 稻香.MP3") == "mp3"
    with pytest.raises(BusinessException):
        music_service.safe_extension("note.txt")
    assert music_service.title_artist_from_filename("周杰伦 - 稻香.mp3") == ("稻香", "周杰伦")
    assert music_service.title_artist_from_filename("晴天.flac") == ("晴天", None)
    text = music_service.decode_lrc("[00:01.00]第一句\r\n[00:02.00]第二句".encode("gb18030"))
    assert text == "[00:01.00]第一句\n[00:02.00]第二句"
    with pytest.raises(BusinessException):
        music_service.decode_lrc(b"")
    assert music_service.media_type(type("M", (), {"filename": "a.mp3", "format": "mp3", "r2_key": ""})()) == "audio/mpeg"
