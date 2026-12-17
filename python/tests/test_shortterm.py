from __future__ import annotations


from jt_workbench.services import shortterm as service


def test_normalize_symbol_and_limit_pct():
    assert service.normalize_symbol("600000") == "sh600000"
    assert service.normalize_symbol("000001") == "sz000001"
    assert service.normalize_symbol("830001") == "bj830001"
    assert service.normalize_symbol("bad") is None
    assert service.normalize_symbol("SZ000001") == "sz000001"
    assert service.limit_pct("sh688001") == 0.20
    assert service.limit_pct("bj830001") == 0.30
    assert service.limit_pct("sz000001") == 0.10


def test_short_trade_crud_and_stats(client):
    resp = client.post(
        "/api/short/create",
        json={
            "code": "sh600000",
            "name": "测试股",
            "signalDate": "2026-12-15",
            "limitPrice": 5.5,
            "startPrice": 5.0,
            "prevLow": 4.8,
            "status": "WATCHING",
            "source": "MANUAL",
        },
    )
    data = resp.json()["data"]
    trade_id = data["id"]

    page = client.post("/api/short/page", params={"page": 1, "size": 50}).json()["data"]
    assert page["totalElements"] == 1
    assert page["content"][0]["code"] == "sh600000"

    stats = client.get("/api/short/stats").json()["data"]
    assert stats == {"WATCHING": 1, "DROPPED": 0}

    resp = client.post("/api/short/update", json={"id": trade_id, "status": "DROPPED"})
    assert resp.json()["success"] is True
    assert client.get("/api/short/stats").json()["data"] == {"WATCHING": 0, "DROPPED": 1}

    status = client.get("/api/short/scan-status").json()["data"]
    assert status["running"] is False
    assert client.get("/api/short/backtest-status").json()["data"]["running"] is False
    assert client.get("/api/short/backtest-full-status").json()["data"]["running"] is False

    bad = client.post("/api/short/lookup", params={"date": "2099-01-01"})
    assert bad.json()["success"] is False
    bad_range = client.post(
        "/api/short/backtest",
        params={"from": "2026-01-01", "to": "2026-12-01"},
    )
    assert bad_range.json()["success"] is False

    assert client.post("/api/short/delete", json={"id": trade_id}).json()["success"] is True
    assert client.post("/api/short/page", params={"page": 1, "size": 50}).json()["data"]["totalElements"] == 0
