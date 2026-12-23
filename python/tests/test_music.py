from __future__ import annotations

import pytest

import httpx
from open_admin import BusinessException
from jt_workbench.services import music as music_service
from jt_workbench.services import music_online


def test_music_filename_helpers_and_lrc_decode():
    assert music_service.safe_extension("稻香 - 周杰伦.MP3") == "mp3"
    with pytest.raises(BusinessException):
        music_service.safe_extension("note.txt")
    assert music_service.title_artist_from_filename("稻香 - 周杰伦.mp3") == ("稻香", "周杰伦")
    assert music_service.title_artist_from_filename("晴天.flac") == ("晴天", None)
    text = music_service.decode_lrc("[00:01.00]第一句\r\n[00:02.00]第二句".encode("gb18030"))
    assert text == "[00:01.00]第一句\n[00:02.00]第二句"
    with pytest.raises(BusinessException):
        music_service.decode_lrc(b"")
    assert music_service.media_type(type("M", (), {"filename": "a.mp3", "format": "mp3", "r2_key": ""})()) == "audio/mpeg"


def test_music_online_search_ranking_and_plain_lyrics(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "lrclib.net"
        return httpx.Response(
            200,
            json=[
                {
                    "trackName": "晴天 (Cover)",
                    "artistName": "路人",
                    "albumName": "翻唱",
                    "duration": 120.0,
                    "plainLyrics": "错误歌词",
                },
                {
                    "trackName": "晴天",
                    "artistName": "周杰伦",
                    "albumName": "叶惠美",
                    "duration": 270.0,
                    "plainLyrics": "第一句\n第二句",
                },
            ],
        )

    monkeypatch.setattr(music_online, "_HTTP_TRANSPORT", httpx.MockTransport(handler))
    found = music_online.find_track("晴天", "周杰伦", duration=270)
    assert found is not None
    assert found["title"] == "晴天"
    assert found["album"] == "叶惠美"
    assert found["synced"] is False
    assert found["lyrics"].startswith("[00:01.00]第一句")
    assert found["lyrics"].splitlines()[1].startswith("[00:")


def test_music_online_skips_mismatched_track(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json=[
                {
                    "trackName": "七里香",
                    "artistName": "周杰伦",
                    "duration": 299.0,
                    "syncedLyrics": "[00:01.00]窗外的麻雀",
                }
            ],
        )

    monkeypatch.setattr(music_online, "_HTTP_TRANSPORT", httpx.MockTransport(handler))
    assert music_online.find_track("晴天", "周杰伦", require_lyrics=True) is None
