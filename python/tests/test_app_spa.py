from __future__ import annotations

from pathlib import Path


def test_spa_static_and_api_404(app, client):
    dist = Path(__file__).resolve().parents[2] / "web" / "dist"
    if not (dist / "index.html").is_file():
        return
    resp = client.get("/")
    assert resp.status_code == 200
    assert "text/html" in resp.headers["content-type"]
    assert "no-cache" in resp.headers.get("cache-control", "")
    missing = client.get("/api/not-exists")
    assert missing.status_code == 404
    assert missing.json()["success"] is False
    info = client.get("/api/public/site-info")
    assert info.json()["success"] is True
    avatar = client.get("/api/avatars/avatar-11.svg")
    assert avatar.status_code == 200
    assert "svg" in avatar.headers["content-type"]
    assert "<svg" in avatar.text
