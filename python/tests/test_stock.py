from __future__ import annotations

from jt_workbench.services import stock as service


def test_tag_normalization():
    assert service.normalize_tag(" 2年翻倍，挣钱辛苦、 2年翻倍 ;蓝筹 ") == "2年翻倍,挣钱辛苦,蓝筹"
    assert service.has_tag("2年翻倍,挣钱辛苦", "挣钱辛苦") is True
    assert service.has_tag("2年翻倍,挣钱辛苦", "蓝筹") is False
    assert service.split_tags("") == []


def test_stock_crud_export_and_dashboard(client):
    resp = client.post(
        "/api/stock/create",
        json={
            "code": " SH600000 ",
            "name": " 浦发银行 ",
            "tag": "银行、蓝筹",
            "entryPrice": 10.5,
            "enabled": True,
        },
    )
    data = resp.json()["data"]
    assert data["code"] == "sh600000"
    assert data["name"] == "浦发银行"
    assert data["tag"] == "银行,蓝筹"
    stock_id = data["id"]

    listed = client.get("/api/stock/list").json()["data"]
    assert len(listed) == 1
    assert listed[0]["code"] == "sh600000"

    by_code = client.get("/api/stock/info/sh600000").json()["data"]
    assert by_code["id"] == stock_id

    page = client.post("/api/stock/page", params={"page": 1, "size": 20, "tag": "蓝筹"}).json()["data"]
    assert page["totalElements"] == 1

    resp = client.get("/api/stock/export", params={"tag": "蓝筹"})
    assert resp.status_code == 200
    assert resp.content[:2] == b"PK"
    assert "attachment" in resp.headers["content-disposition"]

    assert client.post("/api/stock/update", json={**data, "name": "浦发银行2"}).json()["success"] is True
    assert client.get("/api/stock/info/sh600000").json()["data"]["name"] == "浦发银行2"
    assert client.post("/api/stock/delete", json={"id": stock_id}).json()["success"] is True
    assert client.get("/api/stock/info/sh600000").json()["data"] is None

    summary = client.get("/api/dashboard/summary").json()["data"]
    assert "reminders" in summary and "zsxq" in summary and "books" not in summary
